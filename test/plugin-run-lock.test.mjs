import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  acquireRunLock,
  isProcessAlive,
  readRunLock,
  refreshRunLock,
  releaseRunLock,
  touchRunLock,
} from '../plugin/lib/run-lock.mjs';

test('run lock: cross-process acquisition is atomic and ownership-scoped', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-run-lock-'));
  const lock = join(home, 'update.lock');
  try {
    const first = await acquireRunLock(lock, 'run-a');
    assert.equal(first.ok, true);
    const second = await acquireRunLock(lock, 'run-b');
    assert.equal(second.ok, false);
    assert.equal(second.owner.run, 'run-a');
    assert.equal(await releaseRunLock(lock, 'run-b'), false);
    assert.equal((await readRunLock(lock)).active, true);
    assert.equal(await releaseRunLock(lock, 'run-a'), true);
    assert.equal((await readRunLock(lock)).active, false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('run lock: a terminal result releases a stale lock left by a crashed parent', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-run-lock-terminal-'));
  const lock = join(home, 'update.lock');
  const run = '2026-11-11T10-00-00-000Z';
  try {
    await mkdir(join(home, run), { recursive: true });
    await writeFile(join(home, run, 'result.json'), JSON.stringify({ state: 'succeeded' }));
    await writeFile(lock, JSON.stringify({ run, pid: 1 }));
    const next = await acquireRunLock(lock, '2026-11-11T11-00-00-000Z');
    assert.equal(next.ok, true);
    const owner = JSON.parse(await readFile(lock, 'utf8'));
    assert.equal(owner.run, '2026-11-11T11-00-00-000Z');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('run lock: locks older than the TTL are reclaimed', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-run-lock-stale-'));
  const lock = join(home, 'update.lock');
  try {
    await writeFile(lock, JSON.stringify({ run: 'old-run', pid: 1 }));
    const old = new Date(Date.now() - 3 * 60 * 60_000);
    await utimes(lock, old, old);
    const next = await acquireRunLock(lock, '2026-11-11T11-00-00-000Z');
    assert.equal(next.ok, true);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('run lock: dead owner is detected and the lock is reclaimed immediately', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-run-lock-dead-'));
  const lock = join(home, 'update.lock');
  try {
    assert.equal(isProcessAlive(process.pid), true);
    assert.equal(isProcessAlive(999999), false);
    await writeFile(lock, JSON.stringify({ run: 'dead-run', pid: 999999, role: 'supervisor' }));
    const observed = await readRunLock(lock);
    assert.equal(observed.active, false);
    assert.equal(observed.orphaned, true);
    const next = await acquireRunLock(lock, '2026-11-11T12-00-00-000Z');
    assert.equal(next.ok, true);
    assert.equal(next.recovered, true);
    assert.equal(next.recoveredOwner.role, 'supervisor');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('run lock: ownership can transfer to the supervisor and heartbeat refreshes mtime', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-run-lock-refresh-'));
  const lock = join(home, 'update.lock');
  const run = '2026-11-11T13-00-00-000Z';
  try {
    assert.equal((await acquireRunLock(lock, run)).ok, true);
    assert.equal(await refreshRunLock(lock, run, { pid: process.pid, role: 'supervisor' }), true);
    const owner = JSON.parse(await readFile(lock, 'utf8'));
    assert.equal(owner.role, 'supervisor');
    const old = new Date(Date.now() - 30_000);
    await utimes(lock, old, old);
    assert.equal(await touchRunLock(lock, run), true);
    assert.equal((await readRunLock(lock)).active, true);
    assert.equal(await refreshRunLock(lock, 'different-run'), false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('run lock: an unreadable owner is orphaned, not active', async () => {
  // A crash between create and write leaves an empty lock file. Reading that as
  // "active" blocked every update for the whole TTL while `orphaned` stayed
  // false, so nothing could reclaim it either.
  const home = await mkdtemp(join(tmpdir(), 'dsh-run-lock-empty-'));
  const lock = join(home, 'update.lock');
  try {
    await writeFile(lock, '');
    const observed = await readRunLock(lock);
    assert.equal(observed.owner, null);
    assert.equal(observed.active, false, 'a lock with no owner cannot prove a live run');
    assert.equal(observed.orphaned, true, 'it must be reclaimable without waiting for the TTL');

    const next = await acquireRunLock(lock, '2026-12-09T01-00-00-000Z');
    assert.equal(next.ok, true);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('run lock: a corrupt owner is treated the same as a missing one', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-run-lock-corrupt-'));
  const lock = join(home, 'update.lock');
  try {
    await writeFile(lock, '{not json');
    const observed = await readRunLock(lock);
    assert.equal(observed.active, false);
    assert.equal(observed.orphaned, true);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('run lock: releasing never deletes a lock it cannot attribute', async () => {
  // Deleting an unattributable lock would let a second update start while the
  // first one still holds it; the TTL is the only safe reclaimer.
  const home = await mkdtemp(join(tmpdir(), 'dsh-run-lock-release-'));
  const lock = join(home, 'update.lock');
  try {
    await writeFile(lock, '');
    assert.equal(await releaseRunLock(lock, 'some-run'), false);
    assert.equal((await readRunLock(lock)).owner, null);
    // A caller that names no run must not clear it either: an unconditional
    // unlink would delete whichever lock is present, including another run's.
    assert.equal(await releaseRunLock(lock), false);
    assert.equal(existsSync(lock), true, 'the lock must still be on disk');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('run lock: a concurrent reclaim never lets two acquirers both win', async () => {
  // Both may judge the same stale lock reclaimable. The removal is a rename, which
  // is atomic, so only one can claim it; the other must retry instead of deleting
  // the lock its peer just created.
  const home = await mkdtemp(join(tmpdir(), 'dsh-run-lock-race-'));
  const lock = join(home, 'update.lock');
  try {
    await writeFile(lock, JSON.stringify({ run: 'dead-run', pid: 999999 }));
    const old = new Date(Date.now() - 3 * 60 * 60_000);
    await utimes(lock, old, old);

    const results = await Promise.all(
      ['A', 'B', 'C', 'D'].map((tag) => acquireRunLock(lock, `${tag}-run`)),
    );
    const winners = results.filter((result) => result.ok);
    assert.equal(winners.length, 1, 'exactly one acquirer may hold the lock');
    // Read the winner's record without depending on write timing: the test must
    // assert mutual exclusion, not how fast the file was flushed.
    let owner = null;
    for (let attempt = 0; attempt < 50 && owner === null; attempt += 1) {
      try { owner = JSON.parse(await readFile(lock, 'utf8')); } catch { owner = null; }
      if (owner === null) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.ok(owner, 'the lock must hold a readable owner record');
    assert.match(owner.run, /^[ABCD]-run$/);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('run lock: a live owner past the TTL is not stolen', async () => {
  // A slow install can outlive the TTL. Stealing the lock mid-install would run
  // two updates against the same profile.
  const home = await mkdtemp(join(tmpdir(), 'dsh-run-lock-live-'));
  const lock = join(home, 'update.lock');
  try {
    await writeFile(lock, JSON.stringify({ run: 'live-run', pid: process.pid }));
    const old = new Date(Date.now() - 3 * 60 * 60_000);
    await utimes(lock, old, old);
    const next = await acquireRunLock(lock, 'second-run');
    assert.equal(next.ok, false, 'a provably live owner keeps its lock whatever its age');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('run lock: a string pid is still recognised as alive', async () => {
  // A hand-edited or older-writer lock records the pid as a string. Treating that
  // as unattributable marked a live owner orphaned and let the lock be stolen.
  const home = await mkdtemp(join(tmpdir(), 'dsh-run-lock-strpid-'));
  const lock = join(home, 'update.lock');
  try {
    await writeFile(lock, JSON.stringify({ run: 'string-pid-run', pid: String(process.pid) }));
    const observed = await readRunLock(lock);
    assert.equal(observed.ownerAlive, true);
    assert.equal(observed.active, true);
    assert.equal(observed.orphaned, false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
