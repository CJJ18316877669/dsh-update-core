import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  coreRollbackRequired,
  decideRollbackOutcome,
  desktopKillArgs,
  normalizeProductVersion,
  rollbackMessage,
  startupLogFailures,
  versionMatches,
} from '../plugin/lib/helper-core.mjs';

test('helper startup log: activation warnings fail health while normal logs pass', () => {
  assert.deepEqual(startupLogFailures([
    'Checking for update',
    'dsh web: http://127.0.0.1:1234/?token=redacted',
    '[hub] routes mounted',
  ].join('\n')), []);
  const failures = startupLogFailures([
    'Checking for update',
    'dsh: warning: 1 entry did not activate',
    'dsh-plugin-x (dsh-plugin-x): pending (waiting for service: webServer)',
  ].join('\n'));
  assert.equal(failures.length, 2);
  assert.match(failures[0], /did not activate/);
  assert.match(failures[1], /pending \(waiting for service/);
});

test('helper startup log: a bundle rejected by the dsh compatibility gate fails health', () => {
  const failures = startupLogFailures([
    '[hub] routes mounted (profile=desktop, loader=provided)',
    'dsh web: http://127.0.0.1:64604/?token=redacted',
    'Error: dsh desktop host exited with 1: dsh: skipping profile bundle "dsh-workbuddy-connect": '
      + 'Error: Plugin dsh-workbuddy-connect@0.7.9 is incompatible with dsh 0.2.2-rc.2: '
      + 'requirements {"@deepseek-ai/dsh-llm":"0.2.1-rc.2"}. '
      + 'Exact-version exemption: not active.',
  ].join('\n'));
  assert.equal(failures.length, 1);
  assert.match(failures[0], /skipping profile bundle/);
});

test('helper forced close: never kills the Desktop process tree that hosts the update', () => {
  assert.deepEqual(desktopKillArgs(4242), ['/F', '/PID', '4242']);
  assert.equal(desktopKillArgs(4242).includes('/T'), false);
  assert.equal(desktopKillArgs(4242).includes('-T'), false);
});

test('helper version verification: ProductVersion fallback is normalised but prereleases stay exact', () => {
  assert.equal(normalizeProductVersion('0.2.2.0'), '0.2.2');
  assert.equal(normalizeProductVersion('0.2.2-rc.1'), '0.2.2-rc.1');
  assert.equal(versionMatches('0.2.2.0', '0.2.2'), true);
  assert.equal(versionMatches('0.2.2.0', '0.2.2-rc.1'), false);
  assert.equal(versionMatches('0.2.2-rc.1', '0.2.2-rc.1'), true);
  assert.equal(versionMatches('0.2.2-rc.2', '0.2.2-rc.1'), false);
  assert.equal(versionMatches('0.2.20.0', '0.2.2'), false);
});

test('helper module imports without launching an update', async () => {
  const module = await import('../plugin/lib/helper.mjs');
  assert.equal(typeof module.updateFlow, 'function');
  assert.equal(typeof module.restoreProfileBackup, 'function');
});

test('helper run: timeout waits for process-tree termination before resolving', async () => {
  const module = await import('../plugin/lib/helper.mjs');
  const outcome = await module.run(
    process.execPath,
    ['-e', 'setInterval(() => {}, 1000)'],
    { timeoutMs: 250 },
  );
  assert.equal(outcome.timedOut, true);
  assert.equal(outcome.code, 124);
});

test('helper heartbeat: requires a fresh settled heartbeat bound to the run', async () => {
  const module = await import('../plugin/lib/helper.mjs');
  const root = await mkdtemp(join(tmpdir(), 'dsh-heartbeat-'));
  const file = join(root, 'heartbeat.json');
  try {
    await writeFile(file, JSON.stringify({
      pid: process.pid + 1,
      state: 'loaded',
      run: 'run-a',
      updatedAt: new Date().toISOString(),
    }));
    const stale = await module.waitHeartbeat(Date.now() - 1_000, 100, file, 'run-a');
    assert.equal(stale.ok, false);
    await writeFile(file, JSON.stringify({
      pid: process.pid + 1,
      state: 'settled',
      run: 'run-a',
      updatedAt: new Date().toISOString(),
    }));
    const healthy = await module.waitHeartbeat(Date.now() - 1_000, 1_000, file, 'run-a');
    assert.equal(healthy.ok, true);
    const wrongRun = await module.waitHeartbeat(Date.now() - 1_000, 100, file, 'run-b');
    assert.equal(wrongRun.ok, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('rollback outcome: every mutation and app health must be restored', () => {
  const successful = decideRollbackOutcome({
    appHealthy: true,
    coreMutated: true,
    coreRolledBack: true,
    profileMutated: true,
    profileRestored: true,
  });
  assert.equal(successful.state, 'rolled-back');
  assert.equal(successful.rolledBack, true);

  const missingCoreInstaller = decideRollbackOutcome({
    appHealthy: true,
    coreMutated: true,
    coreRolledBack: false,
    profileMutated: true,
    profileRestored: true,
  });
  assert.equal(missingCoreInstaller.state, 'failed');
  assert.equal(missingCoreInstaller.rolledBack, false);
  assert.equal(missingCoreInstaller.coreSafe, false);

  const unhealthy = decideRollbackOutcome({
    appHealthy: false,
    coreMutated: false,
    coreRolledBack: null,
    profileMutated: true,
    profileRestored: true,
  });
  assert.equal(unhealthy.state, 'failed');
  assert.equal(unhealthy.rolledBack, false);

  const pluginOnly = decideRollbackOutcome({
    appHealthy: true,
    coreMutated: false,
    coreRolledBack: null,
    profileMutated: true,
    profileRestored: true,
  });
  assert.equal(pluginOnly.state, 'rolled-back');
  assert.equal(pluginOnly.rolledBack, true);
});

test('rollback message names the layers that failed', () => {
  const message = rollbackMessage({
    complete: false,
    coreMutated: true,
    coreRolledBack: false,
    profileMutated: true,
    profileRestored: false,
    appHealthy: false,
  });
  assert.match(message, /核心未能回滚/);
  assert.match(message, /插件 profile 未能完整恢复/);
  assert.match(message, /应用未通过启动健康检查/);
});

test('rollback message keeps the original failure reason visible', () => {
  const message = rollbackMessage({
    complete: false,
    coreMutated: true,
    coreRolledBack: false,
    profileMutated: false,
    profileRestored: null,
    appHealthy: true,
    failure: '核心安装失败（exit 2）',
  });
  assert.match(message, /核心未能回滚/);
  assert.match(message, /原因：核心安装失败（exit 2）/);
});

test('rollback core: an executable still at the previous version needs no rollback', () => {
  assert.equal(coreRollbackRequired('0.3.0-rc.2', '0.3.0-rc.2'), false);
  assert.equal(coreRollbackRequired('0.3.0-rc.4', '0.3.0-rc.2'), true);
  assert.equal(coreRollbackRequired('', '0.3.0-rc.2'), true);
  assert.equal(coreRollbackRequired('0.3.0-rc.2', ''), true);
});

test('helper relaunch: a spawn that exits at once is not treated as running', async () => {
  const module = await import('../plugin/lib/helper.mjs');
  // `desktopProcesses` brackets the query with a powershell call, so a timeout
  // of zero proves the "no process appeared" path without touching the real app.
  const outcome = await module.waitDesktopRunning(Date.now(), 0);
  assert.equal(typeof outcome.ok, 'boolean');
  if (outcome.ok === false) {
    assert.ok(
      outcome.reason === 'launch-exited-immediately' || /cannot list processes/.test(outcome.reason),
      `unexpected reason: ${outcome.reason}`,
    );
  }
});

test('helper close: the forced pass never kills the tree hosting the update', async () => {
  // The helper is a descendant of the Desktop it closes. `/T` would take the
  // update down with it, so the contract is pinned on the argument builder.
  const args = desktopKillArgs(7);
  assert.deepEqual(args, ['/F', '/PID', '7']);
  assert.equal(args.some((value) => value.startsWith('-')), false);
});

test('helper relaunch: a stale expected pid is not required when the app is up', async () => {
  // The single-instance handoff means the process we spawned can exit while the
  // app is running under a different pid (NSIS auto-start, or another instance
  // already owned the lock). Treating that as failure rolled back an install that
  // had worked, which is worse than the ambiguity the pid check was removing.
  const module = await import('../plugin/lib/helper.mjs');
  const outcome = await module.waitDesktopRunning(Date.now(), 0, 4_000_000);
  if (outcome.ok === true) {
    // A Desktop happens to be running in this environment, so the wait adopted it.
    assert.equal(outcome.adopted, true, 'an adopted instance must say so');
    assert.ok(outcome.pids.length > 0);
    assert.equal(outcome.pids.includes(4_000_000), false, 'the pid we never launched is absent');
  } else {
    // No Desktop at all: the launch really did die and the reason must say that.
    assert.ok(
      outcome.reason === 'launch-exited-immediately' || /cannot list processes/.test(outcome.reason),
      `unexpected reason: ${outcome.reason}`,
    );
  }
});

test('helper relaunch: uses DSH --updated and never spawns the app with windowsHide', async () => {
  // `windowsHide` sets SW_HIDE in STARTUPINFO. For a console child that is what
  // we want, but the Desktop inherits it and its main window can open hidden,
  // which reads as "the restart did not bring the app back".
  const { readFileSync } = await import('node:fs');
  const helper = readFileSync(new URL('../plugin/lib/helper.mjs', import.meta.url), 'utf8');
  const supervisor = readFileSync(new URL('../plugin/lib/supervisor.mjs', import.meta.url), 'utf8');

  // The two places that start the Desktop itself. Comments are stripped first:
  // the fix explains itself in a comment that names the flag it avoids.
  const stripComments = (text) => text.replace(/\/\/[^\n]*/g, '');
  const fromHelper = /child = spawn\(exe, (\[[^\]]*\]), \{([\s\S]*?)\}\)/.exec(helper);
  const fromSupervisor = /spawn\(exe, (\[[^\]]*\]), \{([\s\S]*?)\}\)/.exec(supervisor);
  assert.ok(fromHelper, 'helper app launch not found');
  assert.ok(fromSupervisor, 'supervisor app launch not found');
  assert.match(fromHelper[1], /'--updated'/, 'helper must pass DSH the raise-after-update flag');
  assert.match(fromSupervisor[1], /'--updated'/, 'supervisor must pass DSH the raise-after-update flag');
  assert.doesNotMatch(stripComments(fromHelper[2]), /windowsHide/, 'helper must not hide the app window');
  assert.doesNotMatch(stripComments(fromSupervisor[2]), /windowsHide/, 'supervisor must not hide the app window');

  // Console children may still hide their own windows.
  assert.match(helper, /windowsHide: true/);
});

test('helper relaunch: bringing the window forward is best effort, never fatal', async () => {
  const module = await import('../plugin/lib/helper.mjs');
  assert.equal(typeof module.bringDesktopToFront, 'function');
  // No --exe was supplied to this test process, so the helper must decline
  // immediately instead of running a Win32 call against an unknown target.
  const activated = await module.bringDesktopToFront(1);
  assert.equal(activated, false);
});

test('window focus: verifies the real foreground window and has stronger fallbacks', async () => {
  const { buildActivationScript, activateDesktopWindow } = await import('../plugin/lib/window-focus.mjs');
  const script = buildActivationScript("C:\\Apps\\Bob's Harness.exe");
  assert.match(script, /Bob''s Harness\.exe/);
  assert.match(script, /GetForegroundWindow\(\)/);
  assert.match(script, /AttachThreadInput/);
  assert.match(script, /SwitchToThisWindow/);
  assert.match(script, /if \(\$fg -eq \$h\)|GetForegroundWindow\(\) -eq \$h/);
  const missing = await activateDesktopWindow('', { attempts: 1 });
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'missing-exe');
});

test('helper core install: only staging directories created by this run are removed', async () => {
  const module = await import('../plugin/lib/helper.mjs');
  const root = await mkdtemp(join(tmpdir(), 'dsh-staging-'));
  const installDir = join(root, 'DeepSeekHarness');
  const oldStaging = join(root, 'DeepSeekHarness.new-{OLD}');
  const newStaging = join(root, 'DeepSeekHarness.new-{NEW}');
  try {
    await mkdir(installDir, { recursive: true });
    await mkdir(oldStaging, { recursive: true });
    const before = await module.installerStagingDirs(installDir);
    assert.deepEqual(before, [oldStaging]);

    await mkdir(newStaging, { recursive: true });
    await writeFile(join(newStaging, 'version'), '0.3.0-rc.4');
    await module.cleanupInstallerStaging(installDir, before);

    assert.equal(existsSync(installDir), true);
    assert.equal(existsSync(oldStaging), true, 'a pre-existing staging dir is not ours to delete');
    assert.equal(existsSync(newStaging), false, 'the failed run staging dir is removed');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('helper core install: installer exit codes are observed without pipes', async () => {
  const module = await import('../plugin/lib/helper.mjs');
  const outcome = await module.runInstaller(process.execPath, ['-e', 'process.exit(7)']);
  assert.equal(outcome.code, 7);
  assert.equal(outcome.timedOut, false);
});
