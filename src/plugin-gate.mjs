import { parse, compare, satisfies, parseRange, sortStableFirstDesc } from './semver.mjs';
import { readJson, writeJsonAtomic, quarantine } from './json-store.mjs';

export const CORE_PREFIX = '@deepseek-ai/dsh';

/** @param {string} name */
export function looksLikeCore(name) {
  return typeof name === 'string'
    && (name === CORE_PREFIX || name.startsWith(`${CORE_PREFIX}-`));
}

/**
 * @param {{manifest?:Record<string, any>|null, protected?:boolean, kind?:string, name?:string}} plugin
 */
export function isCorePlugin(plugin) {
  return plugin.protected === true
    || plugin.kind === 'core'
    || looksLikeCore(plugin.name || '');
}

/**
 * 兼容结论的来源。
 *
 * 前两项由 dsh 自身强制：`@deepseek-ai/dsh-app-boot` 只读顶层 `engines.dsh`，
 * 否则逐条检查 `@deepseek-ai/dsh*` peer 范围，不满足的组合包在加载 profile 时
 * 被跳过。因此这两项的结论具有权威性，这里绝不放宽。
 *
 * 后两项是 dsh 根本不读的作者声明字段，只在宿主自身的契约缺失时才参考：它们
 * 可以把 unknown 变成明确结论，但无法覆盖宿主会强制执行的结论。
 */
export const COMPAT_SOURCES = Object.freeze({
  engines: 'engines.dsh',
  peers: 'peerDependencies',
  nestedEngines: 'dsh.engines.dsh',
  declared: 'dsh.compatibility',
});

/**
 * @param {ParsedVersion} target
 * @param {unknown} value
 * @param {string} source
 * @returns {{status:'ok'|'incompatible'|'invalid', range?:string, reason?:string, source:string}}
 */
function rangeVerdict(target, value, source) {
  if (typeof value !== 'string') return { status: 'invalid', reason: 'engines-dsh-not-string', source };
  const range = value.trim();
  if (range === '') return { status: 'invalid', reason: 'empty-range', source };
  if (range.startsWith('workspace:')) return { status: 'invalid', reason: 'workspace-range', source };
  if (!parseRange(range)) return { status: 'invalid', reason: 'invalid-range', source };
  return satisfies(target, range, { includePrerelease: true })
    ? { status: 'ok', range, source }
    : { status: 'incompatible', range, reason: 'range-not-satisfied', source };
}

/**
 * 读取作者声明的发布映射，例如
 * `{ "0.2.2-rc.5": "compatible", "0.2.1-rc.2+": "compatible" }`。
 *
 * 键表示单个版本；以 `+` 结尾时表示该版本及其之后的所有版本。命中多个键时取
 * 最高的一个。只有 `compatible` 和 `incompatible` 两个值携带结论，其他值一律
 * 忽略，让未知写法退回 unknown，而不是静默放行一次更新。
 * @param {ParsedVersion} target
 * @param {unknown} map
 */
function releaseVerdict(target, map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return null;
  let best = null;
  for (const [rawKey, rawValue] of Object.entries(map)) {
    if (typeof rawValue !== 'string') continue;
    const declared = rawValue.trim().toLowerCase();
    if (declared !== 'compatible' && declared !== 'incompatible') continue;
    const key = rawKey.trim();
    const open = key.endsWith('+');
    const base = parse(open ? key.slice(0, -1).trim() : key);
    if (!base) continue;
    const order = compare(target, base);
    if (open ? order < 0 : order !== 0) continue;
    if (!best || compare(base, best.base) > 0) best = { base, declared, key };
  }
  if (!best) return null;
  return best.declared === 'compatible'
    ? { status: 'ok', range: best.key, source: COMPAT_SOURCES.declared, declaredRelease: best.key }
    : {
      status: 'incompatible',
      range: best.key,
      reason: 'declared-incompatible',
      source: COMPAT_SOURCES.declared,
      declaredRelease: best.key,
    };
}

/**
 * 四层契约中的版本层：engines.dsh 优先；否则看 @deepseek-ai/dsh* peer；
 * 宿主契约缺失时才参考作者声明的 dsh.engines.dsh 与 dsh.compatibility。
 * @param {Record<string, any>|null|undefined} manifest
 * @param {string} targetCore
 * @returns {{status:'ok'|'unknown'|'incompatible'|'invalid', range?:string, reason?:string, source?:string}}
 */
