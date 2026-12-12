import { canReplaceInPlace, replaceInPlace, verifyReplacement } from './hot-update.mjs';

/**
 * Execute a plugin-only update.
 *
 * Two transports, chosen per run:
 *
 * - `hot`: the Plugin Manager replaces the package while the Desktop keeps
 *   running, and HMR swaps the module. Nothing is closed, so the user's editing
 *   state survives.
 * - `restart`: the same items are handed to the restarting helper, which closes
 *   the Desktop, reinstalls from `package.json` and verifies startup. This is
 *   the only option for Git or `file:` sources, or when HMR is absent.
 *
 * Items that cannot be replaced in place are never silently dropped: they are
 * reported back so the caller can tell the user to use the full update.
 *
 * @param {object} options
 * @param {Array<object>} options.items Plan items with `action: 'update'`.
 * @param {any} [options.manager] The `pluginManager` service, when reachable.
 * @param {string} options.profileDir Profile root holding `node_modules`.
 * @param {string} [options.requestId] Id for the streamed progress events.
 * @param {() => void} [options.onStep] Called before each replacement starts.
 * @param {(items: Array<object>) => Promise<{started: boolean, detail?: string}>} [options.restart]
 *   Fallback that performs the restarting update for the given items.
 * @returns {Promise<object>} The outcome recorded in `result.json` and shown in the page.
 */
export async function runPluginUpdate(options) {
  const items = Array.isArray(options.items) ? options.items : [];
  if (items.length === 0) {
    return {
      ok: false,
      mode: 'failed',
      updated: [],
      detail: '没有待更新的插件',
    };
  }

  // Only `update` items belong here: a `keep`/`skip`/`blocked` row is not a
  // package to install, and "cannot replace in place" means "needs the restarting
  // helper", not "is any item that failed the in-place test".
  const updates = items.filter((item) => item.action === undefined || item.action === 'update');
  const manager = options.manager ?? null;
  const canUseManager = manager !== null && typeof manager.updateBundle === 'function';

  const inPlace = canUseManager ? updates.filter(canReplaceInPlace) : [];
  const needsRestart = updates.filter((item) => !canReplaceInPlace(item));

  if (inPlace.length > 0) {
    const replaced = await replaceInPlace(manager, inPlace, {
      requestId: options.requestId,
      onStep: options.onStep,
    });
    if (!replaced.ok) {
      return {
        ok: false,
        mode: replaced.restartRequired ? 'restart-required' : 'failed',
        // Whatever was already swapped stays reported: the disk changed, and a
        // caller told "nothing happened" would retry against a moved target.
        updated: replaced.updated,
        failed: replaced.failed,
        restartRequired: (replaced.restartRequired || needsRestart).map((item) => item.name),
        detail: replaced.detail,
      };
    }
    const failures = await verifyReplacement(options.profileDir, inPlace);
    if (failures.length > 0) {
      return {
        ok: false,
        mode: 'failed',
        // Same reason as above: these packages WERE replaced, so the list must
        // survive a verification failure.
        updated: replaced.updated,
        detail: `更新后版本校验失败：${failures.join('；')}`,
      };
    }
    if (needsRestart.length > 0) {
      const names = needsRestart.map((item) => item.name);
      // A hot run never starts the restarting helper on its own: the caller owns
      // that decision and reports the deferred packages itself. What this run must
      // not do is claim success for packages it did not install, so the outcome is
      // reported as a partial success and the names travel back with it.
      return {
        ok: false,
        mode: 'partial',
        updated: replaced.updated,
        restartRequired: names,
        detail: `已热更新 ${replaced.updated.length} 个插件；${names.join('、')} 需要重启才能生效，请用「一键更新并重启」`,
      };
    }
    return {
      ok: true,
      mode: 'hot',
      updated: replaced.updated,
      detail: `已更新 ${replaced.updated.length} 个插件，无需重启`,
    };
  }

  if (typeof options.restart !== 'function') {
    return {
      ok: false,
      mode: 'failed',
      updated: [],
      detail: '当前运行环境无法独立更新这些插件（需要重启或缺少 Plugin Manager）',
    };
  }
  const targets = needsRestart.length > 0 ? needsRestart : updates;
  const restarted = await options.restart(targets);
  if (!restarted?.started) {
    return {
      ok: false,
      mode: 'failed',
      updated: [],
      detail: restarted?.detail || '无法启动更新助手',
    };
  }
  return {
    ok: true,
    mode: 'restart',
    updated: [],
    started: true,
    detail: '已启动需要重启的插件更新',
  };
}
