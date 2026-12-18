import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { compare, parse, parseRange, satisfies } from './vendor/semver.mjs';
import { PLUGIN_USER_AGENT } from './version.mjs';

const CORE_PREFIX = '@deepseek-ai/dsh';
const DEFAULT_FEED = 'https://download.deepseek.com/dsh-desk/feeds/win-x64/nightly.yml';
export const DESKTOP_FEEDS = Object.freeze({
  nightly: DEFAULT_FEED,
  // No stable feed has been published yet. Stable installations are kept on
  // their current core until an official stable feed can be configured.
  stable: null,
});
const DEFAULT_REGISTRY = 'https://registry.npmjs.org';

export function channelForVersion(version) {
  const parsed = parse(version);
  if (!parsed) return null;
  return parsed.prerelease.length > 0 ? 'nightly' : 'stable';
}

export function feedForChannel(channel) {
  return DESKTOP_FEEDS[channel] || null;
}

export function looksLikeCore(name) {
  return typeof name === 'string' && (name === CORE_PREFIX || name.startsWith(`${CORE_PREFIX}-`));
}

/**
 * Where a compatibility verdict came from.
 *
 * The first two are enforced by DSH itself: `@deepseek-ai/dsh-app-boot` reads an
 * own `engines.dsh` alone and otherwise every `@deepseek-ai/dsh*` peer range, and
 * the host skips a bundle that fails. Their verdict is therefore authoritative
 * and is never widened here.
 *
 * The last two are author-declared fields DSH does not read at all. They are
 * consulted only after the host's own contract is known to be absent, so they
 * can turn `unknown` into a verdict but can never override a verdict the running
 * host would enforce.
 */
export const COMPAT_SOURCES = Object.freeze({
  engines: 'engines.dsh',
  peers: 'peerDependencies',
  nestedEngines: 'dsh.engines.dsh',
  declared: 'dsh.compatibility',
});

function rangeVerdict(target, value, source, invalidReason = 'invalid-range') {
  const range = typeof value === 'string' ? value.trim() : '';
  if (!range || range.startsWith('workspace:') || !parseRange(range)) {
    return { status: 'invalid', reason: invalidReason, range, source };
  }
  return satisfies(target, range, { includePrerelease: true })
    ? { status: 'ok', range, source }
    : { status: 'incompatible', reason: 'range-not-satisfied', range, source };
}

/**
 * Read an author-declared release map such as
 * `{ "0.2.2-rc.5": "compatible", "0.2.1-rc.2+": "compatible" }`.
 *
 * A key names one release, or every release from that one on when it ends in
 * `+`. The highest matching key wins, and only the exact strings `compatible`
 * and `incompatible` carry a verdict; anything else is ignored so an unexpected
 * value falls back to `unknown` instead of silently allowing an update.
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
      reason: 'declared-incompatible',
      range: best.key,
      source: COMPAT_SOURCES.declared,
      declaredRelease: best.key,
    };
}

export function compat(manifest, targetCore) {
  const target = parse(targetCore);
  if (!target) return { status: 'invalid', reason: 'invalid-target-core' };
  if (!manifest || typeof manifest !== 'object') return { status: 'unknown', reason: 'missing-manifest' };
  if (manifest.engines && typeof manifest.engines === 'object' && manifest.engines.dsh !== undefined) {
    return rangeVerdict(target, manifest.engines.dsh, COMPAT_SOURCES.engines, 'invalid-engines-dsh');
  }
  const peers = manifest.peerDependencies;
  if (peers && typeof peers === 'object') {
    const entries = Object.entries(peers).filter(([name]) => looksLikeCore(name));
    if (entries.length > 0) {
      let matched = '';
      for (const [name, value] of entries) {
        const range = typeof value === 'string' ? value.trim() : '';
        if (!range) {
          return { status: 'invalid', reason: `invalid-peer:${name}`, range, source: COMPAT_SOURCES.peers };
        }
        if (range.startsWith('workspace:')) {
          matched ||= range;
          continue;
        }
        if (!parseRange(range)) {
          return { status: 'invalid', reason: `invalid-peer:${name}`, range, source: COMPAT_SOURCES.peers };
        }
        if (!satisfies(target, range, { includePrerelease: true })) {
          return { status: 'incompatible', reason: `peer-not-satisfied:${name}`, range, source: COMPAT_SOURCES.peers };
        }
        matched ||= range;
      }
      return { status: 'ok', range: matched, source: COMPAT_SOURCES.peers };
    }
  }
  // Author-declared fallbacks. Neither field is read by the running host, so a
  // verdict here never contradicts it: there is no host contract to contradict.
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

export function normalizeRepo(value) {
  if (!value) return null;
  const raw = typeof value === 'string'
    ? value
    : (value && typeof value === 'object' && typeof value.url === 'string' ? value.url : null);
  if (!raw) return null;
  const match = raw.match(/github\.com[/:]([^/]+)\/([^/#]+?)(?:\.git)?(?:[#/].*)?$/i);
  if (match) return `${match[1]}/${match[2]}`.toLowerCase();
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw)) return raw.toLowerCase();
  return null;
}

export function repositoryOf(manifest) {
  return normalizeRepo(manifest && manifest.repository);
}

export function githubRepoFromSpec(spec) {
  if (typeof spec !== 'string') return null;
  let value = spec.trim();
  if (value.startsWith('github:')) value = value.slice(7);
  value = value.replace(/^git\+/, '').replace(/^git:/, '');
  if (value.startsWith('https://github.com/') || value.startsWith('http://github.com/')) {
    value = value.replace(/^https?:\/\/github\.com\//, '');
    value = value.replace(/#.*$/, '').replace(/\.git$/, '').replace(/\/$/, '');
    const parts = value.split('/');
    if (parts.length >= 2) return `${parts[0]}/${parts[1]}`.toLowerCase();
    return null;
  }
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:#.*)?$/.test(value)) {
    return value.replace(/#.*$/, '').toLowerCase();
  }
  return null;
}

/**
 * Rewrite a GitHub release tarball URL for a new version, or return null.
 *
 * Only `…/releases/download/<tag>/<name>-<version>.tgz` shapes are recognised.
 * A tarball install records no repository, so the release asset itself is the
 * update channel; changing both the tag segment and the file name keeps the
 * download resolvable. Anything else is left to the Git path.
 *
 * @param {string} spec The recorded dependency spec.
 * @param {string} packageName The package the asset belongs to.
 * @param {string} ref Release tag, e.g. `v0.3.26`.
 * @param {string} version Version the asset should carry, e.g. `0.3.26`.
 * @returns {string|null} The new URL, or null when the spec is not a release asset.
 */
