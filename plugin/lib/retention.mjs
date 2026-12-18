import { existsSync } from 'node:fs';
import { readdir, rm, stat, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readJson } from './store.mjs';
import { readRunLock } from './run-lock.mjs';

const RUN_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;
const TERMINAL = new Set(['succeeded', 'failed', 'rolled-back']);
const LARGE_ARTIFACTS = ['installer.exe', 'rollback-installer.exe'];

/**
 * How long a core rollback point stays usable before it is treated as garbage.
 *
 * The point exists for the first days after an upgrade, when a regression is
 * most likely to show up. Keeping a ~280 MB installer forever to cover a
 * scenario that has not happened in weeks costs more than it protects, so a
 * matured point is released once the application has proven stable.
 */
export const DEFAULT_ROLLBACK_TTL_DAYS = 3;

/**
 * A rollback point may only be released when the application it produced has
 * actually been running. Without positive evidence of stability, "the update
 * finished" is not enough to delete the way back.
 */
export function rollbackPointIsExpired(coreState, options = {}) {
  const ttlDays = Number.isFinite(options.ttlDays) ? Number(options.ttlDays) : DEFAULT_ROLLBACK_TTL_DAYS;
  if (!(ttlDays > 0)) return { expired: false, reason: 'disabled' };
  if (!coreState || typeof coreState !== 'object') return { expired: false, reason: 'no-state' };

  const createdAt = Date.parse(coreState.rollbackCreatedAt || '');
  if (!Number.isFinite(createdAt)) return { expired: false, reason: 'no-created-at' };
  const now = Number.isFinite(options.now) ? Number(options.now) : Date.now();
  const ageMs = now - createdAt;
  const ttlMs = ttlDays * 24 * 60 * 60_000;
  if (ageMs < ttlMs) {
    return {
      expired: false,
      reason: 'too-young',
      ageDays: ageMs / 86_400_000,
      remainingDays: (ttlMs - ageMs) / 86_400_000,
    };
  }
  // A point can only expire if the app is confirmed healthy at that moment.
  if (options.appHealthy !== true) {
    return { expired: false, reason: 'app-not-confirmed-healthy', ageDays: ageMs / 86_400_000 };
  }
  return { expired: true, reason: 'expired', ageDays: ageMs / 86_400_000 };
}

function confined(root, candidate) {
  const base = resolve(root);
  const target = resolve(candidate);
  const rel = relative(base, target);
  // `relative` returns an ABSOLUTE path when the two live on different drives or
  // one is a UNC share, so a path outside the root does not start with `..` there.
  // Checking `isAbsolute` is what stops a `D:\payload` entry in the state file
  // from being deleted as if it were inside the updates directory.
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return null;
  return target;
}