export function compat(manifest, targetCore) {
  const target = parse(targetCore);
  if (!target) return { status: 'invalid', reason: 'invalid-target-core' };
  if (!manifest || typeof manifest !== 'object') return { status: 'unknown', reason: 'missing-manifest' };

  const engines = manifest.engines;
  if (engines !== undefined) {
    if (!engines || typeof engines !== 'object' || Array.isArray(engines)) {
      return { status: 'invalid', reason: 'engines-not-object' };
    }
    if (engines.dsh !== undefined) {
      if (typeof engines.dsh !== 'string') {
        return { status: 'invalid', reason: 'engines-dsh-not-string', source: COMPAT_SOURCES.engines };
      }
      return rangeVerdict(target, engines.dsh, COMPAT_SOURCES.engines);
    }
  }

  const peers = manifest.peerDependencies;
  if (peers !== undefined) {
    if (!peers || typeof peers !== 'object' || Array.isArray(peers)) {
      return { status: 'invalid', reason: 'peer-dependencies-not-object' };
    }
    const dshPeers = Object.entries(peers).filter(([name]) => looksLikeCore(name));
    if (dshPeers.length > 0) {
      let matchedRange = '';
      for (const [name, range] of dshPeers) {
        if (typeof range !== 'string' || range.trim() === '') {
          return { status: 'invalid', reason: `empty-peer-range:${name}`, source: COMPAT_SOURCES.peers };
        }
        const trimmed = range.trim();
        if (trimmed.startsWith('workspace:')) {
          matchedRange = matchedRange || trimmed;
          continue;
        }
        if (!parseRange(trimmed)) {
          return { status: 'invalid', reason: `invalid-peer-range:${name}`, source: COMPAT_SOURCES.peers };
        }
        if (!satisfies(target, trimmed, { includePrerelease: true })) {
          return {
            status: 'incompatible',
            range: trimmed,
            reason: `peer-not-satisfied:${name}`,
            source: COMPAT_SOURCES.peers,
          };
        }
        matchedRange = matchedRange || trimmed;
      }
      return { status: 'ok', range: matchedRange, source: COMPAT_SOURCES.peers };
    }
  }

  // 作者声明的兜底：宿主不读这两个字段，因此这里的结论永远不会与它冲突。
  const dshField = manifest.dsh && typeof manifest.dsh === 'object' && !Array.isArray(manifest.dsh)
    ? manifest.dsh
    : null;
  if (dshField?.engines && typeof dshField.engines === 'object' && dshField.engines.dsh !== undefined) {
    return rangeVerdict(target, dshField.engines.dsh, COMPAT_SOURCES.nestedEngines);
  }
  const declaredCompat = dshField?.compatibility;
  if (declaredCompat && typeof declaredCompat === 'object' && !Array.isArray(declaredCompat)) {
    const fromReleases = releaseVerdict(target, declaredCompat.dshReleases);
    if (fromReleases) return fromReleases;
    if (declaredCompat.dsh !== undefined) {
      return rangeVerdict(target, declaredCompat.dsh, COMPAT_SOURCES.declared);
    }
  }

  return { status: 'unknown', reason: 'no-version-contract' };
}

/**
 * @typedef {{
 *   name:string, version:string, manifest?:Record<string, any>|null,
 *   kind?:'core'|'plugin', protected?:boolean, spec?:'registry'|'link'|'file'|'git',
 *   deprecated?:boolean, yanked?:boolean
 * }} VersionEntry
 */

/**
 * 选取最高兼容版本：稳定版优先于预发布；unknown 契约排在后。
 * @param {VersionEntry[]} versions
 * @param {string} targetCore
 * @returns {VersionEntry|null}
 */
