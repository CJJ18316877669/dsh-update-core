import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import { readFile, readdir, rm, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  readDesktopVersion,
} from './plan.mjs';
import { readJson, writeJson } from './store.mjs';
import {
  coreRollbackRequired,
  decideRollbackOutcome,
  desktopKillArgs,
  normalizeProductVersion,
  rollbackMessage,
  startupLogFailures,
  versionMatches,
} from './helper-core.mjs';
import { parse } from './vendor/semver.mjs';
import { backupProfileConfig, restoreProfileConfig } from './profile-backup.mjs';

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

const exe = arg('exe');
const profileDir = arg('profile');
const planPath = arg('plan', '');
const resultPath = arg('result');
const installerPath = arg('installer', '');
const rollbackInstaller = arg('rollback-installer', '');
const rollbackInstallerError = arg('rollback-installer-error', '');
const heartbeatPath = arg('heartbeat', '');
const backupDir = arg('backup', '');
const rollbackMode = arg('rollback-only', '') === '1';
const profileOnly = arg('profile-only', '') === '1';
const recoverOnly = arg('recover-only', '') === '1';
const rollbackVersion = arg('rollback-version', '');
const rollbackPackage = arg('rollback-package', '');
const runId = arg('run', '');
const configuredPnpm = arg('pnpm', '');
const pnpmPath = configuredPnpm || (profileDir ? join(profileDir, 'node_modules', '.bin', 'pnpm.cjs') : '');

const INSTALL_TIMEOUT_MS = 20 * 60_000;
const PNPM_TIMEOUT_MS = 15 * 60_000;
const CLOSE_TIMEOUT_MS = 45_000;
const STARTUP_LOG_WATCH_MS = 45_000;
const STARTUP_LOG_POLL_MS = 1_000;
const INSTALL_WATCH_MS = 1_500;

let coreMutated = false;
let profileMutated = false;
const result = {
  state: 'starting',
  message: '',
  targetCore: null,
  coreVersion: null,
  updated: [],
  kept: [],
  rolledBack: false,
  startedAt: new Date().toISOString(),
};

async function save(extra = {}) {
  Object.assign(result, extra, {
    coreMutated,
    profileMutated,
    updatedAt: new Date().toISOString(),
  });
  if (!resultPath) throw new Error('helper requires --result');
  await writeJson(resultPath, result);
  return result;
}

function appendTail(current, chunk) {
  return `${current}${chunk.toString()}`.slice(-64_000);
}

function run(command, args, options = {}) {
  return new Promise((resolvePromise) => {
    const timeoutMs = options.timeoutMs ?? 120_000;
    const capture = options.capture !== false;
    const child = spawn(command, args, {
      windowsHide: true,
      env: options.env || process.env,
      cwd: options.cwd,
      stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'ignore',
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let childClosed = false;
    let treeKilled = false;
    let forceFinish = null;
    const timeoutMessage = `command timed out after ${timeoutMs} ms`;
    const finish = (code, extra = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceFinish);
      resolvePromise({
        code,
        stdout,
        stderr: `${stderr}${extra}`,
        timedOut,
      });
    };
    const finishTimeout = () => {
      // Only the killed tree gates the result. Waiting for `close` as well can
      // hang forever: a grandchild that inherited the pipe keeps it open, so
      // `close` never fires and the run would never reach a terminal state.
      // Give the pipes a short grace to flush, then resolve anyway.
      if (!treeKilled) return;
      if (childClosed) {
        finish(124, timeoutMessage);
        return;
      }
      if (forceFinish) return;
      forceFinish = setTimeout(() => finish(124, timeoutMessage), 5_000);
      forceFinish.unref?.();
    };
    const terminateTree = async () => {
      try { child.kill(); } catch { /* best effort */ }
      if (process.platform !== 'win32' || !child.pid) {
        try { child.kill('SIGKILL'); } catch { /* best effort */ }
        treeKilled = true;
        const guard = setTimeout(finishTimeout, 1_000);
        guard.unref?.();
        return;
      }
      await new Promise((done) => {
        const killer = spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], {
          windowsHide: true,
          stdio: 'ignore',
        });
        let completed = false;
        const complete = () => {
          if (completed) return;
          completed = true;
          clearTimeout(guard);
          done();
        };
        const guard = setTimeout(complete, 10_000);
        guard.unref?.();
        killer.once('error', complete);
        killer.once('close', complete);
      }).finally(() => {
        treeKilled = true;
        // The close notification should follow; bound the wait if Windows
        // delays it so recovery is never blocked indefinitely.
        const guard = setTimeout(finishTimeout, 2_000);
        guard.unref?.();
      });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      void terminateTree()
        .catch(() => { treeKilled = true; })
        .finally(finishTimeout);
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (chunk) => { stdout = appendTail(stdout, chunk); });
    child.stderr?.on('data', (chunk) => { stderr = appendTail(stderr, chunk); });
    child.once('error', (error) => finish(-1, error.message));
    child.once('close', (code) => {
      childClosed = true;
      if (timedOut) finishTimeout();
      else finish(code ?? -1);
    });
  });
}