async function removeFile(root, target, removed, planned, dryRun) {
  const safe = confined(root, target);
  if (!safe) return;
  const name = relative(root, safe);
  if (dryRun) {
    planned.push(name);
    return;
  }
  try {
    await unlink(safe);
    removed.push(name);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}

async function removeDir(root, target, removed, planned, dryRun) {
  const safe = confined(root, target);
  if (!safe) return;
  const name = `${relative(root, safe)}/`;
  if (dryRun) {
    planned.push(name);
    return;
  }
  try {
    await rm(safe, { recursive: true, force: true });
    removed.push(name);
  } catch { /* best effort; do not block plugin startup */ }
}

/**
 * Keeps result/plan/log history but releases multi-hundred-MB installers and
 * profile backups that are no longer referenced by the current rollback point.
 *
 * A rollback point that has matured past its TTL and whose application is
 * confirmed healthy is also releasable: its installer and profile backup are
 * deleted, and the point stops counting as available. The plan/result/log files
 * stay, so the history list keeps working.
 *
 * @param {string} updatesDir The `~/.dsh/updates/dsh-update-plugin` root.
 * @param {object} [options]
 * @param {object|null} [options.coreState] Current rollback record.
 * @param {boolean} [options.appHealthy] Whether the running app is known good.
 * @param {number} [options.rollbackTtlDays] Days before a point may expire.
 * @param {boolean} [options.dryRun] Report only.
 */
export async function pruneUpdateArtifacts(updatesDir, options = {}) {
  const root = resolve(updatesDir);
  const keepRuns = options.keepRuns ?? 30;
  const dryRun = options.dryRun === true;
  const coreExpired = rollbackPointIsExpired(options.coreState, {
    ttlDays: options.rollbackTtlDays,
    now: options.now,
    appHealthy: options.appHealthy,
  });
  // An expired point is no longer treated as a rollback point, so nothing the
  // CORE references is preserved. The profile backup is a separate rollback
  // point that every run refreshes, so it keeps its own source below.
  const coreState = coreExpired.expired ? null : options.coreState || null;
  const removed = [];
  const planned = [];
  const lock = await readRunLock(join(root, 'update.lock'));
  if (lock.active) return { skipped: 'active-lock', dryRun, removed, planned };

  const active = await readJson(join(root, 'active-run.json'), null);
  if (active?.run && RUN_RE.test(active.run)) {
    try {
      const state = await readJson(join(root, active.run, 'result.json'), null);
      if (!state || !TERMINAL.has(state.state)) return { skipped: 'active-run', dryRun, removed, planned };
    } catch {
      return { skipped: 'active-run', dryRun, removed, planned };
    }
  }

  const preserveRun = typeof coreState?.lastRun === 'string' && RUN_RE.test(coreState.lastRun)
    ? coreState.lastRun
    : null;
  const preserveFiles = new Set(
    [
      coreState?.rollbackInstaller,
      coreState?.rollbackPackage,
      coreState?.profileBackup ? join(coreState.profileBackup, 'package.json') : '',
    ]
      .filter(Boolean)
      .map((value) => confined(root, value))
      .filter(Boolean),
  );

  // The profile backup is a separate rollback point from the core installer: it is
  // what "roll back the plugins" restores, so the core TTL must not decide its
  // fate. Read it from the ORIGINAL state (`options.coreState`), not the possibly
  // nulled one, and only fall back to a run directory when the state names
  // nothing usable — a newest run is often a hot update or a rollback, neither of
  // which writes a profile-backup, so guessing by "newest" picked an empty dir and
  // deleted the real backup.
  const declaredBackup = options.coreState?.profileBackup
    ? confined(root, resolve(options.coreState.profileBackup))
    : null;
  const preservedBackupDir = declaredBackup
    && existsSync(join(declaredBackup, 'package.json'))
    ? declaredBackup
    : (preserveRun ? resolve(root, preserveRun, 'profile-backup') : null);

  const entries = await readdir(root, { withFileTypes: true });
  const runs = entries
    .filter((entry) => entry.isDirectory() && RUN_RE.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse();

  for (let index = 0; index < runs.length; index += 1) {
    const run = runs[index];
    const runDir = join(root, run);
    if (index >= keepRuns) {
      await removeDir(root, runDir, removed, planned, dryRun);
      continue;
    }
    // The newest run is not exempt from artifact cleanup: a failed run leaves
    // its downloaded `installer.exe` behind, and the current rollback point is
    // already protected through `preserveFiles` and `preservedBackupDir`.
    for (const name of LARGE_ARTIFACTS) {
      const target = join(runDir, name);
      if (!preserveFiles.has(resolve(target))) {
        await removeFile(root, target, removed, planned, dryRun);
      }
    }
    const backupDir = join(runDir, 'profile-backup');
    if (resolve(backupDir) !== preservedBackupDir) {
      await removeDir(root, backupDir, removed, planned, dryRun);
    }
  }

  const legacyRollback = join(root, 'rollback', 'installer.exe');
  const legacyDir = dirname(legacyRollback);
  const legacyDirReferenced = [...preserveFiles].some((file) => {
    const rel = relative(resolve(legacyDir), file);
    return rel !== '' && !rel.startsWith('..');
  });
  if (!preserveFiles.has(resolve(legacyRollback))) {
    await removeFile(root, legacyRollback, removed, planned, dryRun);
    if (!legacyDirReferenced) await removeDir(root, legacyDir, removed, planned, dryRun);
  }

  for (const entry of entries.filter((value) => value.isFile() && value.name.endsWith('.tmp'))) {
    await removeFile(root, join(root, entry.name), removed, planned, dryRun);
  }

  return {
    skipped: null,
    dryRun,
    removed,
    planned,
    rollbackPoint: {
      // A dry run deletes nothing, so it must not claim the point was released:
      // the caller clears `rollbackInstaller` on that signal, which would destroy
      // a rollback point whose files are still on disk.
      released: coreExpired.expired === true && dryRun !== true,
      expired: coreExpired.expired === true,
      reason: coreExpired.reason,
      ageDays: coreExpired.ageDays ?? null,
      ttlDays: Number.isFinite(options.rollbackTtlDays)
        ? Number(options.rollbackTtlDays)
        : DEFAULT_ROLLBACK_TTL_DAYS,
    },
  };
}