function releaseAssetFor(spec, packageName, ref, version) {
  if (typeof spec !== 'string') return null;
  let url;
  try {
    url = new URL(spec);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  // /<owner>/<repo>/releases/download/<tag>/<file>
  const match = /^\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (!match) return null;
  const [, owner, repo, , file] = match;
  // The asset must name the same package, or the update would install something
  // else under this package's name.
  if (!file.startsWith(`${packageName}-`)) return null;
  if (!/\.(?:tgz|tar\.gz)$/i.test(file)) return null;
  const extension = /\.(tgz|tar\.gz)$/i.exec(file)[0];
  return `${url.origin}/${owner}/${repo}/releases/download/${ref}/${packageName}-${version}${extension}`;
}

/**
 * Replace the ref of a Git spec while keeping its other fragment parameters.
 *
 * A monorepo pins both a ref and the package directory:
 * `git+<url>#<commit>&path:plugin`. Rebuilding the spec from its base and the
 * new ref would drop `path:`, and pnpm would then resolve the repository root —
 * a different package entirely. Every parameter except the ref is preserved in
 * its original order.
 *
 * @param {string} spec The recorded Git spec.
 * @param {string} ref The ref to pin.
 * @returns {string} The spec pinned to `ref`.
 */
function withGitRef(spec, ref) {
  if (typeof spec !== 'string' || !ref) return spec;
  const hash = spec.indexOf('#');
  const base = hash === -1 ? spec : spec.slice(0, hash);
  const fragment = hash === -1 ? '' : spec.slice(hash + 1);
  if (!fragment) return `${base}#${ref}`;
  const parameters = fragment.split('&');
  // `path:` names the package directory, never the ref. Replace the ref in
  // place so every other fragment parameter survives and the order pnpm reads
  // (ref first, then `&path:`) is preserved.
  const index = parameters.findIndex((part) => !part.startsWith('path:'));
  if (index === -1) return `${base}#${ref}&${parameters.join('&')}`;
  parameters[index] = ref;
  return `${base}#${parameters.join('&')}`;
}

function pickCompatible(versions, targetCore) {
  const ranked = [];
  for (const entry of versions || []) {
    if (!entry || typeof entry.version !== 'string' || !parse(entry.version) || entry.deprecated) continue;
    const state = compat(entry.manifest, targetCore);
    if (state.status !== 'ok' && state.status !== 'unknown') continue;
    ranked.push({ entry, rank: state.status === 'ok' ? 0 : 1 });
  }
  ranked.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    const av = parse(a.entry.version);
    const bv = parse(b.entry.version);
    if (!av || !bv) return 0;
    if ((av.prerelease.length === 0) !== (bv.prerelease.length === 0)) {
      return av.prerelease.length === 0 ? -1 : 1;
    }
    return compare(bv, av);
  });
  if (!ranked[0]) return null;
  return {
    ...ranked[0].entry,
    compatibility: ranked[0].rank === 0 ? 'ok' : 'unknown',
  };
}

function parseInstalledVersion(spec) {
  if (typeof spec !== 'string') return null;
  if (parse(spec)) return spec;
  return null;
}

async function readManifest(profileDir, name) {
  try {
    return JSON.parse(await readFile(join(profileDir, 'node_modules', ...name.split('/'), 'package.json'), 'utf8'));
  } catch {
    return null;
  }
}

