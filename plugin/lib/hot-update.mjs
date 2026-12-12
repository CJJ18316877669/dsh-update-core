import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Whether this process can replace an installed plugin without restarting the
 * Desktop.
 *
 * The profile shares one package tree, so a plugin can only be swapped by the
 * Plugin Manager service, which serialises pnpm against its own file lock. It
 * reports `application: 'applied'` only when HMR is present, because without
 * HMR the running session keeps the old module and needs a restart.
 *
 * @param {any} ctx Plugin context, or null when no service is reachable.
 * @returns {{ok: boolean, manager?: any, reason?: string}}
 */
export function hotUpdateCapability(ctx) {
  if (!ctx || typeof ctx.get !== 'function') return { ok: false, reason: 'no-context' };
  const manager = ctx.get('pluginManager');
  if (!manager || typeof manager.updateBundle !== 'function') {
    return { ok: false, reason: 'plugin-manager-unavailable' };
  }
  if (ctx.get('hmr') === undefined) return { ok: false, reason: 'hmr-unavailable' };
  return { ok: true, manager };
}

/**
 * Whether one plan item can be replaced in place.
 *
 * `updateBundle` only accepts a registry package saved under its own name; a
 * Git copy needs a spec pinned to a full commit and a `file:`/`link:` copy has
 * no registry version at all. Everything else has to go through the restarting
 * helper, which reinstalls from `package.json` exactly as before.
 *
 * @param {{action?: string, source?: string, to?: string, version?: string}} item
 */
export function canReplaceInPlace(item) {
  if (!item || item.action !== 'update') return false;
  return item.source === 'registry' && typeof (item.version || item.to) === 'string';
}

/**
 * Watch one update's streamed output and steps.
 *
 * `updateBundle` runs pnpm under the manager's own lock and can take minutes,
 * so the page needs progress rather than an open request. Cancellation ends
 * only the listener: the manager finishes its own transaction either way.
 *
 * @param {any} ctx Plugin context providing `on`.
 * @param {string} requestId Id the caller passed to `updateBundle`.
 * @param {(text: string) => void} onLog
 * @param {(step: string) => void} onStep
 * @returns {() => void} Detaches both listeners.
 */
export function watchUpdateProgress(ctx, requestId, onLog, onStep) {
  if (!ctx || typeof ctx.on !== 'function') return () => {};
  const offLog = ctx.on('plugin-manager/install-log', (event) => {
    if (!event || event.requestId !== requestId) return;
    const text = typeof event.chunk === 'string' ? event.chunk : event.data ?? event.text;
    if (typeof text === 'string' && text !== '') onLog(text.slice(-2000));
  });
  const offState = ctx.on('plugin-manager/update-state', (event) => {
    if (!event || event.requestId !== requestId) return;
    if (typeof event.step === 'string') onStep(event.step);
  });
  return () => {
    try { offLog?.(); } catch { /* listener may already be gone */ }
    try { offState?.(); } catch { /* listener may already be gone */ }
  };
}

/**
 * Replace the given plan items with the Plugin Manager, one at a time.
 *
 * Each call either reports `applied` (the running session already runs the new
 * version) or fails, and on failure the manager restores the previous install
 * itself. A partial run is therefore reported as a failure with the names that
 * did change, never as a success.
 *
 * @param {any} manager The `pluginManager` service.
 * @param {Array<{name: string, from?: string, to?: string, version?: string}>} items
 * @param {{requestId?: string, onStep?: (update: object) => void}} [options]
 * @returns {Promise<{ok: boolean, updated: Array<object>, failed?: object, detail?: string}>}
 */