export function pickPluginVersion(versions, targetCore) {
  if (!Array.isArray(versions)) return null;
  const ranked = [];
  for (const entry of versions) {
    if (!entry || typeof entry.version !== 'string' || !parse(entry.version)) continue;
    if (entry.deprecated || entry.yanked) continue;
    const status = compat(entry.manifest ?? entry, targetCore).status;
    if (status !== 'ok' && status !== 'unknown') continue;
    ranked.push({ entry, rank: status === 'ok' ? 0 : 1 });
  }
  ranked.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    const pa = parse(a.entry.version);
    const pb = parse(b.entry.version);
    if (!pa || !pb) return 0;
    if ((pa.prerelease.length === 0) !== (pb.prerelease.length === 0)) {
      return pa.prerelease.length === 0 ? -1 : 1;
    }
    return compare(pb, pa);
  });
  return ranked.length ? ranked[0].entry : null;
}

/**
 * @param {Array<Record<string, any>>} installed
 * @param {Record<string, VersionEntry[]>|Map<string, VersionEntry[]>} available
 * @returns {Map<string, VersionEntry[]>}
 */
function normalizeAvailable(available) {
  if (available instanceof Map) return available;
  const map = new Map();
  if (available && typeof available === 'object') {
    for (const [name, versions] of Object.entries(available)) {
      if (Array.isArray(versions)) map.set(name, /** @type {VersionEntry[]} */ (versions));
    }
  }
  return map;
}

export class PluginGate {
  /**
   * @param {{store?:{disable:Function, enable:Function}, verifier?:(item:Record<string, any>)=>Promise<boolean|{ok:boolean,reason?:string}>}} [options]
   */
  constructor(options = {}) {
    this.store = options.store || null;
    this.verifier = options.verifier || null;
  }

  /**
   * @param {string} targetCore
   * @param {Array<Record<string, any>>} installed
   * @param {Record<string, VersionEntry[]>|Map<string, VersionEntry[]>} [available]
   */
  plan(targetCore, installed, available = {}) {
    if (!parse(targetCore)) throw new TypeError(`invalid target core version: ${targetCore}`);
    if (!Array.isArray(installed)) throw new TypeError('installed must be an array');
    const versionsByName = normalizeAvailable(available);
    const items = [];
    const seen = new Set();

    for (const plugin of installed) {
      if (!plugin || typeof plugin.name !== 'string' || plugin.name === '') continue;
      const name = plugin.name;
      if (seen.has(name)) continue;
      seen.add(name);
      const version = typeof plugin.version === 'string' ? plugin.version : '';
      const core = isCorePlugin(plugin);
      const current = compat(plugin.manifest, targetCore);
      const base = { name, from: version, to: null, core, verify: false };

      if (plugin.spec && plugin.spec !== 'registry') {
        const blocked = core && (current.status === 'incompatible' || current.status === 'invalid');
        items.push({
          ...base,
          action: blocked ? 'block' : 'manual',
          reason: blocked ? 'manual-core-incompatible' : `manual:${plugin.spec}`,
        });
        continue;
      }

      const best = pickPluginVersion(versionsByName.get(name) || [], targetCore);
      const currentComparable = parse(version);

      if (best && currentComparable && compare(best.version, currentComparable) > 0) {
        const bestStatus = compat(best.manifest ?? best, targetCore).status;
        items.push({
          ...base,
          action: 'update',
          to: best.version,
          reason: 'compatible-newer-version',
          verify: bestStatus === 'unknown',
        });
        continue;
      }
      if (best && !currentComparable) {
        const bestStatus = compat(best.manifest ?? best, targetCore).status;
        items.push({
          ...base,
          action: 'update',
          to: best.version,
          reason: 'current-version-invalid',
          verify: bestStatus === 'unknown',
        });
        continue;
      }

      if (current.status === 'ok') {
        items.push({ ...base, action: 'keep', to: version, reason: 'already-compatible' });
        continue;
      }
      if (current.status === 'unknown') {
        items.push({ ...base, action: 'keep', to: version, reason: 'no-version-contract', verify: true });
        continue;
      }

      // incompatible / invalid
      if (core) {
        items.push({ ...base, action: 'block', reason: current.reason || 'core-incompatible' });
      } else {
        items.push({ ...base, action: 'disable', reason: current.reason || 'no-compatible-version' });
      }
    }

    return summarize(targetCore, items);
  }