async function fetchJson(url, timeoutMs = 20000) {
  const response = await fetch(url, {
    headers: { accept: 'application/json', 'user-agent': PLUGIN_USER_AGENT },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`registry HTTP ${response.status}: ${url}`);
  return response.json();
}

async function readRegistry(file) {
  try {
    const text = await readFile(file, 'utf8');
    const match = text.match(/^\s*registry\s*=\s*(\S+)\s*$/m);
    return match ? match[1].replace(/^["']|["']$/g, '') : null;
  } catch {
    return null;
  }
}

export async function configuredRegistry(profileDir) {
  if (process.env.DSH_UPDATE_REGISTRY) return process.env.DSH_UPDATE_REGISTRY;
  if (process.env.npm_config_registry) return process.env.npm_config_registry;
  for (const file of [join(profileDir, '.npmrc'), join(homedir(), '.npmrc')]) {
    const registry = await readRegistry(file);
    if (registry) return registry;
  }
  return DEFAULT_REGISTRY;
}

function normalizeRegistryUrl(value) {
  let parsed;
  try {
    parsed = new URL(String(value));
  } catch {
    throw new Error(`registry URL 无效：${String(value)}`);
  }
  if (parsed.username || parsed.password) throw new Error('registry URL 不能包含凭据');
  if (parsed.protocol !== 'https:') {
    const hostname = parsed.hostname.toLowerCase();
    if (parsed.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(hostname)) {
      throw new Error(`registry 必须使用 HTTPS：${parsed.hostname}`);
    }
  }
  return parsed.toString().replace(/\/+$/, '');
}

export async function resolvePluginVersions(names, registry = DEFAULT_REGISTRY, errors = new Map()) {
  const result = new Map();
  const base = normalizeRegistryUrl(registry);
  let cursor = 0;
  const worker = async () => {
    while (cursor < names.length) {
      const name = names[cursor];
      cursor += 1;
      try {
        const packument = await fetchJson(`${base}/${encodeURIComponent(name)}`);
        result.set(name, Object.entries(packument.versions || {}).map(([version, meta]) => ({
          version,
          deprecated: Boolean(meta && meta.deprecated),
          repository: meta?.repository || packument.repository || null,
          // The projection must carry every field compat() reads. Dropping `dsh`
          // here made the author-declared fallbacks invisible on the registry
          // channel, so a plugin that declares only dsh.engines.dsh was judged
          // "unverified" forever while the same manifest installed locally was
          // measured correctly.
          manifest: meta
            ? { name: meta.name, version: meta.version, engines: meta.engines, peerDependencies: meta.peerDependencies, dsh: meta.dsh }
            : null,
        })));
      } catch (error) {
        result.set(name, []);
        errors.set(name, error instanceof Error ? error.message : String(error));
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, names.length) }, worker));
  return result;
}

function isPluginDependency(name, bundles) {
  if (bundles.has(name)) return true;
  return /^(?:@[^/]+\/)?dsh-/.test(name);
}

/**
 * Read a package manifest from a repository tag, allowing the package to live
 * in a subdirectory.
 *
 * A monorepo publishes its plugin under `plugin/`, so the repository root
 * manifest belongs to the library and declares no bundle. Without this the
 * self-update check would read the root manifest, see a different name and
 * conclude the plugin has no releases at all.
 *
 * @param {string} repo `owner/name`.
 * @param {string} ref Tag, branch or commit.
 * @param {string} [directory] Subdirectory holding the package, posix separators.
 * @returns {Promise<Record<string, any>|null>} The manifest, or null.
 */
async function readRepoManifest(repo, ref, directory = '') {
  const sub = String(directory || '').replace(/^\/+|\/+$/g, '');
  const path = sub === '' ? 'package.json' : `${sub}/package.json`;
  const response = await fetch(
    `https://raw.githubusercontent.com/${repo}/${encodeURIComponent(ref)}/${path}`,
    { signal: AbortSignal.timeout(15000), headers: { 'user-agent': PLUGIN_USER_AGENT } },
  );
  if (!response.ok) return null;
  try {
    return await response.json();
  } catch {
    return null;
  }
}

/**
 * Where an installed package's updates should be looked up.
 *
 * A Git or GitHub spec names its repository directly. A `file:` install has no
 * release channel of its own, so it falls back to the manifest's `repository`
 * field: the plugin was installed from a checkout of the same repository, and
 * that is exactly where its releases live.
 *
 * @param {Record<string, any>|null} manifest Installed package manifest.
 * @param {string} spec The dependency spec recorded in the profile.
 * @returns {{repo: string, directory: string}|null}
 */
export function updateSourceOf(manifest, spec) {
  const declared = typeof spec === 'string' ? spec : '';
  // A release asset URL names its repository, which is more reliable than the
  // manifest when the package was installed from a tarball.
  const asset = /^https?:\/\/[^/]+\/([^/]+)\/([^/]+)\/releases\/download\//.exec(declared);
  const direct = (asset ? `${asset[1]}/${asset[2]}`.toLowerCase() : null)
    || githubRepoFromSpec(declared)
    || repositoryOf(manifest);
  if (!direct) return null;
  const directory = typeof manifest?.repository === 'object'
    && typeof manifest.repository.directory === 'string'
    ? manifest.repository.directory
    : '';
  return { repo: direct, directory };
}

function installedCompatibility(manifest, targetCore) {
  if (!manifest) return 'unknown';
  return compat(manifest, targetCore).status;
}

function isVersionUpgrade(candidate, currentVersion) {
  return Boolean(
    candidate
    && typeof candidate.version === 'string'
    && currentVersion
    && parse(currentVersion)
    && compare(candidate.version, currentVersion) > 0,
  );
}

/**
 * The compatibility sources the running host enforces on its own.
 *
 * A malformed range here is a real defect: the host would refuse the plugin.
 * The author-declared fallbacks are only consulted when the host sees no
 * contract at all, so a typo in one must not be reported as "incompatible with
 * the target core" and lock the updater out of every core update.
 */
const ENFORCED_COMPAT_SOURCES = new Set([COMPAT_SOURCES.engines, COMPAT_SOURCES.peers]);

function blocksCoreUpdate(item) {
  if (item.installedCompatibility === 'incompatible') return true;
  return item.installedCompatibility === 'invalid'
    && ENFORCED_COMPAT_SOURCES.has(item.installedContract);
}

export function createPluginPlan(dependencies, installedManifests, available, targetCore, bundles = new Set(), options = {}) {
  const ignored = options.ignored instanceof Map ? options.ignored : new Map();
  const github = options.github instanceof Map ? options.github : new Map();
  const sourceErrors = options.sourceErrors instanceof Map ? options.sourceErrors : new Map();
  const items = [];
  for (const [name, spec] of Object.entries(dependencies || {})) {
    if (looksLikeCore(name)) continue;
    const manifest = installedManifests.get(name) || null;
    const from = manifest?.version || (typeof spec === 'string' ? spec : '');
    if (!isPluginDependency(name, bundles)) {
      items.push({ name, action: 'keep', from, to: null, reason: 'non-plugin-dependency' });
      continue;
    }
    const sourceError = sourceErrors.get(name);
    if (sourceError) {
      items.push({
        name,
        action: 'keep',
        from,
        to: null,
        reason: 'source-check-failed',
        sourceError,
      });
      continue;
    }
    const registry = typeof spec === 'string'
      && !/^(?:file:|link:|git|github:|https?:|workspace:)/.test(spec);
    const currentVersion = manifest?.version || parseInstalledVersion(spec) || '';
    const installedRepo = repositoryOf(manifest);
    // Without a readable installed version nothing can be compared, so the item
    // is reported as such instead of falling through to "already-current" — a
    // claim that would tell the user they are up to date while they are not.
    if (!currentVersion) {
      items.push({ name, action: 'keep', from, to: null, reason: 'unknown-installed-version' });
      continue;
    }

    if (!registry) {
      const githubInfo = github.get(name);
      if (!githubInfo || !Array.isArray(githubInfo.versions)) {
        items.push({ name, action: 'keep', from, to: null, reason: 'non-registry-source' });
        continue;
      }
      const specRepo = githubRepoFromSpec(spec);
      // A `file:` install records no repository, so only compare when the spec
      // actually names one; the manifest's repository is what selected this
      // source in the first place.
      if (installedRepo && specRepo && installedRepo !== specRepo) {
        items.push({ name, action: 'keep', from, to: null, reason: 'repository-mismatch' });
        continue;
      }
      const best = pickCompatible(githubInfo.versions, targetCore);
      if (best && best.version === ignored.get(name)) {
        items.push({ name, action: 'keep', from: currentVersion, to: null, reason: 'ignored-version' });
        continue;
      }
      if (best && best.compatibility !== 'ok') {
        if (isVersionUpgrade(best, currentVersion)) {
          items.push({
            name,
            action: 'keep',
            from: currentVersion,
            to: null,
            candidateVersion: best.version,
            compatibility: 'unknown',
            reason: 'unverified-compatibility',
          });
        } else {
          items.push({ name, action: 'keep', from: currentVersion, to: null, reason: 'already-current' });
        }
        continue;
      }
      if (isVersionUpgrade(best, currentVersion)) {
        const ref = best.ref || `v${best.version}`;
        // A local copy has no release channel of its own: the recorded spec is a
        // filesystem path, and appending `#<ref>` to one produces a spec pnpm
        // rejects (`file:.../dir#v1.2.3`). Offering such an update would fail
        // mid-run, so the truth is that a local install is replaced by
        // reinstalling, not updated in place.
        if (/^(?:file:|link:)/.test(spec)) {
          items.push({
            name,
            action: 'keep',
            from: currentVersion,
            to: null,
            candidateVersion: best.version,
            reason: 'local-source-manual-update',
          });
          continue;
        }
        let target;
        if (/\/releases\/download\//.test(spec)) {
          // A release tarball keeps its shape across versions: only the tag and
          // the file name carry the version. When the asset does not belong to
          // this package the rewrite returns null, and falling back to a Git ref
          // would hand the helper a URL that still points at the OLD tarball with
          // a meaningless `#ref` appended.
          target = releaseAssetFor(spec, name, ref, best.version);
          if (!target) {
            items.push({
              name,
              action: 'keep',
              from: currentVersion,
              to: null,
              candidateVersion: best.version,
              reason: 'release-asset-mismatch',
            });
            continue;
          }
        } else {
          target = withGitRef(spec, ref);
        }
        items.push({
          name,
          action: 'update',
          from: currentVersion,
          to: target,
          version: best.version,
          source: 'github',
          reason: 'compatible-newer-version',
        });
        continue;
      }
      items.push({
        name,
        action: 'keep',
        from: currentVersion,
        to: null,
        reason: best ? 'already-current' : 'no-compatible-newer-version',
      });
      continue;
    }

    const best = pickCompatible(available.get(name) || [], targetCore);
    if (!best) {
      items.push({ name, action: 'keep', from: currentVersion, to: null, reason: 'no-compatible-newer-version' });
      continue;
    }
    if (best.version === ignored.get(name)) {
      items.push({ name, action: 'keep', from: currentVersion, to: null, reason: 'ignored-version' });
      continue;
    }
    const bestRepo = normalizeRepo(best.repository);
    if (installedRepo && bestRepo && installedRepo !== bestRepo) {
      items.push({ name, action: 'keep', from: currentVersion, to: null, reason: 'repository-mismatch' });
      continue;
    }
    if (best.compatibility !== 'ok') {
      if (isVersionUpgrade(best, currentVersion)) {
        items.push({
          name,
          action: 'keep',
          from: currentVersion,
          to: null,
          candidateVersion: best.version,
          compatibility: 'unknown',
          reason: 'unverified-compatibility',
        });
      } else {
        items.push({ name, action: 'keep', from: currentVersion, to: null, reason: 'already-current' });
      }
      continue;
    }
    if (isVersionUpgrade(best, currentVersion)) {
      // `to` is the install target and `version` the resolved release. Both are
      // reported so the helper (which reads `version`) and the UI agree, and so
      // a registry item looks like a Git or asset item to the rest of the run.
      items.push({
        name,
        action: 'update',
        from: currentVersion,
        to: best.version,
        version: best.version,
        source: 'registry',
        reason: 'compatible-newer-version',
      });
      continue;
    }
    // Requirement: never disable a plugin merely because its newest release is
    // incompatible. Leave the installed version untouched.
    items.push({
      name,
      action: 'keep',
      from: currentVersion,
      to: null,
      reason: 'already-current',
    });
  }
  for (const item of items) {
    const manifest = installedManifests.get(item.name) || null;
    item.installedCompatibility = installedCompatibility(manifest, targetCore);
    // Record where the verdict came from so the UI can show why a plugin is
    // `unknown` instead of asking the user to guess.
    const state = manifest ? compat(manifest, targetCore) : null;
    item.installedContract = state?.source || null;
    item.installedRange = state?.range || null;
  }
  const sourceWarnings = items
    .filter((item) => item.sourceError)
    .map((item) => ({ name: item.name, message: item.sourceError }));
  const unverifiedTargets = items
    .filter((item) => item.reason === 'unverified-compatibility')
    .map((item) => ({
      name: item.name,
      installed: item.from,
      candidate: item.candidateVersion,
    }));
  return {
    targetCore,
    items,
    sourceWarnings,
    unverifiedTargets,
    updates: items.filter((item) => item.action === 'update').length,
    keeps: items.filter((item) => item.action === 'keep').length,
    disables: 0,
    blocked: 0,
    incompatibleInstalled: items.filter((item) => (
      item.action !== 'update'
      && !looksLikeCore(item.name)
      && isPluginDependency(item.name, bundles)
      && blocksCoreUpdate(item)
    )).length,
    blockers: items
      .filter((item) => (
        item.action !== 'update'
        && !looksLikeCore(item.name)
        && isPluginDependency(item.name, bundles)
        && blocksCoreUpdate(item)
      ))
      .map((item) => ({
        name: item.name,
        version: item.from,
        status: item.installedCompatibility,
        reason: 'installed-incompatible',
      })),
  };
}

const githubCache = new Map();

async function readGithubCache(file) {
  if (!file) return { schema: 1, repos: {} };
  try {
    const data = JSON.parse(await readFile(file, 'utf8'));
    return data && data.schema === 1 && data.repos && typeof data.repos === 'object'
      ? data
      : { schema: 1, repos: {} };
  } catch {
    return { schema: 1, repos: {} };
  }
}

async function writeGithubCache(file, data) {
  if (!file) return;
  try {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  } catch { /* cache is best-effort */ }
}

export async function resolveGithubVersions(repo, expectedName, token, cacheFile, directory = '') {
  if (!repo) return { versions: [] };
  token ||= process.env.DSH_GITHUB_TOKEN || process.env.GITHUB_TOKEN;
  const cacheKey = `${repo}#${expectedName}#${directory || ''}`;
  const disk = await readGithubCache(cacheFile);
  const stored = disk.repos[cacheKey] || disk.repos[repo];
  const cached = githubCache.get(cacheKey) || githubCache.get(repo);
  if (cached && Date.now() - cached.at < 5 * 60_000) return cached.value;
  if (!cached && stored && Date.now() - Date.parse(stored.at || '') < 5 * 60_000) {
    githubCache.set(cacheKey, { at: Date.now(), value: stored.value });
    return stored.value;
  }
  const fallback = cached?.value || stored?.value || null;
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': PLUGIN_USER_AGENT,
    'x-github-api-version': '2022-11-28',
    ...(stored?.etag ? { 'if-none-match': stored.etag } : {}),
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
  let refs = [];
  let etag = stored?.etag || null;
  let catalogSucceeded = false;
  let lastFailure = '';
  try {
    const response = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=30`, {
      headers, signal: AbortSignal.timeout(20000),
    });
    if (response.status === 304 && fallback) {
      githubCache.set(cacheKey, { at: Date.now(), value: fallback });
      return fallback;
    }
    if (response.status === 403 && fallback) {
      // Rate limited: keep using the last verified catalog.
      githubCache.set(cacheKey, { at: Date.now(), value: fallback });
      return fallback;
    }
    if (response.ok) {
      catalogSucceeded = true;
      etag = response.headers.get('etag') || etag;
      const releases = await response.json();
      refs = releases
        .filter((release) => !release.draft && !release.prerelease)
        .map((release) => ({ ref: release.tag_name, version: String(release.tag_name || '').replace(/^v/i, '') }))
        .filter((entry) => parse(entry.version));
    } else {
      lastFailure = `GitHub releases HTTP ${response.status}`;
    }
  } catch (error) {
    lastFailure = error instanceof Error ? error.message : String(error);
  }
  if (refs.length === 0) {
    try {
      const response = await fetch(`https://api.github.com/repos/${repo}/tags?per_page=30`, {
        headers, signal: AbortSignal.timeout(20000),
      });
      if (response.ok) {
        catalogSucceeded = true;
        refs = (await response.json()).map((tag) => ({
          ref: tag.name,
          version: String(tag.name || '').replace(/^v/i, ''),
        })).filter((entry) => parse(entry.version));
      } else {
        lastFailure = `GitHub tags HTTP ${response.status}`;
      }
    } catch (error) {
      lastFailure = error instanceof Error ? error.message : String(error);
    }
  }
  if (refs.length === 0 && !catalogSucceeded) {
    if (fallback) {
      githubCache.set(cacheKey, { at: Date.now(), value: fallback });
      return fallback;
    }
    throw new Error(`无法检查 GitHub 插件 ${expectedName}：${lastFailure || 'unknown error'}`);
  }
  const versions = [];
  let rawAttempts = 0;
  let rawResponded = 0;
  let rawFailure = '';
  for (const entry of refs.slice(0, 12)) {
    rawAttempts += 1;
    try {
      const manifest = await readRepoManifest(repo, entry.ref, directory);
      rawResponded += 1;
      if (!manifest) continue;
      if (manifest.name !== expectedName || manifest.version !== entry.version) continue;
      versions.push({ version: entry.version, ref: entry.ref, repository: repo, manifest });
    } catch (error) {
      rawFailure = error instanceof Error ? error.message : String(error);
    }
  }
  if (rawAttempts > 0 && rawResponded === 0) {
    if (fallback) {
      githubCache.set(cacheKey, { at: Date.now(), value: fallback });
      return fallback;
    }
    throw new Error(`无法读取 GitHub 插件 ${expectedName} 的 package.json：${rawFailure || 'unknown error'}`);
  }
  const value = { versions };
  githubCache.set(cacheKey, { at: Date.now(), value });
  await writeGithubCache(cacheFile, {
    schema: 1,
    repos: { ...disk.repos, [cacheKey]: { at: new Date().toISOString(), etag, value } },
  });
  return value;
}