/**
 * Spawn the NSIS installer without pipes.
 *
 * The installer launches the Desktop after a successful update; a piped
 * stdout/stderr would be inherited by that long-lived child, so `close` would
 * not fire until the app exits. `stdio: 'ignore'` lets the installer finish
 * independently while we still observe its exit code.
 */
function runInstaller(installer, args) {
  return new Promise((resolvePromise) => {
    const child = spawn(installer, args, {
      windowsHide: true,
      stdio: 'ignore',
      env: process.env,
    });
    let settled = false;
    const finish = (code, stderr = '', timedOut = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ code, stdout: '', stderr, timedOut });
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* best effort */ }
      if (child.pid) {
        const killer = spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], {
          windowsHide: true,
          stdio: 'ignore',
        });
        killer.once('error', () => finish(124, `installer timed out after ${INSTALL_TIMEOUT_MS} ms`, true));
        killer.once('close', () => finish(124, `installer timed out after ${INSTALL_TIMEOUT_MS} ms`, true));
      } else {
        finish(124, `installer timed out after ${INSTALL_TIMEOUT_MS} ms`, true);
      }
    }, INSTALL_TIMEOUT_MS);
    timer.unref?.();
    child.once('error', (error) => finish(-1, error.message));
    child.once('close', (code, signal) => finish(
      code ?? -1,
      signal ? `signal ${signal}` : '',
    ));
  });
}

async function forceCloseDesktop() {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const listing = await desktopProcesses();
    if (!listing.ok) return { ok: false, error: listing.error };
    if (listing.pids.length === 0) return { ok: true, pids: [] };
    for (const pid of listing.pids) {
      await run('taskkill', desktopKillArgs(pid), { timeoutMs: 20_000 });
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
  }
  const listing = await desktopProcesses();
  return listing.ok && listing.pids.length === 0
    ? { ok: true, pids: [] }
    : { ok: false, error: listing.error || 'still running' };
}

/**
 * Run the installer while guarding the installation directory from an instance
 * started mid-install. The installer extracts the new release beside the old
 * directory and then swaps; a Desktop launched during extraction holds the old
 * files open and makes the swap fail. Closing such an instance immediately
 * keeps the swap possible.
 */
async function runInstallerGuarded(installer, args) {
  let appRelaunched = false;
  let settled = false;
  const installerRun = runInstaller(installer, args);
  const watcher = (async () => {
    while (!settled) {
      await new Promise((resolvePromise) => setTimeout(resolvePromise, INSTALL_WATCH_MS));
      if (settled) break;
      const listing = await desktopProcesses().catch(() => ({ ok: false }));
      if (settled) break;
      if (!listing.ok || listing.pids.length === 0) continue;
      appRelaunched = true;
      await forceCloseDesktop().catch(() => {});
    }
  })();
  let installed;
  try {
    installed = await installerRun;
  } finally {
    settled = true;
  }
  await watcher.catch(() => {});
  return { installed, appRelaunched };
}

