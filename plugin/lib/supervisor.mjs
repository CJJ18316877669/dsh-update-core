import { spawn } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, writeJson } from './store.mjs';
import { refreshRunLock, releaseRunLock, touchRunLock } from './run-lock.mjs';

const HELPER = fileURLToPath(new URL('./helper.mjs', import.meta.url));
/**
 * Hard ceiling on one helper run.
 *
 * A core update downloads an installer and waits for the app to come back; the
 * helper's own per-command timeouts already bound each step, so this only exists
 * to guarantee the supervisor regains control when a step hangs in a way its own
 * timeout could not catch.
 */
const HELPER_DEADLINE_MS = 30 * 60_000;

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? fallback : process.argv[index + 1];
}

const helperArgs = process.argv.slice(2);
const helperPath = resolve(arg('helper-path', HELPER));
const resultPath = arg('result');
const lockPath = arg('lock', '');
const runId = arg('run', '');
const exe = arg('exe', '');
const logPath = resultPath ? join(dirname(resultPath), 'helper.log') : '';
let log = null;
let lockHeartbeat = null;

function appendLog(text) {
  if (!log) return;
  try { log.write(`${new Date().toISOString()} ${text}\n`); } catch { /* best effort */ }
}

async function readState() {
  try {
    return JSON.parse(await readFile(resultPath, 'utf8'));
  } catch {
    return null;
  }
}

function terminal(state) {
  return Boolean(state && ['succeeded', 'failed', 'rolled-back'].includes(state.state));
}

function launchHelper(extra = []) {
  return new Promise((resolvePromise) => {
    appendLog(`[supervisor] launching helper ${extra.join(' ')}`.trim());
    const child = spawn(process.execPath, [helperPath, ...helperArgs, ...extra], {
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let settled = false;
    let watchdog = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (watchdog) clearTimeout(watchdog);
      appendLog(`[supervisor] helper exited code=${result.code}${result.error ? ` error=${result.error}` : ''}`);
      resolvePromise(result);
    };
    child.stdout?.on('data', (chunk) => appendLog(`[stdout] ${chunk.toString().trimEnd()}`));
    child.stderr?.on('data', (chunk) => appendLog(`[stderr] ${chunk.toString().trimEnd()}`));
    child.once('error', (error) => finish({ code: -1, error: error.message }));
    child.once('close', (code) => finish({ code: code ?? -1 }));
    // A helper that never exits would leave this supervisor waiting forever, and
    // its periodic lock heartbeat keeps the run lock fresh, so nothing else could
    // start either. Bound the wait and take the child down ourselves.
    watchdog = setTimeout(() => {
      appendLog('[supervisor] helper exceeded its deadline; terminating it');
      try { child.kill('SIGKILL'); } catch { /* best effort */ }
      finish({ code: -1, error: 'helper exceeded its deadline' });
    }, HELPER_DEADLINE_MS);
    watchdog.unref?.();
  });
}

async function relaunchDesktop() {
  if (!exe || !existsSync(exe)) return false;
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  return new Promise((resolvePromise) => {
    // No `windowsHide`: it sets SW_HIDE in STARTUPINFO and the relaunched app can
    // inherit it, opening its main window hidden instead of in front.
    const child = spawn(exe, [], { detached: true, stdio: 'ignore', env });
    const settle = (value) => resolvePromise(value);
    child.once('spawn', () => {
      child.unref();
      settle(true);
    });
    child.once('error', () => settle(false));
  });
}

/**
 * Bring the relaunched Desktop's window to the front.
 *
 * A process started by this background supervisor has no foreground rights, so
 * Windows opens its window behind the active application. Bounded and best
 * effort: a host that refuses the Win32 call must not fail the recovery.
 *
 * @returns {Promise<void>}
 */
async function activateDesktopWindow() {
  if (process.platform !== 'win32') return;
  const escaped = exe.replace(/'/g, "''");
  const script = [
    `$target=[IO.Path]::GetFullPath('${escaped}')`,
    '$owners=@(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 })',
    '$match=@($owners | Where-Object { try { [IO.Path]::GetFullPath($_.Path) -ieq $target } catch { $false } })',
    'if($match.Count -eq 0){ exit 3 }',
    '$h=$match[0].MainWindowHandle',
    "$sig='[DllImport(\"user32.dll\")] public static extern bool SetForegroundWindow(IntPtr hWnd); [DllImport(\"user32.dll\")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);'",
    'try { Add-Type -MemberDefinition $sig -Name DshFg -Namespace Dsh -ErrorAction Stop | Out-Null } catch { }',
    'try { [Dsh.DshFg]::ShowWindowAsync($h, 9) | Out-Null; [Dsh.DshFg]::SetForegroundWindow($h) | Out-Null } catch { exit 2 }',
    'exit 0',
  ].join('; ');
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const ok = await new Promise((resolvePromise) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true,
        stdio: 'ignore',
      });
      const timer = setTimeout(() => { try { child.kill(); } catch { /* best effort */ } resolvePromise(false); }, 15_000);
      timer.unref?.();
      child.once('error', () => { clearTimeout(timer); resolvePromise(false); });
      child.once('close', (code) => { clearTimeout(timer); resolvePromise(code === 0); });
    });
    if (ok) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 800));
  }
}