export async function buildPlan({ profileDir, targetCore, registry, ignored = new Map(), githubToken, cacheFile }) {
  const effectiveRegistry = registry || await configuredRegistry(profileDir);
  const profile = JSON.parse(await readFile(join(profileDir, 'package.json'), 'utf8'));
  const dependencies = profile.dependencies && typeof profile.dependencies === 'object' ? profile.dependencies : {};
  const bundles = new Set(Array.isArray(profile.dsh?.profile?.bundles) ? profile.dsh.profile.bundles : []);
  const manifests = new Map();
  await Promise.all(Object.keys(dependencies).map(async (name) => {
    const manifest = await readManifest(profileDir, name);
    if (manifest) manifests.set(name, manifest);
  }));
  const plugins = Object.keys(dependencies).filter((name) => !looksLikeCore(name)
    && isPluginDependency(name, bundles)
    && typeof dependencies[name] === 'string');
  const pluginNames = plugins.filter((name) => !/^(?:file:|link:|git|github:|https?:|workspace:)/.test(dependencies[name]));
  const externalNames = plugins.filter((name) => /^(?:git|github:|https?:)/.test(dependencies[name]));
  // A `file:` install has no release channel of its own, but when the package
  // names its repository it can still be updated from that repository's tags.
  // This is what lets a plugin installed from a checkout update itself.
  const fileNames = plugins.filter((name) => /^file:/.test(dependencies[name])
    && Boolean(repositoryOf(manifests.get(name) || null)));
  // A GitHub release asset records no repository either, but its own URL names
  // the owner, the repository and the tag, so the same tag listing applies.
  const tarballNames = plugins.filter((name) => /^https?:/.test(dependencies[name])
    && Boolean(repositoryOf(manifests.get(name) || null))
    && /\/releases\/download\//.test(dependencies[name]));
  const sourceErrors = new Map();
  const available = await resolvePluginVersions(pluginNames, effectiveRegistry, sourceErrors);
  const github = new Map();
  const effectiveCache = cacheFile || join(dirname(dirname(profileDir)), 'updates', 'dsh-update-plugin', 'github-cache.json');
  await Promise.all([...externalNames, ...fileNames, ...tarballNames].map(async (name) => {
    const source = updateSourceOf(manifests.get(name) || null, dependencies[name]);
    if (!source) return;
    try {
      github.set(name, await resolveGithubVersions(
        source.repo, name, githubToken, effectiveCache, source.directory,
      ));
    } catch (error) {
      github.set(name, { versions: [] });
      sourceErrors.set(name, error instanceof Error ? error.message : String(error));
    }
  }));
  return createPluginPlan(dependencies, manifests, available, targetCore, bundles, {
    ignored,
    github,
    sourceErrors,
  });
}

let desktopInfoCache = { at: 0, value: null };

async function queryDesktopInfo() {
  if (desktopInfoCache.value && Date.now() - desktopInfoCache.at < 5_000) {
    return desktopInfoCache.value;
  }
  const script = [
    "$roots=@('HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*')",
    "$items=@(Get-ItemProperty $roots -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'DeepSeek Harness*' })",
    "$rows=@()",
    "foreach($p in $items){ $candidates=@(); if($p.DisplayIcon){$candidates += (($p.DisplayIcon -replace ',\\d+$','').Trim('\"'))}; if($p.InstallLocation){$candidates += (Join-Path $p.InstallLocation 'DeepSeek Harness.exe')}; foreach($c in $candidates){ if(Test-Path -LiteralPath $c){ $v=$null; if($p.DisplayVersion){$v=[string]$p.DisplayVersion}; $rows += [pscustomobject]@{exe=[string]$c;version=$v}; break } } }",
    "$proc=@(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -eq 'DeepSeek Harness' })[0]",
    "$runningExe=$null; if($proc){ try { if($proc.Path){$runningExe=[string]$proc.Path} } catch {} }",
    "$cim=@(Get-CimInstance Win32_Process -Filter \"Name='DeepSeek Harness.exe'\" -ErrorAction SilentlyContinue | Sort-Object CreationDate -Descending | ForEach-Object { $_.ExecutablePath } | Where-Object { $_ -and (Test-Path -LiteralPath $_) })",
    "if($cim.Count -gt 0){$runningExe=[string]$cim[0]}",
    "$json=[pscustomobject]@{runningExe=$runningExe;items=@($rows)} | ConvertTo-Json -Depth 4 -Compress",
    "[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($json))",
  ].join('; ');
  const found = await new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true }, (error, stdout) => {
      if (error) return resolve(null);
      try {
        const json = Buffer.from(stdout.trim(), 'base64').toString('utf8');
        resolve(JSON.parse(json));
      } catch {
        resolve(null);
      }
    });
  });
  const value = found && typeof found === 'object'
    ? {
      runningExe: typeof found.runningExe === 'string' ? found.runningExe : null,
      items: (Array.isArray(found.items) ? found.items : (found.items ? [found.items] : []))
        .filter((entry) => entry && typeof entry.exe === 'string'),
    }
    : null;
  desktopInfoCache = { at: Date.now(), value };
  return value;
}