async function installerStagingDirs(installDir) {
  const parent = dirname(installDir);
  const prefix = `${basename(installDir)}.new-`;
  let entries = [];
  try {
    entries = await readdir(parent, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith(prefix))
    .map((entry) => join(parent, entry.name));
}

/**
 * Remove staging directories created by a failed installer run. Directories
 * that already existed before the run are left alone: they may belong to
 * another installation or a concurrent installer.
 */
async function cleanupInstallerStaging(installDir, before = []) {
  const known = new Set(before);
  for (const dir of await installerStagingDirs(installDir)) {
    if (known.has(dir)) continue;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

function appStartupLogPath() {
  return resultPath ? join(dirname(resultPath), 'app-start.log') : '';
}

async function launchDesktop(logPath = '') {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  let fd = null;
  if (logPath) {
    try { fd = openSync(logPath, 'w'); } catch { fd = null; }
  }
  let child;
  try {
    child = spawn(exe, [], {
      detached: true,
      stdio: fd === null ? 'ignore' : ['ignore', fd, fd],
      // Deliberately NOT `windowsHide`: that flag sets SW_HIDE in STARTUPINFO,
      // and the relaunched Desktop can inherit it so its main window opens
      // hidden or never activates. Console children (taskkill, powershell) still
      // hide their own windows; this one is the app the user must see.
      env,
    });
  } finally {
    if (fd !== null) closeSync(fd);
  }
  await new Promise((resolvePromise, reject) => {
    child.once('spawn', resolvePromise);
    child.once('error', reject);
  });
  const pid = child.pid;
  child.unref();
  return pid;
}

async function desktopProcesses() {
  // Without --exe there is nothing to match, and a missing value must read as
  // "cannot enumerate" rather than throwing from deep inside a query helper.
  if (typeof exe !== 'string' || exe.trim() === '') {
    return { ok: false, error: 'desktop executable path is unknown (--exe missing)' };
  }
  const escaped = exe.replace(/'/g, "''");
  const script = [
    `$target=[IO.Path]::GetFullPath('${escaped}')`,
    "$p=@(Get-Process -Name 'DeepSeek Harness' -ErrorAction SilentlyContinue | Where-Object { try { [IO.Path]::GetFullPath($_.Path) -ieq $target } catch { $false } })",
    '@($p | ForEach-Object { $_.Id }) | ConvertTo-Json -Compress',
  ].join('; ');
  const listing = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    timeoutMs: 30_000,
  });
  if (listing.code !== 0) {
    return { ok: false, error: listing.stderr || `process query exit ${listing.code}` };
  }
  const text = listing.stdout.trim();
  if (!text) return { ok: true, pids: [] };
  try {
    const parsed = JSON.parse(text);
    const pids = (Array.isArray(parsed) ? parsed : [parsed])
      .map((value) => Number(value))
      .filter((value) => Number.isInteger(value) && value > 0 && value !== process.pid);
    return { ok: true, pids };
  } catch {
    return { ok: false, error: `cannot parse process list: ${text}` };
  }
}

async function waitForDesktopExit(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const processes = await desktopProcesses();
    if (!processes.ok) return processes;
    if (processes.pids.length === 0) return { ok: true, pids: [] };
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
  }
  return desktopProcesses();
}

/**
 * Take down every Desktop process, gracefully first and forcibly after.
 *
 * A single Electron app runs several processes that share one executable: the
 * window owner, GPU, utility and renderer helpers. Only the window owner has a
 * main window, so `CloseMainWindow()` is best effort and the remaining PIDs are
 * always terminated explicitly. Leaving even one helper alive keeps the running
 * instance authoritative, and the next launch then exits immediately because
 * the app is single-instance.
 *
 * @returns {Promise<{code: number, stdout: string, stderr: string}>}
 */
async function closeDesktop() {
  const initial = await desktopProcesses();
  if (!initial.ok) return { code: 1, stderr: initial.error };
  if (initial.pids.length === 0) return { code: 0, stdout: '', stderr: '' };

  const ids = initial.pids.join(',');
  await run('powershell.exe', [
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `$ids=@(${ids}); foreach($id in $ids){ $p=Get-Process -Id $id -ErrorAction SilentlyContinue; if($p){ [void]$p.CloseMainWindow() } }`,
  ], { timeoutMs: 20_000 });

  const graceful = await waitForDesktopExit(10_000);
  if (!graceful.ok) return { code: 1, stderr: graceful.error };
  if (graceful.pids.length === 0) return { code: 0, stdout: '', stderr: '' };

  // Force-terminate every survivor, then confirm the whole set is gone. The
  // second pass catches helpers that a surviving parent re-spawned while the
  // first pass was running.
  for (const pid of graceful.pids) {
    await run('taskkill', desktopKillArgs(pid), { timeoutMs: 20_000 });
  }
  let remaining = await waitForDesktopExit(Math.max(5_000, CLOSE_TIMEOUT_MS - 10_000));
  if (!remaining.ok) return { code: 1, stderr: remaining.error };
  if (remaining.pids.length > 0) {
    for (const pid of remaining.pids) {
      await run('taskkill', desktopKillArgs(pid), { timeoutMs: 20_000 });
    }
    remaining = await waitForDesktopExit(10_000);
    if (!remaining.ok) return { code: 1, stderr: remaining.error };
  }
  return remaining.pids.length === 0
    ? { code: 0, stdout: '', stderr: '' }
    : { code: 1, stdout: '', stderr: `still running: ${remaining.pids.join(',')}` };
}

async function installedCoreVersion() {
  try {
    return await readDesktopVersion(exe);
  } catch {
    return '';
  }
}

async function waitVersion(expected, timeoutMs = 120_000) {
  if (!parse(expected)) return null;
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const current = await installedCoreVersion();
    if (versionMatches(current, expected)) return normalizeProductVersion(current);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1500));
  }
  return null;
}

async function waitHeartbeat(launchedAt, timeoutMs = 120_000, path = heartbeatPath, expectedRun = runId) {
  if (!path) return { ok: false, reason: 'heartbeat path missing' };
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const heartbeat = JSON.parse(await readFile(path, 'utf8'));
      const at = Date.parse(heartbeat.updatedAt || '');
      const runMatches = !expectedRun || heartbeat.run === expectedRun;
      if (
        Number.isFinite(at)
        && at >= launchedAt
        && heartbeat.state === 'settled'
        && Number.isInteger(heartbeat.pid)
        && heartbeat.pid !== process.pid
        && runMatches
      ) {
        return { ok: true, heartbeat };
      }
    } catch {
      // The restarted app has not written its heartbeat yet.
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 1500));
  }
  return { ok: false, reason: 'heartbeat timeout' };
}

