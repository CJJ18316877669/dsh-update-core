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

  const inPlace = options.manager === undefined ? [] : items.filter(canReplaceInPlace);
  const needsRestart = items.filter((item) => !canReplaceInPlace(item));

  if (inPlace.length > 0 && options.manager !== undefined) {
    const replaced = await replaceInPlace(options.manager, inPlace, {
      requestId: options.requestId,
      onStep: options.onStep,
    });
    if (!replaced.ok) {
      return {
        ok: false,
        mode: replaced.restartRequired ? 'restart-required' : 'failed',
        updated: replaced.updated,
        failed: replaced.failed,
        detail: replaced.detail,
      };
    }
    const failures = await verifyReplacement(options.profileDir, inPlace);
    if (failures.length > 0) {
      return {
        ok: false,
        mode: 'failed',
        updated: [],
        detail: `更新后版本校验失败：${failures.join('；')}`,
      };
    }
    if (needsRestart.length > 0) {
      return {
        ok: true,
        mode: 'hot',
        updated: replaced.updated,
        partial: true,
        restartRequired: needsRestart.map((item) => item.name),
        detail: `已更新 ${replaced.updated.length} 个插件；${needsRestart.map((item) => item.name).join('、')} 需要重启才能生效`,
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
  const restarted = await options.restart(items);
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