export async function findDesktopExe() {
  const explicit = process.env.DSH_DESKTOP_EXE;
  if (explicit && existsSync(explicit)) return explicit;
  const info = await queryDesktopInfo();
  if (info?.runningExe && existsSync(info.runningExe)) return info.runningExe;
  const registered = info?.items?.find((entry) => existsSync(entry.exe));
  if (registered) return registered.exe;
  const candidates = [
    'C:\\DeepSeekHarness\\DeepSeek Harness.exe',
    'C:\\DeepSeek Harness\\DeepSeek Harness.exe',
    join(homedir(), 'DeepSeekHarness', 'DeepSeek Harness.exe'),
    join(homedir(), 'DeepSeek Harness', 'DeepSeek Harness.exe'),
  ];
  for (const base of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]) {
    if (!base) continue;
    candidates.push(
      join(base, 'DeepSeek Harness', 'DeepSeek Harness.exe'),
      join(base, 'DeepSeekHarness', 'DeepSeek Harness.exe'),
    );
  }
  if (process.env.LOCALAPPDATA) {
    candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'));
    candidates.push(join(process.env.LOCALAPPDATA, 'Programs', 'DeepSeekHarness', 'DeepSeek Harness.exe'));
  }
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) return candidate;
  }
  return null;
}