/**
 * Watch the relaunched desktop's captured stdout/stderr until it reports a
 * plugin failure or stays clean for the whole settle window. A single read right
 * after the heartbeat races with the host: a bundle rejected by the dsh
 * compatibility gate is reported only once the profile loads, and the host may
 * exit with code 1 seconds later.
 * @param {string} logPath
 * @returns {Promise<string[]>} failure lines, empty when the window stays clean
 */
async function watchStartupLog(logPath) {
  const deadline = Date.now() + STARTUP_LOG_WATCH_MS;
  for (;;) {
    let text = '';
    try { text = await readFile(logPath, 'utf8'); } catch { /* log is best effort */ }
    const failures = startupLogFailures(text);
    if (failures.length > 0) return failures;
    if (Date.now() >= deadline) return [];
    await new Promise((resolvePromise) => setTimeout(resolvePromise, STARTUP_LOG_POLL_MS));
  }
}

/**
 * Confirm the app is really running after a launch, not just that spawn resolved.
 *
 * The Desktop is single-instance: when any other process of the same executable
 * is still alive, a freshly spawned instance hands its request to that instance
 * and exits at once. `spawn` still reports success, so a launch can "succeed"
 * while no new instance exists.
 *
 * Requiring the exact process this helper spawned is the only reliable proof.
 * Listing the executable is not enough: a leftover instance, or NSIS auto-start
 * racing the launch, satisfies "some process exists" while the process we
 * started has already exited.
 *
 * @param {number} launchedAt Epoch milliseconds taken before the spawn.
 * @param {number} [timeoutMs] How long to wait for it to appear.
 * @param {number} [expectedPid] The pid `launchDesktop` returned.
 * @returns {Promise<{ok: boolean, pids?: number[], reason?: string}>}
 */
async function waitDesktopRunning(launchedAt, timeoutMs = 30_000, expectedPid = undefined) {
  const deadline = Date.now() + timeoutMs;
  let listing = { ok: false, error: 'not enumerated yet' };
  let vanished = false;
  for (;;) {
    listing = await desktopProcesses();
    if (listing.ok) {
      if (expectedPid === undefined) {
        if (listing.pids.length > 0) return { ok: true, pids: listing.pids };
      } else if (listing.pids.includes(expectedPid)) {
        return { ok: true, pids: listing.pids, adopted: false };
      } else if (listing.pids.length > 0) {
        // Our child handed off and exited, but the executable IS running. This is
        // the single-instance case: either NSIS auto-started the app before our
        // spawn, or another instance already owned the lock. The app being up is
        // what the caller needs, so accept it — requiring our own pid here turned
        // a successful install into a rollback, which is far worse than the
        // ambiguity it was meant to remove.
        return { ok: true, pids: listing.pids, adopted: true };
      } else {
        // Nothing of this executable is alive: the launch really did die.
        vanished = true;
        break;
      }
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
  }
  return {
    ok: false,
    reason: listing.ok
      ? 'launch-exited-immediately'
      : `cannot list processes: ${listing.error || 'unknown error'}`,
  };
}

/**
 * Ask Windows to show and activate the relaunched Desktop's main window.
 *
 * A process started by a background helper has no foreground rights, so Windows
 * creates its window behind whatever is currently active. `ShowWindowAsync`
 * restores it if it was minimised or hidden, and `SetForegroundWindow` brings it
 * forward — otherwise the update looks like it "did not reopen the app" and the
 * user clicks the icon again, which only hands off to the single instance.
 *
 * Best effort: a host that forbids the Win32 call (constrained language, another
 * desktop session) must not turn a successful update into a failure.
 *
 * @param {number} [attempts] How many times to try.
 * @returns {Promise<boolean>} Whether a window was activated.
 */
async function bringDesktopToFront(attempts = 3) {
  if (process.platform !== 'win32') return false;
  if (typeof exe !== 'string' || exe.trim() === '') return false;
  const escaped = exe.replace(/'/g, "''");
  const script = [
    `$target=[IO.Path]::GetFullPath('${escaped}')`,
    // Only the window owner has a non-zero handle; helper processes do not.
    '$owners=@(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 })',
    '$match=@($owners | Where-Object { try { [IO.Path]::GetFullPath($_.Path) -ieq $target } catch { $false } })',
    'if($match.Count -eq 0){ exit 3 }',
    '$h=$match[0].MainWindowHandle',
    "$sig='[DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport(\"user32.dll\")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);'",
    'try { Add-Type -MemberDefinition $sig -Name DshFg -Namespace Dsh -ErrorAction Stop | Out-Null } catch { }',
    // SW_RESTORE = 9: un-minimise and show without changing the size.
    'try { [Dsh.DshFg]::ShowWindowAsync($h, 9) | Out-Null; [Dsh.DshFg]::SetForegroundWindow($h) | Out-Null } catch { exit 2 }',
    'exit 0',
  ].join('; ');

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    const result = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      timeoutMs: 15_000,
    });
    if (result.code === 0) return true;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 800));
  }
  return false;
}