async function runSupervised() {
  if (!resultPath) throw new Error('supervisor requires --result');
  if (logPath) {
    log = createWriteStream(logPath, { flags: 'a' });
    log.on('error', () => { log = null; });
  }
  if (lockPath && runId) {
    await refreshRunLock(lockPath, runId, { pid: process.pid, role: 'supervisor' });
    lockHeartbeat = setInterval(() => {
      void touchRunLock(lockPath, runId);
    }, 30_000);
    lockHeartbeat.unref?.();
  }

  appendLog(`[supervisor] started pid=${process.pid} run=${runId || 'unknown'}`);
  const first = await launchHelper();
  let state = await readState();
  if (terminal(state)) {
    appendLog(`[supervisor] terminal state=${state.state}`);
    return 0;
  }

  appendLog(`[supervisor] helper ended without terminal state; starting recovery`);
  const recovery = await launchHelper(['--recover-only', '1']);
  state = await readState();
  if (terminal(state)) {
    appendLog(`[supervisor] recovery terminal state=${state.state}`);
    return 0;
  }

  appendLog('[supervisor] recovery failed; writing failed result');
  await writeJson(resultPath, {
    ...(state || {}),
    state: 'failed',
    message: `更新助手与自动恢复均异常退出（${first.code}/${recovery.code}）`,
    rolledBack: false,
    appHealthy: false,
    updatedAt: new Date().toISOString(),
  }).catch(() => {});
  await relaunchDesktop();
  // Recovery brought the app back; make sure the user can actually see it.
  await activateDesktopWindow().catch(() => {});
  return 1;
}

runSupervised().catch(async (error) => {
  appendLog(`[supervisor] fatal error: ${error instanceof Error ? error.message : String(error)}`);
  if (resultPath) {
    const state = await readState().catch(() => null);
    if (!terminal(state)) {
      await writeJson(resultPath, {
        ...(state || {}),
        state: 'failed',
        message: `更新 supervisor 异常：${error instanceof Error ? error.message : String(error)}`,
        rolledBack: false,
        appHealthy: false,
        updatedAt: new Date().toISOString(),
      }).catch(() => {});
    }
  }
  await relaunchDesktop();
  process.exitCode = 1;
}).finally(async () => {
  if (lockHeartbeat) clearInterval(lockHeartbeat);
  appendLog('[supervisor] stopped');
  log?.end();
  if (lockPath && runId) await releaseRunLock(lockPath, runId).catch(() => {});
});