export async function readVersionInfo(exe) {
  const escaped = exe.replace(/'/g, "''");
  const script = `$i=Get-Item -LiteralPath '${escaped}'; [pscustomobject]@{product=[string]$i.VersionInfo.ProductVersion;file=[string]$i.VersionInfo.FileVersion} | ConvertTo-Json -Compress`;
  return new Promise((resolve, reject) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else {
        try {
          const value = JSON.parse(stdout.trim());
          resolve({ product: String(value.product || ''), file: String(value.file || '') });
        } catch {
          reject(new Error('invalid desktop version metadata'));
        }
      }
    });
  });
}

export async function readProductVersion(exe) {
  const info = await readVersionInfo(exe);
  return info.product || info.file;
}

/**
 * Windows ProductVersion commonly strips a prerelease suffix (`0.2.2.0`),
 * while FileVersion keeps it (`0.2.2-rc.3`). Prefer an exact prerelease from
 * either field, then registry metadata, then a generic fallback.
 */
export function chooseDesktopVersion({ product, file, registered } = {}) {
  const values = [file, product, registered]
    .map((value) => normalizeDesktopVersion(value))
    .filter((value) => value && parse(value));
  const exact = values.find((value) => /-[0-9A-Za-z]/.test(value));
  return exact || values[0] || '';
}