async function launchAndVerify() {
  // NSIS may auto-start the installed app before returning. A second start
  // cannot produce a fresh heartbeat because the desktop is single-instance,
  // so close every leftover instance and always verify a process we launched.
  // A surviving helper keeps the old instance authoritative and makes the new
  // one exit silently, which is why this must be a full close, not a nudge.
  const closed = await closeDesktop();
  if (closed.code !== 0) {
    return { ok: false, reason: `无法关闭安装器启动的 Desktop：${closed.stderr || 'unknown error'}` };
  }
  await new Promise((resolvePromise) => setTimeout(resolvePromise, 500));
  const launchedAt = Date.now();
  const logPath = appStartupLogPath();
  const launchedPid = await launchDesktop(logPath);
  const running = await waitDesktopRunning(launchedAt, 30_000, launchedPid);
  if (!running.ok) {
    return {
      ok: false,
      reason: `无法确认 Desktop 已启动：${running.reason}`,
      logPath,
    };
  }
  // An adopted process is one we did not spawn — the single-instance handoff. Its
  // heartbeat is written under our app directory either way, so the checks below
  // still apply; only the "we own this pid" guarantee is relaxed.
  const heartbeat = await waitHeartbeat(launchedAt);
  if (!heartbeat.ok) return { ...heartbeat, logPath };
  // The window exists once the app has written its settled heartbeat, so activate
  // it here rather than after the startup-log watch: that watch can take tens of
  // seconds, and until then the app sits behind whatever the user was looking at.
  const foreground = await bringDesktopToFront();
  if (logPath) {
    const failures = await watchStartupLog(logPath);
    if (failures.length > 0) {
      return {
        ok: false,
        reason: 'startup log reports plugin activation failures',
        failures,
        logPath,
      };
    }
  }
  // The heartbeat was written before the log watch, which can take tens of
  // seconds. Re-check that the app is still alive, otherwise a crash after
  // `settled` would be reported as a healthy update and the rollback skipped.
  const alive = await desktopProcesses();
  if (!alive.ok || alive.pids.length === 0) {
    return {
      ok: false,
      reason: alive.ok
        ? '重新启动的 Desktop 在启动验证期间退出'
        : `无法确认 Desktop 仍在运行：${alive.error || 'unknown error'}`,
      logPath,
    };
  }
  // The app is up; put its window in front. Without this the relaunched Desktop
  // opens behind whatever the user was looking at, which reads as "the restart
  // did not bring the app back". Retried once more here in case the window was
  // still being created when the first attempt ran.
  const activated = foreground || await bringDesktopToFront(2);
  return {
    ...heartbeat,
    startupLog: logPath ? 'ok' : 'unavailable',
    pids: alive.pids,
    foreground: activated,
  };
}

async function pnpmInstall(options = {}) {
  if (!pnpmPath) return { code: -1, stdout: '', stderr: 'pnpm path missing', timedOut: false };
  const args = [
    pnpmPath,
    'install',
    '--ignore-scripts',
    options.frozen ? '--frozen-lockfile' : '--no-frozen-lockfile',
  ];
  if (options.offline) args.push('--offline');
  return run(process.execPath, args, {
    cwd: profileDir,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '' },
    timeoutMs: options.timeoutMs ?? PNPM_TIMEOUT_MS,
  });
}