  /**
   * staging 自检回填：未声明范围的插件必须通过验证，否则禁用/阻断。
   * @param {ReturnType<PluginGate['plan']>} plan
   */
  async verify(plan) {
    if (!this.verifier) return plan;
    const items = [];
    for (const item of plan.items) {
      if (!item.verify) {
        items.push(item);
        continue;
      }
      let result;
      try {
        result = await this.verifier(item);
      } catch (error) {
        result = { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
      const ok = result === true || (result && typeof result === 'object' && result.ok === true);
      if (ok) {
        items.push({ ...item, verify: false, reason: 'verified-in-staging' });
      } else if (item.core) {
        items.push({ ...item, action: 'block', verify: false, reason: 'staging-verify-failed' });
      } else {
        items.push({
          ...item,
          action: 'disable',
          verify: false,
          reason: `staging-verify-failed${result && result.reason ? `:${result.reason}` : ''}`,
        });
      }
    }
    return summarize(plan.targetCore, items);
  }

  /**
   * 将 staging 启动日志明确点名的失败回填到处置计划。
   * 只改变目标项；没有明确身份时保持原计划，由调用方安全失败。
   * @param {ReturnType<PluginGate['plan']>} plan
   * @param {string} name
   * @param {string} reason
   */
  applyVerificationFailure(plan, name, reason) {
    if (!plan || !Array.isArray(plan.items) || typeof name !== 'string' || !name) return plan;
    let matched = false;
    const items = plan.items.map((item) => {
      if (item.name !== name) return item;
      matched = true;
      return {
        ...item,
        action: item.core ? 'block' : 'disable',
        verify: false,
        reason: `staging-verify-failed:${reason || 'unknown'}`,
      };
    });
    return matched ? summarize(plan.targetCore, items) : plan;
  }

  /**
   * @param {Record<string, any>} plugin
   * @param {string} reason
   */
  async disable(plugin, reason) {
    if (isCorePlugin(plugin)) throw new Error('refusing to disable a core plugin');
    if (!this.store) throw new Error('no plugin store configured');
    return this.store.disable(plugin, reason);
  }

  /** @param {unknown} handle */
  async restore(handle) {
    if (!this.store) throw new Error('no plugin store configured');
    return this.store.enable(handle);
  }
}

/**
 * @param {string} targetCore
 * @param {Array<Record<string, any>>} items
 */
export function summarize(targetCore, items) {
  return {
    targetCore,
    items,
    updates: items.filter((i) => i.action === 'update').length,
    keeps: items.filter((i) => i.action === 'keep').length,
    disables: items.filter((i) => i.action === 'disable').length,
    blocks: items.filter((i) => i.action === 'block').length,
    manuals: items.filter((i) => i.action === 'manual').length,
    verified: items.filter((i) => i.verify).length,
    disabled: items.filter((i) => i.action === 'disable').map((i) => i.name),
  };
}

/**
 * 参考 profile 存储：只记录 disabled 名称与恢复信息，不改用户 node_modules。
 */
export class JsonPluginStore {
  /** @param {{file:string}} options */
  constructor(options) {
    this.file = options.file;
  }

  async read() {
    let data;
    try {
      data = await readJson(this.file);
    } catch {
      await quarantine(this.file).catch(() => {});
      data = null;
    }
    if (!data) return { schema: 1, disabled: {} };
    if (typeof data !== 'object' || data.schema !== 1 || typeof data.disabled !== 'object') {
      await quarantine(this.file).catch(() => {});
      return { schema: 1, disabled: {} };
    }
    return data;
  }

  /**
   * @param {{name:string, version?:string}} plugin
   * @param {string} reason
   */
  async disable(plugin, reason) {
    const data = await this.read();
    const disabledAt = new Date().toISOString();
    data.disabled[plugin.name] = {
      version: plugin.version || '',
      reason,
      disabledAt,
    };
    await writeJsonAtomic(this.file, data);
    return { name: plugin.name, version: plugin.version || '', reason, disabledAt };
  }

  /** @param {{name:string}|string} handle */
  async enable(handle) {
    const name = typeof handle === 'string' ? handle : handle && handle.name;
    if (!name) throw new TypeError('enable requires a plugin name');
    const data = await this.read();
    delete data.disabled[name];
    await writeJsonAtomic(this.file, data);
    return { name };
  }

  async list() {
    const data = await this.read();
    return data.disabled;
  }
}

export { sortStableFirstDesc };