export function normalizeDesktopVersion(value) {
  const text = String(value || '').trim();
  const match = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\.0+)?$/.exec(text);
  if (match) return match[1];
  const prefix = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(text);
  return prefix ? prefix[1] : text;
}

export async function readDesktopVersion(exe) {
  const info = await queryDesktopInfo();
  const normalizedExe = resolve(exe).toLowerCase();
  const registered = info?.items?.find((entry) => resolve(entry.exe).toLowerCase() === normalizedExe);
  let metadata = null;
  try {
    metadata = await readVersionInfo(exe);
  } catch {
    metadata = null;
  }
  const chosen = chooseDesktopVersion({
    product: metadata?.product,
    file: metadata?.file,
    registered: registered?.version,
  });
  if (chosen && parse(chosen)) return chosen;
  return normalizeDesktopVersion(metadata?.product || registered?.version);
}

const DESKTOP_INSTALLER_DIR = 'https://download.deepseek.com/dsh-desk/bin/win-x64/stable/';

/**
 * URL of the official installer for one Desktop release.
 *
 * The feed publishes installers under `/bin/win-x64/stable/`; the older
 * `/bin/win-x64/` path without the channel segment returns HTTP 404. Passing
 * the installer URL from the current feed as `template` keeps the rollback
 * package in the same directory as the release it belongs to.
 */
export function desktopInstallerUrl(version, template = '') {
  if (!version || !parse(version)) return null;
  const fileName = `deepseek-harness-${version}-win-x64.exe`;
  const source = String(template || '').trim();
  if (source) {
    try {
      const url = new URL(source);
      if (url.protocol === 'https:' && /\/win-x64\//i.test(url.pathname)) {
        url.pathname = url.pathname.replace(/[^/]*$/, fileName);
        url.search = '';
        url.hash = '';
        return url.toString();
      }
    } catch {
      // Fall back to the official stable path below.
    }
  }
  return `${DESKTOP_INSTALLER_DIR}${fileName}`;
}