async function verifyInstalled(plan) {
  const failures = [];
  for (const item of (plan.items || []).filter((entry) => entry.action === 'update')) {
    const expectedVersion = item.version || item.to;
    const manifestPath = join(profileDir, 'node_modules', ...item.name.split('/'), 'package.json');
    try {
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      if (manifest.version !== expectedVersion) {
        failures.push(`${item.name}: expected ${expectedVersion}, got ${manifest.version}`);
        continue;
      }
      const root = dirname(manifestPath);
      const entry = typeof manifest.main === 'string'
        ? manifest.main
        : (manifest.exports && typeof manifest.exports === 'object' && typeof manifest.exports['.'] === 'string'
          ? manifest.exports['.']
          : null);
      if (entry && !existsSync(join(root, entry))) failures.push(`${item.name}: entry missing (${entry})`);
      if (manifest.dsh?.bundle?.patch && !existsSync(join(root, manifest.dsh.bundle.patch))) {
        failures.push(`${item.name}: bundle patch missing`);
      }
    } catch (error) {
      failures.push(`${item.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return failures;
}

async function verifyAllDependencies() {
  const failures = [];
  try {
    const manifest = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8'));
    for (const name of Object.keys(manifest.dependencies || {})) {
      if (!existsSync(join(profileDir, 'node_modules', ...name.split('/'), 'package.json'))) {
        failures.push(`${name}: dependency is not installed`);
      }
    }
  } catch (error) {
    failures.push(`profile package.json: ${error instanceof Error ? error.message : String(error)}`);
  }
  return failures;
}

async function backupProfileFiles(destination) {
  return backupProfileConfig(profileDir, destination);
}

async function restoreProfileBackup() {
  const candidates = [
    rollbackPackage,
    backupDir ? join(backupDir, 'package.json') : '',
  ].filter(Boolean);
  const sourcePackage = candidates.find((candidate) => existsSync(candidate));
  if (!sourcePackage) return { ok: false, detail: 'profile backup is missing' };
  const source = dirname(sourcePackage);
  try {
    await restoreProfileConfig(source, profileDir);
    // pnpm only honours pnpm-lock.yaml; the presence of a package-lock.json says
    // nothing about whether `--frozen-lockfile` can succeed. Treating it as a
    // frozen install made the restore fail on a profile that had no pnpm lock at
    // all — exactly when a rollback matters most.
    const hasPnpmLock = existsSync(join(profileDir, 'pnpm-lock.yaml'));
    let install = await pnpmInstall({
      frozen: hasPnpmLock,
      offline: true,
      timeoutMs: 5 * 60_000,
    });
    const offlineSucceeded = install.code === 0;
    if (!offlineSucceeded) {
      // The retry must be allowed to rewrite the lockfile: the restored manifest
      // and the restored lockfile can disagree, and only a non-frozen install can
      // reconcile them.
      install = await pnpmInstall({ frozen: false, offline: false });
    }
    if (install.code !== 0) {
      return {
        ok: false,
        detail: (install.stderr || install.stdout).slice(-4000) || `pnpm exit ${install.code}`,
      };
    }
    const missing = await verifyAllDependencies();
    if (missing.length > 0) return { ok: false, detail: missing.join('\n') };
    return { ok: true, offline: offlineSucceeded };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

async function updatePlugins(plan) {
  const updates = (plan.items || []).filter((item) => item.action === 'update' && item.to);
  result.kept = (plan.items || []).filter((item) => item.action === 'keep').map((item) => ({
    name: item.name,
    version: item.from,
    reason: item.reason,
  }));
  if (updates.length === 0) return { ok: true, skipped: true };

  const manifestPath = join(profileDir, 'package.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (!manifest.dependencies || typeof manifest.dependencies !== 'object') {
    return { ok: false, detail: 'profile package.json has no dependencies' };
  }
  for (const item of updates) manifest.dependencies[item.name] = item.to;
  await writeJson(manifestPath, manifest);
  const install = await pnpmInstall();
  if (install.code !== 0) {
    return {
      ok: false,
      detail: (install.stderr || install.stdout).slice(-4000) || `pnpm exit ${install.code}`,
    };
  }
  const failures = [...await verifyInstalled(plan), ...await verifyAllDependencies()];
  if (failures.length > 0) return { ok: false, detail: failures.join('\n') };
  result.updated = updates.map((item) => ({
    name: item.name,
    from: item.from,
    to: item.version || item.to,
  }));
  return { ok: true };
}

async function rollbackCore() {
  const current = await installedCoreVersion();
  if (!coreRollbackRequired(current, rollbackVersion)) {
    const version = normalizeProductVersion(current);
    result.coreVersion = version;
    return { ok: true, unchanged: true, version };
  }
  if (!rollbackInstaller || !existsSync(rollbackInstaller)) {
    return {
      ok: false,
      reason: 'no-rollback-installer',
      ...(rollbackInstallerError ? { detail: rollbackInstallerError } : {}),
    };
  }
  const closed = await closeDesktop();
  if (closed.code !== 0) {
    return { ok: false, reason: 'close-desktop-failed', detail: (closed.stderr || '').slice(-1000) };
  }
  const installed = await runInstaller(rollbackInstaller, ['/S', '--updated']);
  if (installed.code !== 0) {
    return {
      ok: false,
      reason: installed.timedOut ? 'installer-timeout' : `installer-exit-${installed.code}`,
      detail: (installed.stderr || installed.stdout).slice(-2000),
    };
  }
  const version = await waitVersion(rollbackVersion || '');
  if (!version) return { ok: false, reason: 'rollback-version-not-observed' };
  result.coreVersion = version;
  return { ok: true, version };
}

async function failWithRollback(message, detail = '', options = {}) {
  if (!coreMutated && !profileMutated) {
    let healthy = { ok: false };
    if (options.relaunch !== false) {
      healthy = await launchAndVerify().catch((error) => ({ ok: false, reason: error.message }));
    }
    await save({
      state: 'failed',
      message,
      failure: message,
      detail,
      appHealthy: healthy.ok,
      startupLog: healthy.startupLog || null,
      startupLogDetail: healthy.failures || null,
      healthDetail: healthy.reason || null,
    });
    return;
  }

  await save({ state: 'rolling-back', message: `更新失败，正在回滚：${message}`, detail });
  let coreRolledBack = null;
  let coreRollbackDetail = null;
  if (coreMutated) {
    const core = await rollbackCore();
    coreRolledBack = core.ok === true;
    if (!core.ok) coreRollbackDetail = core;
  }
  let profileRestored = null;
  let profileDetail = null;
  if (profileMutated) {
    const restored = await restoreProfileBackup();
    profileRestored = restored.ok === true;
    if (!restored.ok) profileDetail = restored.detail;
  }

  let healthy = { ok: false };
  if (options.relaunch !== false) {
    healthy = await launchAndVerify().catch((error) => ({ ok: false, reason: error.message }));
  }
  const outcome = decideRollbackOutcome({
    appHealthy: healthy.ok,
    coreMutated,
    coreRolledBack,
    profileMutated,
    profileRestored,
  });
  await save({
    state: outcome.state,
    message: outcome.rolledBack
      ? `已回滚：${message}`
      : rollbackMessage({
        complete: outcome.rolledBack,
        coreMutated,
        coreRolledBack,
        profileMutated,
        profileRestored,
        appHealthy: healthy.ok,
        failure: message,
      }),
    failure: message,
    detail,
    rolledBack: outcome.rolledBack,
    coreRolledBack,
    coreRollbackDetail,
    profileRestored,
    profileDetail,
    appHealthy: healthy.ok,
    startupLog: healthy.startupLog || null,
    startupLogDetail: healthy.failures || null,
    healthDetail: healthy.reason || null,
  });
}

async function rollbackOnly() {
  await save({ state: 'closing', message: '正在关闭 DeepSeek Harness…' });
  const closed = await closeDesktop();
  if (closed.code !== 0) {
    await save({
      state: 'failed',
      message: `无法安全关闭 DeepSeek Harness：${closed.stderr || 'unknown error'}`,
      rolledBack: false,
      appHealthy: false,
    });
    return;
  }

  const current = await installedCoreVersion();
  const coreRequired = !profileOnly && Boolean(
    rollbackVersion
    && parse(rollbackVersion)
    && !versionMatches(current, rollbackVersion),
  );
  const hasProfileBackup = Boolean(
    (rollbackPackage && existsSync(rollbackPackage))
    || (backupDir && existsSync(join(backupDir, 'package.json'))),
  );
  coreMutated = coreRequired;
  profileMutated = hasProfileBackup;

  await save({ state: 'rolling-back', message: `正在回滚到 ${rollbackVersion || '上一版本'}…` });
  let coreRolledBack = null;
  let coreRollbackDetail = null;
  if (coreRequired) {
    const core = await rollbackCore();
    coreRolledBack = core.ok === true;
    if (!core.ok) coreRollbackDetail = core;
  }
  let profileRestored = null;
  let profileDetail = null;
  if (hasProfileBackup) {
    const restored = await restoreProfileBackup();
    profileRestored = restored.ok === true;
    if (!restored.ok) profileDetail = restored.detail;
  }

  const healthy = await launchAndVerify().catch((error) => ({ ok: false, reason: error.message }));
  const outcome = decideRollbackOutcome({
    appHealthy: healthy.ok,
    coreMutated,
    coreRolledBack,
    profileMutated,
    profileRestored,
  });
  await save({
    state: outcome.state,
    message: outcome.rolledBack
      ? (profileOnly
        ? '插件 profile 已回滚；核心保持当前版本，应用已重新启动'
        : '回滚完成：应用已重新启动，启动日志与更新插件心跳验证通过')
      : rollbackMessage({
        complete: outcome.rolledBack,
        coreMutated,
        coreRolledBack,
        profileMutated,
        profileRestored,
        appHealthy: healthy.ok,
      }),
    rolledBack: outcome.rolledBack,
    profileOnly,
    coreRolledBack,
    coreRollbackDetail,
    profileRestored,
    profileDetail,
    appHealthy: healthy.ok,
    startupLog: healthy.startupLog || null,
    startupLogDetail: healthy.failures || null,
    healthDetail: healthy.reason || null,
  });
}

async function updateFlow() {
  const plan = JSON.parse(await readFile(planPath, 'utf8'));
  result.targetCore = plan.targetCore;
  await save({ state: 'closing', message: '正在关闭 DeepSeek Harness…' });
  const closed = await closeDesktop();
  if (closed.code !== 0) {
    await failWithRollback(
      `无法安全关闭 DeepSeek Harness：${closed.stderr || 'unknown error'}`,
      '',
      { relaunch: false },
    );
    return;
  }

  if (installerPath) {
    coreMutated = true;
    const installDir = dirname(exe);
    const stagingBefore = await installerStagingDirs(installDir);
    await save({ state: 'installing-core', message: `正在安装 DeepSeek Harness ${plan.targetCore}…` });
    let attempt = await runInstallerGuarded(installerPath, ['/S', '--updated']);
    let installed = attempt.installed;
    if (installed.code !== 0 && attempt.appRelaunched) {
      // The old app was started again while the installer was extracting. It
      // holds the install directory open and made the swap fail; close it and
      // retry the installer once.
      await forceCloseDesktop().catch(() => {});
      await save({
        state: 'installing-core',
        message: `核心安装被重新启动的旧实例打断（exit ${installed.code}），已关闭旧实例，正在重试…`,
      });
      attempt = await runInstallerGuarded(installerPath, ['/S', '--updated']);
      installed = attempt.installed;
    }
    if (installed.code !== 0) {
      const current = await installedCoreVersion();
      if (!coreRollbackRequired(current, rollbackVersion)) coreMutated = false;
      await cleanupInstallerStaging(installDir, stagingBefore).catch(() => {});
      await failWithRollback(
        installed.timedOut ? '核心安装超时' : `核心安装失败（exit ${installed.code}）`,
        (installed.stderr || installed.stdout).slice(-4000),
      );
      return;
    }
    const version = await waitVersion(plan.targetCore);
    if (!version) {
      const current = await installedCoreVersion();
      if (!coreRollbackRequired(current, rollbackVersion)) coreMutated = false;
      await cleanupInstallerStaging(installDir, stagingBefore).catch(() => {});
      await failWithRollback(`安装后未检测到精确版本 ${plan.targetCore}（当前 ${current || '未知'}）`);
      return;
    }
    await cleanupInstallerStaging(installDir, stagingBefore).catch(() => {});
    result.coreVersion = version;
  }

  const willUpdatePlugins = (plan.items || []).some((item) => item.action === 'update');
  if (willUpdatePlugins) profileMutated = true;
  await save({ state: 'updating-plugins', message: '正在安装兼容插件…' });
  const plugins = await updatePlugins(plan);
  if (!plugins.ok) {
    await failWithRollback('插件更新或静态健康检查失败', plugins.detail);
    return;
  }

  // The profile was rewritten while the app was closed. An instance started
  // during the install holds the single-instance lock and the old module graph,
  // so the relaunched app could neither start nor show the update. Close again
  // and require a process we launched ourselves; `launchAndVerify` fails loudly
  // instead of reporting success when the new instance exits immediately.
  const residue = await desktopProcesses();
  if (residue.ok && residue.pids.length > 0) {
    await save({
      state: 'verifying-app',
      message: '检测到更新期间启动的旧实例，正在重新启动以载入新版本…',
      staleInstances: residue.pids.length,
    });
  }

  await save({ state: 'verifying-app', message: '正在启动并验证新的 DeepSeek Harness…' });
  const healthy = await launchAndVerify().catch((error) => ({ ok: false, reason: error.message }));
  if (!healthy.ok) {
    await failWithRollback(`新版本启动后未通过启动健康验证：${healthy.reason || 'unknown'}`, (healthy.failures || []).join('\n'));
    return;
  }
  result.coreVersion = result.coreVersion || await installedCoreVersion();
  await save({
    state: 'succeeded',
    message: '更新完成：应用已稳定运行，启动日志无插件激活失败，更新插件心跳与 profile 依赖完整性检查通过',
    appHealthy: true,
    startupLog: healthy.startupLog || null,
    relaunchedPids: healthy.pids || null,
    profileDependencies: 'ok',
  });
  if (installerPath) await unlink(installerPath).catch(() => {});
}

async function recoverAfterCrash() {
  const previous = await readJson(resultPath, null);
  if (previous && ['succeeded', 'failed', 'rolled-back'].includes(previous.state)) return;
  coreMutated = previous?.coreMutated === true;
  profileMutated = previous?.profileMutated === true;
  const previousState = previous?.state || 'unknown';
  result.targetCore = previous?.targetCore || result.targetCore;
  result.coreVersion = previous?.coreVersion || result.coreVersion;
  result.recoveredFrom = previousState;
  const detail = `supervisor detected an abnormal helper exit while state=${previousState}`;
  await failWithRollback('更新助手异常退出，已触发自动恢复', detail);
}

async function main() {
  if (!exe || !profileDir || !resultPath) throw new Error('helper requires --exe, --profile and --result');
  if (recoverOnly) return recoverAfterCrash();
  if (rollbackMode) return rollbackOnly();
  return updateFlow();
}

const isMain = Boolean(process.argv[1])
  && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (isMain) {
  main().catch(async (error) => {
    const detail = error instanceof Error ? error.message : String(error);
    await failWithRollback('helper 异常', detail).catch(async () => {
      await save({ state: 'failed', message: detail, appHealthy: false }).catch(() => {});
      if (exe) {
        // Last-resort relaunch: the update could not recover, but leaving the user
        // with no window at all is worse than an un-updated app.
        await launchDesktop().catch(() => {});
        await bringDesktopToFront().catch(() => {});
      }
    });
    process.exitCode = 1;
  });
}

export {
  backupProfileFiles,
  bringDesktopToFront,
  cleanupInstallerStaging,
  closeDesktop,
  failWithRollback,
  installerStagingDirs,
  launchAndVerify,
  launchDesktop,
  restoreProfileBackup,
  run,
  runInstaller,
  updatePlugins,
  updateFlow,
  waitDesktopRunning,
  waitHeartbeat,
  waitVersion,
};
