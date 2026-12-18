import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_ROLLBACK_TTL_DAYS,
  pruneUpdateArtifacts,
  rollbackPointIsExpired,
} from '../plugin/lib/retention.mjs';

test('retention: current rollback point and history are kept, obsolete installers removed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-retention-'));
  const runs = [
    '2026-11-11T03-00-00-000Z',
    '2026-11-11T02-00-00-000Z',
    '2026-11-11T01-00-00-000Z',
  ];
  try {
    for (const [index, run] of runs.entries()) {
      const dir = join(root, run);
      await mkdir(join(dir, 'profile-backup'), { recursive: true });
      await writeFile(join(dir, 'installer.exe'), `installer-${index}`);
      await writeFile(join(dir, 'rollback-installer.exe'), `rollback-${index}`);
      await writeFile(join(dir, 'profile-backup', 'package.json'), '{}');
      await writeFile(join(dir, 'result.json'), JSON.stringify({ state: 'succeeded', run }));
    }
    await mkdir(join(root, 'rollback'), { recursive: true });
    await writeFile(join(root, 'rollback', 'installer.exe'), 'legacy');

    const current = runs[0];
    const coreState = {
      lastRun: current,
      rollbackInstaller: join(root, current, 'rollback-installer.exe'),
      rollbackPackage: join(root, current, 'profile-backup', 'package.json'),
      profileBackup: join(root, current, 'profile-backup'),
    };
    const dryRun = await pruneUpdateArtifacts(root, { keepRuns: 2, coreState, dryRun: true });
    assert.equal(dryRun.dryRun, true);
    assert.ok(dryRun.planned.length > 0);
    assert.equal(existsSync(join(root, runs[1], 'installer.exe')), true);
    assert.equal(existsSync(join(root, 'rollback', 'installer.exe')), true);

    const outcome = await pruneUpdateArtifacts(root, { keepRuns: 2, coreState });
    assert.equal(outcome.skipped, null);
    // The newest run's installer.exe is not referenced by the rollback point
    // either: a failed run leaves a multi-hundred-MB download behind, and the
    // rollback installer is already protected through `preserveFiles`.
    assert.equal(existsSync(join(root, current, 'installer.exe')), false);
    assert.equal(existsSync(join(root, current, 'rollback-installer.exe')), true);
    assert.equal(existsSync(join(root, current, 'profile-backup', 'package.json')), true);
    assert.equal(existsSync(join(root, runs[1], 'result.json')), true);
    assert.equal(existsSync(join(root, runs[1], 'installer.exe')), false);
    assert.equal(existsSync(join(root, runs[1], 'rollback-installer.exe')), false);
    assert.equal(existsSync(join(root, runs[1], 'profile-backup')), false);
    assert.equal(existsSync(join(root, runs[2])), false);
    assert.equal(existsSync(join(root, 'rollback', 'installer.exe')), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('recycle bin: a rollback point expires only when it is old AND the app is healthy', () => {
  const day = 24 * 60 * 60_000;
  const now = Date.UTC(2026, 11, 7, 12, 0, 0);
  const aged = (days) => new Date(now - days * day).toISOString();

  // Fresh points stay regardless of health.
  assert.equal(rollbackPointIsExpired({ rollbackCreatedAt: aged(1) }, { now, appHealthy: true }).expired, false);
  assert.equal(rollbackPointIsExpired({ rollbackCreatedAt: aged(1) }, { now, appHealthy: true }).reason, 'too-young');

  // Old but unconfirmed health is never released.
  const unconfirmed = rollbackPointIsExpired({ rollbackCreatedAt: aged(10) }, { now, appHealthy: false });
  assert.equal(unconfirmed.expired, false);
  assert.equal(unconfirmed.reason, 'app-not-confirmed-healthy');

  // Old and healthy is the only releasable combination.
  const expired = rollbackPointIsExpired({ rollbackCreatedAt: aged(10) }, { now, appHealthy: true });
  assert.equal(expired.expired, true);
  assert.equal(expired.reason, 'expired');

  // Boundaries: exactly the TTL counts as expired, one minute less does not.
  const ttl = DEFAULT_ROLLBACK_TTL_DAYS;
  assert.equal(rollbackPointIsExpired({ rollbackCreatedAt: aged(ttl) }, { now, appHealthy: true }).expired, true);
  assert.equal(
    rollbackPointIsExpired({ rollbackCreatedAt: new Date(now - ttl * day + 60_000).toISOString() }, { now, appHealthy: true }).expired,
    false,
  );
});

test('recycle bin: a disabled TTL, a missing timestamp or a bad record never releases', () => {
  const now = Date.UTC(2026, 11, 7);
  const old = new Date(now - 30 * 86_400_000).toISOString();
  assert.equal(rollbackPointIsExpired({ rollbackCreatedAt: old }, { now, appHealthy: true, ttlDays: 0 }).reason, 'disabled');
  assert.equal(rollbackPointIsExpired({ rollbackCreatedAt: old }, { now, appHealthy: true, ttlDays: -1 }).reason, 'disabled');
  assert.equal(rollbackPointIsExpired({}, { now, appHealthy: true }).reason, 'no-created-at');
  assert.equal(rollbackPointIsExpired({ rollbackCreatedAt: 'not-a-date' }, { now, appHealthy: true }).reason, 'no-created-at');
  assert.equal(rollbackPointIsExpired(null, { now, appHealthy: true }).reason, 'no-state');
});

test('recycle bin: an expired point releases its installer but keeps the newest profile backup', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-recycle-'));
  const run = '2026-11-20T03-00-00-000Z';
  const day = 24 * 60 * 60_000;
  const now = Date.UTC(2026, 11, 7, 12, 0, 0);
  try {
    const dir = join(root, run);
    await mkdir(join(dir, 'profile-backup'), { recursive: true });
    await writeFile(join(dir, 'rollback-installer.exe'), 'rollback');
    await writeFile(join(dir, 'profile-backup', 'package.json'), '{}');
    await writeFile(join(dir, 'result.json'), JSON.stringify({ state: 'succeeded', run }));
    await writeFile(join(dir, 'plan.json'), '{}');

    const coreState = {
      lastRun: run,
      currentBefore: '0.2.2-rc.1',
      rollbackInstaller: join(dir, 'rollback-installer.exe'),
      rollbackPackage: join(dir, 'profile-backup', 'package.json'),
      profileBackup: join(dir, 'profile-backup'),
      rollbackCreatedAt: new Date(now - 10 * day).toISOString(),
    };

    // Healthy and mature: the way back for the CORE is released.
    const released = await pruneUpdateArtifacts(root, { coreState, appHealthy: true, now, rollbackTtlDays: 3 });
    assert.equal(released.rollbackPoint.released, true);
    assert.equal(existsSync(join(dir, 'rollback-installer.exe')), false);
    // The profile backup is a separate rollback point that every run refreshes.
    // Deleting it here is what used to break "roll back the plugins" as soon as
    // the core point aged out, even though the profile had nothing to do with it.
    assert.equal(existsSync(join(dir, 'profile-backup', 'package.json')), true);
    // History survives, so the run stays visible in the settings page.
    assert.equal(existsSync(join(dir, 'result.json')), true);
    assert.equal(existsSync(join(dir, 'plan.json')), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('recycle bin: plugin cleanup runs after the heartbeat is settled', async () => {
  // Releasing a rollback point needs the `settled` heartbeat as proof that the
  // updated app runs. A cleanup timer that fires before the settle window could
  // never observe it, which would leave the recycle bin dead code.
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../plugin/lib/index.js', import.meta.url), 'utf8');
  // Delays are written as `10_000`, so the numeric literal needs underscores.
  const settle = /settleTimer = setTimeout\([\s\S]*?\},\s*([\d_]+)\)/.exec(source);
  const cleanup = /cleanupTimer = setTimeout\([\s\S]*?\},\s*([\d_A-Za-z]+)\)/.exec(source);
  assert.ok(settle, 'settle timer not found');
  assert.ok(cleanup, 'cleanup timer not found');
  const toMs = (token) => Number(String(token).replace(/_/g, ''));
  const settleMs = toMs(settle[1]);
  const cleanupToken = cleanup[1];
  const cleanupMs = /^[\d_]+$/.test(cleanupToken)
    ? toMs(cleanupToken)
    : toMs((new RegExp(`const ${cleanupToken} = ([\\d_]+);`).exec(source) || [])[1]);
  assert.ok(Number.isFinite(settleMs) && Number.isFinite(cleanupMs), 'delays must resolve to numbers');
  assert.ok(cleanupMs > settleMs, `cleanup (${cleanupMs}ms) must run after settle (${settleMs}ms)`);
});

test('recycle bin: a young or unconfirmed rollback point keeps everything', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-recycle-keep-'));
  const run = '2026-12-07T03-00-00-000Z';
  const day = 24 * 60 * 60_000;
  const now = Date.UTC(2026, 11, 7, 12, 0, 0);
  try {
    const dir = join(root, run);
    await mkdir(join(dir, 'profile-backup'), { recursive: true });
    await writeFile(join(dir, 'rollback-installer.exe'), 'rollback');
    await writeFile(join(dir, 'profile-backup', 'package.json'), '{}');
    await writeFile(join(dir, 'result.json'), JSON.stringify({ state: 'succeeded', run }));

    const base = {
      lastRun: run,
      rollbackInstaller: join(dir, 'rollback-installer.exe'),
      rollbackPackage: join(dir, 'profile-backup', 'package.json'),
      profileBackup: join(dir, 'profile-backup'),
    };

    // One day old: still inside the window even though it is healthy.
    const young = await pruneUpdateArtifacts(root, {
      coreState: { ...base, rollbackCreatedAt: new Date(now - day).toISOString() },
      appHealthy: true,
      now,
    });
    assert.equal(young.rollbackPoint.released, false);
    assert.equal(young.rollbackPoint.reason, 'too-young');
    assert.equal(existsSync(join(dir, 'rollback-installer.exe')), true);

    // Mature but health unconfirmed: keep the way back.
    const unconfirmed = await pruneUpdateArtifacts(root, {
      coreState: { ...base, rollbackCreatedAt: new Date(now - 10 * day).toISOString() },
      appHealthy: false,
      now,
    });
    assert.equal(unconfirmed.rollbackPoint.released, false);
    assert.equal(unconfirmed.rollbackPoint.reason, 'app-not-confirmed-healthy');
    assert.equal(existsSync(join(dir, 'rollback-installer.exe')), true);
    assert.equal(existsSync(join(dir, 'profile-backup', 'package.json')), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('recycle bin: core expiry never takes the current profile rollback with it', async () => {
  // Two runs: the newest holds the profile rollback point, the older one is
  // history. With the core point expired, the newest backup must survive or
  // "roll back the plugins" stops working for a reason unrelated to the core.
  const root = await mkdtemp(join(tmpdir(), 'dsh-recycle-profile-'));
  const older = '2026-11-20T03-00-00-000Z';
  const newest = '2026-11-25T03-00-00-000Z';
  const day = 24 * 60 * 60_000;
  const now = Date.UTC(2026, 11, 7, 12, 0, 0);
  try {
    for (const run of [older, newest]) {
      const dir = join(root, run);
      await mkdir(join(dir, 'profile-backup'), { recursive: true });
      await writeFile(join(dir, 'rollback-installer.exe'), 'rollback');
      await writeFile(join(dir, 'profile-backup', 'package.json'), '{}');
      await writeFile(join(dir, 'result.json'), JSON.stringify({ state: 'succeeded', run }));
    }

    const coreState = {
      lastRun: newest,
      rollbackInstaller: join(root, older, 'rollback-installer.exe'),
      rollbackPackage: join(root, newest, 'profile-backup', 'package.json'),
      profileBackup: join(root, newest, 'profile-backup'),
      rollbackCreatedAt: new Date(now - 10 * day).toISOString(),
    };

    const released = await pruneUpdateArtifacts(root, { coreState, appHealthy: true, now, rollbackTtlDays: 3 });
    assert.equal(released.rollbackPoint.released, true);
    // The newest profile backup is the live profile rollback point.
    assert.equal(existsSync(join(root, newest, 'profile-backup', 'package.json')), true);
    // The older run's backup is history and is reclaimed.
    assert.equal(existsSync(join(root, older, 'profile-backup')), false);
    // Every expired installer goes, newest included.
    assert.equal(existsSync(join(root, newest, 'rollback-installer.exe')), false);
    assert.equal(existsSync(join(root, older, 'rollback-installer.exe')), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('recycle bin: a dry run never claims the point was released', async () => {
  // The caller clears `rollbackInstaller` on the released signal. A dry run
  // deletes nothing, so reporting released there leaves a rollback point whose
  // files are still on disk but whose state says it is gone.
  const root = await mkdtemp(join(tmpdir(), 'dsh-recycle-dry-'));
  const run = '2026-11-20T03-00-00-000Z';
  const day = 24 * 60 * 60_000;
  const now = Date.UTC(2026, 11, 7, 12, 0, 0);
  try {
    const dir = join(root, run);
    await mkdir(join(dir, 'profile-backup'), { recursive: true });
    await writeFile(join(dir, 'rollback-installer.exe'), 'rollback');
    await writeFile(join(dir, 'profile-backup', 'package.json'), '{}');
    await writeFile(join(dir, 'result.json'), JSON.stringify({ state: 'succeeded', run }));

    const out = await pruneUpdateArtifacts(root, {
      coreState: {
        lastRun: run,
        rollbackInstaller: join(dir, 'rollback-installer.exe'),
        profileBackup: join(dir, 'profile-backup'),
        rollbackCreatedAt: new Date(now - 10 * day).toISOString(),
      },
      appHealthy: true, now, rollbackTtlDays: 3, dryRun: true,
    });
    assert.equal(out.rollbackPoint.released, false, 'a dry run deletes nothing, so nothing was released');
    assert.equal(out.rollbackPoint.expired, true, 'the expiry itself is still reported');
    assert.equal(existsSync(join(dir, 'rollback-installer.exe')), true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('recycle bin: the referenced profile backup survives when the newest run has none', async () => {
  // The newest run is often a hot update or a rollback, neither of which writes a
  // profile-backup. Falling back to "newest run" therefore protected an empty
  // directory and deleted the backup that core-state.json actually references —
  // the only restore point for "roll back the plugins".
  const root = await mkdtemp(join(tmpdir(), 'dsh-recycle-ref-'));
  const withBackup = '2026-11-20T03-00-00-000Z';
  const hotRun = '2026-12-07T09-00-00-000Z';
  const day = 24 * 60 * 60_000;
  const now = Date.UTC(2026, 11, 7, 12, 0, 0);
  try {
    const a = join(root, withBackup);
    await mkdir(join(a, 'profile-backup'), { recursive: true });
    await writeFile(join(a, 'profile-backup', 'package.json'), '{}');
    await writeFile(join(a, 'result.json'), JSON.stringify({ state: 'succeeded' }));
    const b = join(root, hotRun);
    await mkdir(b, { recursive: true });
    await writeFile(join(b, 'result.json'), JSON.stringify({ state: 'succeeded' }));
    await writeFile(join(b, 'plan.json'), '{}');

    await pruneUpdateArtifacts(root, {
      coreState: {
        lastRun: withBackup,
        rollbackInstaller: join(a, 'rollback-installer.exe'),
        profileBackup: join(a, 'profile-backup'),
        rollbackCreatedAt: new Date(now - 10 * day).toISOString(),
      },
      appHealthy: true, now, rollbackTtlDays: 3,
    });
    assert.equal(
      existsSync(join(a, 'profile-backup', 'package.json')), true,
      'the profile backup named by the state is the plugin rollback point and must survive',
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('recycle bin: paths outside the updates root are never touched', async () => {
  // `path.relative` returns an absolute path across drives or for a UNC path, so
  // a `..`-prefix check alone let such entries through and deleted outside the
  // root. The state file is user-editable, so this is reachable.
  const root = await mkdtemp(join(tmpdir(), 'dsh-recycle-outside-'));
  const outside = await mkdtemp(join(tmpdir(), 'dsh-outside-'));
  const run = '2026-11-20T03-00-00-000Z';
  const day = 24 * 60 * 60_000;
  const now = Date.UTC(2026, 11, 7, 12, 0, 0);
  try {
    const victim = join(outside, 'rollback-installer.exe');
    await writeFile(victim, 'do not delete me');
    const dir = join(root, run);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'result.json'), JSON.stringify({ state: 'succeeded', run }));

    await pruneUpdateArtifacts(root, {
      coreState: {
        lastRun: run,
        rollbackInstaller: victim,
        rollbackCreatedAt: new Date(now - 30 * day).toISOString(),
      },
      appHealthy: true, now, rollbackTtlDays: 3,
    });
    assert.equal(existsSync(victim), true, 'a path outside the root must never be unlinked');
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