function feedValue(value) {
  return String(value || '').trim().replace(/^['"]|['"]$/g, '');
}

export function parseDesktopFeed(text, feedUrl = DEFAULT_FEED) {
  const version = (text.match(/^version:\s*['"]?([^'"\r\n]+)['"]?/m) || [])[1];
  if (!version || !parse(version)) throw new Error('desktop feed has no valid version');
  const files = [];
  let current = null;
  let topSha512 = null;
  let pendingHash = null;
  for (const line of text.split(/\r?\n/)) {
    if (pendingHash) {
      const continued = /^(\s+)(\S.*?)\s*$/.exec(line);
      if (continued && continued[1].length > pendingHash.indent) {
        const value = feedValue(continued[2]);
        if (pendingHash.target === 'top') topSha512 = value;
        else pendingHash.target.sha512 = value;
        pendingHash = null;
        continue;
      }
      pendingHash = null;
    }

    const topHash = /^sha512:\s*(.*?)\s*$/.exec(line);
    if (topHash) {
      const value = feedValue(topHash[1]);
      if (value === '>-' || value === '>') pendingHash = { target: 'top', indent: 0 };
      else topSha512 = value;
      continue;
    }

    const start = /^\s*-\s*url:\s*(.*?)\s*$/.exec(line);
    if (start) {
      const value = feedValue(start[1]);
      current = { url: value === '>-' || value === '>' ? '' : value, sha512: null, block: value === '>-' || value === '>' };
      files.push(current);
      continue;
    }
    if (!current) continue;
    if (current.block && !current.url && /^\s{2,}(\S+)\s*$/.test(line)) {
      current.url = feedValue(line);
      current.block = false;
      continue;
    }
    const hash = /^(\s+)sha512:\s*(.*?)\s*$/.exec(line);
    if (hash) {
      const value = feedValue(hash[2]);
      if (value === '>-' || value === '>') pendingHash = { target: current, indent: hash[1].length };
      else current.sha512 = value;
    }
  }
  const installer = files.find((entry) => /\.exe(?:$|\?)/i.test(entry.url) && !/\.blockmap/i.test(entry.url));
  const installerUrl = installer?.url ? new URL(installer.url, feedUrl).toString() : null;
  const sha512 = installer?.sha512 || topSha512;
  if (installerUrl && !sha512) throw new Error('desktop feed has no sha512 for the installer');
  return {
    version: feedValue(version),
    installerUrl,
    sha512,
  };
}

export async function checkDesktop({
  feedUrl,
  currentVersion,
  targetCore,
  channel,
  allowChannelChange = false,
} = {}) {
  const currentChannel = channelForVersion(currentVersion);
  const activeChannel = channel || currentChannel || 'nightly';
  if (channel && currentChannel && channel !== currentChannel && !allowChannelChange) {
    throw new Error(`拒绝跨渠道更新：当前为 ${currentChannel}，请求渠道为 ${channel}`);
  }
  const effectiveFeed = feedUrl || feedForChannel(activeChannel);
  if (!effectiveFeed) {
    return {
      current: currentVersion || null,
      version: currentVersion || null,
      update: false,
      installerUrl: null,
      sha512: null,
      channel: activeChannel,
      feedUnavailable: true,
      reason: `官方 ${activeChannel} 渠道 feed 尚未提供，已拒绝跨渠道更新`,
    };
  }
  let parsedFeed;
  try {
    parsedFeed = new URL(effectiveFeed);
  } catch {
    throw new Error(`desktop feed URL 无效：${effectiveFeed}`);
  }
  if (parsedFeed.protocol !== 'https:') throw new Error('desktop feed 必须使用 HTTPS');
  const response = await fetch(effectiveFeed, { signal: AbortSignal.timeout(20000), headers: { 'user-agent': PLUGIN_USER_AGENT } });
  if (!response.ok) throw new Error(`desktop feed HTTP ${response.status}`);
  const text = await response.text();
  const feed = parseDesktopFeed(text, effectiveFeed);
  const version = feed.version;
  const feedChannel = channelForVersion(version);
  if (currentChannel && feedChannel && feedChannel !== currentChannel && !allowChannelChange) {
    throw new Error(`拒绝跨渠道更新：当前为 ${currentChannel}，feed 返回 ${feedChannel}`);
  }
  if (targetCore && parse(targetCore) && compare(version, targetCore) < 0) {
    throw new Error(`desktop feed version ${version} is older than requested ${targetCore}`);
  }
  const current = currentVersion || null;
  const update = !current || compare(version, current) > 0;
  return {
    current,
    version,
    update,
    installerUrl: feed.installerUrl,
    sha512: feed.sha512,
    channel: activeChannel,
    feedUnavailable: false,
  };
}

export function defaultPaths(config = {}) {
  const home = config.home || process.env.DSH_HOME || join(homedir(), '.dsh');
  const profileName = config.profile || 'desktop';
  return {
    home,
    profileName,
    profileDir: join(home, 'profiles', profileName),
    updatesDir: join(home, 'updates', 'dsh-update-plugin'),
  };
}

export const DEFAULT_DESKTOP_FEED = DEFAULT_FEED;
export const DEFAULT_NPM_REGISTRY = DEFAULT_REGISTRY;