export async function replaceInPlace(manager, items, options = {}) {
  const updated = [];
  for (const item of items) {
    const target = item.version || item.to;
    options.onStep?.({ name: item.name, from: item.from, to: target });
    let outcome;
    try {
      outcome = await manager.updateBundle(item.name, target, options.requestId === undefined
        ? {}
        : { requestId: options.requestId });
    } catch (error) {
      return {
        ok: false,
        updated,
        failed: { name: item.name, from: item.from, to: target },
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    // Without HMR the manager reports `restart-required`, which is a different
    // outcome from a failure: the package is installed but not running yet.
    const application = outcome?.result?.application;
    if (application !== 'applied') {
      const stage = outcome?.result?.stage || outcome?.step || 'install';
      const error = outcome?.result?.error;
      return {
        ok: false,
        updated,
        failed: { name: item.name, from: item.from, to: target },
        restartRequired: application === 'restart-required',
        detail: `更新 ${item.name} 在 ${stage} 阶段未生效（application=${application || 'unknown'}${
          error?.code ? `, ${error.code}` : ''
        }${error?.diagnostic ? `: ${String(error.diagnostic).slice(0, 400)}` : ''}）`,
      };
    }
    updated.push({ name: item.name, from: item.from, to: target });
  }
  return { ok: true, updated };
}

/**
 * Confirm the replacement landed on disk.
 *
 * The Plugin Manager owns the install, so this only re-reads what it should
 * have written. A version mismatch means the profile no longer matches the
 * plan even though the manager reported success.
 *
 * @param {string} profileDir Profile root holding `node_modules`.
 * @param {Array<{name: string, to?: string, version?: string}>} items
 * @returns {Promise<string[]>} failure lines, empty when every manifest matches
 */
export async function verifyReplacement(profileDir, items) {
  const failures = [];
  for (const item of items) {
    const expected = item.version || item.to;
    const manifestPath = join(profileDir, 'node_modules', ...item.name.split('/'), 'package.json');
    try {
      const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
      if (manifest.version !== expected) {
        failures.push(`${item.name}: expected ${expected}, got ${manifest.version}`);
      }
    } catch (error) {
      failures.push(`${item.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return failures;
}

/**
 * Run a plugin-only update that the plan already resolved.
 *
 * @typedef {object} PluginUpdateOutcome
 * @property {boolean} ok Whether every requested item now runs the target version.
 * @property {Array<object>} updated Items that reached their target version.
 * @property {string} mode `hot` when the running session already runs them,
 *   `restart-required` when they are installed but need a restart, `failed`
 *   when the replacement did not apply.
 * @property {string} [detail] Human-readable reason when `ok` is false.
 * @property {object} [failed] The item the run stopped at.
 */

/**
 * Select the plan items a plugin-only request asked for.
 *
 * An explicit list is intersected with the update actions the current plan
 * resolved, so the endpoint can never install a version the plan did not
 * approve; an empty list means every pending update.
 *
 * @param {{items?: Array<{name: string, action: string}>}} plan
 * @param {unknown} requested Package names from the request.
 * @returns {{selected: Array<object>, unknown: string[]}} Selected items and any
 *   names that are not a pending update in this plan.
 */
export function selectPluginUpdates(plan, requested) {
  // The target of an update is `to` for a resolved item; some callers only carry
  // `version`. Reading one field here and the other at install time let a run
  // install a version the plan never approved.
  const targetOf = (item) => item?.to ?? item?.version;
  const updates = (plan?.items || []).filter((item) => item.action === 'update' && targetOf(item));
  if (requested === undefined) {
    return { selected: updates, unknown: [] };
  }
  // A non-array is a malformed request, not "select everything": silently
  // widening it would turn a typo into updating every pending plugin.
  if (!Array.isArray(requested)) {
    return { selected: [], unknown: [], invalidRequest: true };
  }
  if (requested.length === 0) {
    // An empty list means "every pending update" — that is this endpoint's
    // documented contract, and the page relies on it for "update all plugins".
    return { selected: updates, unknown: [] };
  }
  const wanted = new Set(requested.filter((name) => typeof name === 'string' && name !== ''));
  const matched = updates.filter((item) => wanted.has(item.name));
  const known = new Set(matched.map((item) => item.name));
  return {
    selected: matched,
    unknown: [...wanted].filter((name) => !known.has(name)),
  };
}
