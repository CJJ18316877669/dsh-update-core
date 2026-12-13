import { randomBytes } from 'node:crypto';
import { link, mkdir, readFile, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

export const RUN_LOCK_TTL_MS = 3 * 60_000;

async function readOwner(lockPath) {
  try {
    return JSON.parse(await readFile(lockPath, 'utf8'));
  } catch {
    return null;
  }
}

export function isProcessAlive(pid) {
  // A pid recorded as a string (hand-edited lock, an older writer) is still a pid.
  // Rejecting it made a live owner look unattributable, which marked its lock
  // orphaned and let a second update steal it.
  const n = typeof pid === 'string' && pid.trim() !== '' ? Number(pid) : pid;
  if (!Number.isInteger(n) || n <= 0) return null;
  try {
    process.kill(n, 0);
    return true;
  } catch (error) {
    if (error?.code === 'ESRCH') return false;
    // EPERM means the process exists but belongs to a more privileged user.
    return true;
  }
}

/**
 * Remove a lock only if we are the one who claimed it.
 *
 * `unlink` is unconditional, so two acquirers that both judged the same lock
 * reclaimable could each delete the other's freshly created lock and both report
 * success. Renaming is atomic: exactly one contender wins the tombstone, and the
 * loser gets ENOENT and retries instead of deleting a live lock.
 *
 * @param {string} lockPath
 * @returns {Promise<boolean>} Whether this caller removed the lock.
 */
async function claimRemoval(lockPath) {
  const tomb = `${lockPath}.reclaim.${process.pid}.${randomBytes(6).toString('hex')}`;
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(lockPath, tomb);
      await unlink(tomb).catch(() => {});
      return true;
    } catch (error) {
      if (error?.code === 'ENOENT') return false;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code) || attempt >= 5) return false;
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
}

async function hasTerminalResult(lockPath, run) {
  // The run name is interpolated into a path; a lock file holding `..` would
  // otherwise read a result.json outside the updates directory.
  if (typeof run !== 'string' || !/^\d{4}-\d{2}-\d{2}T[\w-]+$/.test(run)) return false;
  try {
    const state = JSON.parse(await readFile(join(dirname(lockPath), run, 'result.json'), 'utf8'));
    return ['succeeded', 'failed', 'rolled-back'].includes(state.state);
  } catch {
    return false;
  }
}

async function replaceFile(temp, target) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(temp, target);
      return;
    } catch (error) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code) || attempt >= 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
}

export async function readRunLock(lockPath, ttlMs = RUN_LOCK_TTL_MS) {
  try {
    const info = await stat(lockPath);
    const owner = await readOwner(lockPath);
    const ageMs = Date.now() - info.mtimeMs;
    const fresh = ageMs <= ttlMs;
    const ownerAlive = isProcessAlive(owner?.pid);
    // A lock without a readable owner proves nothing about a live run: it is the
    // residue of a crash between create and write. Treating it as active blocked
    // every update until the TTL expired, and `orphaned` stayed false so nothing
    // could reclaim it. An unreadable owner is therefore orphaned, not active.
    const identifiable = owner !== null && ownerAlive !== null;
    return {
      active: fresh && identifiable && ownerAlive !== false,
      stale: ageMs > ttlMs,
      orphaned: !identifiable || (fresh && ownerAlive === false),
      owner,
      ownerAlive,
      ageMs,
    };
  } catch {
    return {
      active: false,
      stale: false,
      orphaned: false,
      owner: null,
      ownerAlive: null,
      ageMs: null,
    };
  }
}

export async function acquireRunLock(lockPath, run, ttlMs = RUN_LOCK_TTL_MS) {
  await mkdir(dirname(lockPath), { recursive: true });
  let recovered = false;
  let recoveredOwner = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let tempLock = null;
    try {
      // Create the lock with content already in place. `open(lockPath, 'wx')`
      // leaves an empty file between create and write, and a peer that reads it in
      // that window cannot attribute an owner, judges the lock orphaned, and takes
      // it — two runs then believe they hold it. `link` is atomic and fails with
      // EEXIST once the target exists, so a reader never sees a half-written lock.
      tempLock = `${lockPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      await writeFile(tempLock, `${JSON.stringify({
        run,
        pid: process.pid,
        role: 'plugin',
        createdAt: new Date().toISOString(),
      }, null, 2)}\n`, 'utf8');
      await link(tempLock, lockPath);
      await unlink(tempLock).catch(() => {});
      tempLock = null;
      return { ok: true, path: lockPath, recovered, recoveredOwner };
    } catch (error) {
      if (tempLock) await unlink(tempLock).catch(() => {});
      // EPERM/EBUSY show up on Windows while a lock file is being deleted or is
      // momentarily held by a scanner. They are contention, not a fatal error:
      // treating them as fatal crashed the updater instead of retrying.
      if (!error || !['EEXIST', 'EPERM', 'EBUSY', 'EACCES'].includes(error.code)) throw error;
      const current = await readRunLock(lockPath, ttlMs);
      const ownerRun = current.owner?.run;
      // A lock whose owner is provably alive is not reclaimable just because it
      // is older than the TTL: a slow install can outlive it, and stealing the
      // lock mid-install is worse than waiting. TTL only applies when liveness is
      // unknown or false.
      const recoverable = current.orphaned
        || (current.stale && current.ownerAlive !== true)
        || (ownerRun && await hasTerminalResult(lockPath, ownerRun));
      if (recoverable && await claimRemoval(lockPath)) {
        recovered = true;
        recoveredOwner = current.owner || null;
        continue;
      }
      return { ok: false, owner: current.owner, stale: current.stale, orphaned: current.orphaned };
    }
  }
  return { ok: false, owner: await readOwner(lockPath), stale: false, orphaned: false };
}

/**
 * Transfers lock ownership to the supervisor/helper that is actually running.
 * The write is atomic so readers never observe a truncated owner document.
 */
export async function refreshRunLock(lockPath, run, owner = {}) {
  const current = await readOwner(lockPath);
  if (!current || current.run !== run) return false;
  const temp = `${lockPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify({
      ...current,
      ...owner,
      run,
      // Normalise so a string pid echoed from the previous owner does not make the
      // refreshed lock look unattributable — which would let it be stolen.
      pid: Number.isInteger(Number(owner.pid)) && Number(owner.pid) > 0
        ? Number(owner.pid)
        : process.pid,
      role: owner.role || current.role || 'owner',
      updatedAt: new Date().toISOString(),
    }, null, 2)}\n`, 'utf8');
    await replaceFile(temp, lockPath);
    return true;
  } catch {
    await unlink(temp).catch(() => {});
    return false;
  }
}

export async function touchRunLock(lockPath, run) {
  const current = await readOwner(lockPath);
  if (!current || current.run !== run) return false;
  try {
    const now = new Date();
    await utimes(lockPath, now, now);
    return true;
  } catch {
    return false;
  }
}

export async function releaseRunLock(lockPath, run) {
  // Releasing requires naming the run. Without one the call cannot attribute the
  // lock, and an unconditional unlink would delete whatever lock happens to be
  // there — including another live run's.
  if (!run) return false;
  const owner = await readOwner(lockPath);
  if (!owner || owner.run !== run) return false;
  return claimRemoval(lockPath);
}
