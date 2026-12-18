import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  channelForVersion,
  checkDesktop,
  chooseDesktopVersion,
  compat,
  COMPAT_SOURCES,
  createPluginPlan,
  desktopInstallerUrl,
  feedForChannel,
  normalizeDesktopVersion,
  parseDesktopFeed,
  readDesktopVersion,
  resolvePluginVersions,
  updateSourceOf,
} from '../plugin/lib/plan.mjs';
import { listHistory, readIgnored, setIgnored } from '../plugin/lib/store.mjs';

const plugin = (version, range) => ({ version, manifest: { engines: { dsh: range } } });

test('plugin plan: a newer version without a compatibility contract is kept for staging', () => {
  const plan = createPluginPlan(
    { 'dsh-a': '2.3.6' },
    new Map([['dsh-a', { version: '2.3.6' }]]),
    new Map([['dsh-a', [{ version: '2.3.9', manifest: {} }]]]),
    '0.2.2-rc.2',
    new Set(['dsh-a']),
  );
  assert.equal(plan.updates, 0);
  assert.equal(plan.items[0].action, 'keep');
  assert.equal(plan.items[0].reason, 'unverified-compatibility');
  assert.equal(plan.items[0].candidateVersion, '2.3.9');
  assert.equal(plan.unverifiedTargets.length, 1);
});

test('plugin plan: updates only plugins to the highest version compatible with the target core', () => {
  const plan = createPluginPlan(
    { 'dsh-a': '1.0.0', 'dsh-b': '1.0.0' },
    new Map([['dsh-a', { version: '1.0.0' }], ['dsh-b', { version: '1.0.0' }]]),
    new Map([
      ['dsh-a', [plugin('1.0.0', '>=0.2.0'), plugin('1.1.0', '>=0.2.0'), plugin('2.0.0', '>=0.3.0')]],
      ['dsh-b', [plugin('1.0.0', '>=0.2.0')]],
    ]),
    '0.2.2-rc.1',
  );
  assert.equal(plan.updates, 1);
  const updated = plan.items.find((item) => item.name === 'dsh-a');
  assert.equal(updated.action, 'update');
  assert.equal(updated.from, '1.0.0');
  assert.equal(updated.to, '1.1.0');
  assert.equal(updated.source, 'registry');
  assert.equal(plan.items.find((item) => item.name === 'dsh-b').action, 'keep');
});

test('plugin plan: an unknown-contract candidate at the installed version is not a warning', () => {
  const plan = createPluginPlan(
    { 'dsh-a': '1.0.0' },
    new Map([['dsh-a', { version: '1.0.0' }]]),
    new Map([['dsh-a', [{ version: '1.0.0', manifest: {} }]]]),
    '0.2.2-rc.2',
    new Set(['dsh-a']),
  );
  assert.equal(plan.items[0].reason, 'already-current');
  assert.equal(plan.unverifiedTargets.length, 0);
});

test('plugin plan: keeps the installed plugin when only an incompatible newer version exists', () => {
  const plan = createPluginPlan(
    { 'dsh-a': '1.0.0' },
    new Map([['dsh-a', { version: '1.0.0' }]]),
    new Map([['dsh-a', [plugin('1.0.0', '>=0.2.0'), plugin('2.0.0', '>=0.3.0')]]]),
    '0.2.2-rc.1',
  );
  assert.equal(plan.updates, 0);
  assert.equal(plan.disables, 0);
  assert.equal(plan.items[0].action, 'keep');
  assert.equal(plan.items[0].to, null);
});

test('plugin plan: leaves framework and non-registry dependencies untouched', () => {
  const plan = createPluginPlan(
    { '@deepseek-ai/cordis': '4.0.5', 'dsh-git': 'git+https://example.test/repo.git', 'dsh-a': '1.0.0' },
    new Map([['@deepseek-ai/cordis', { version: '4.0.5' }], ['dsh-git', { version: '1.0.0' }], ['dsh-a', { version: '1.0.0' }]]),
    new Map([['dsh-a', [plugin('1.1.0', '>=0.2.0')]]]),
    '0.2.2-rc.1',
    new Set(['dsh-a']),
  );
  assert.equal(plan.items.find((item) => item.name === '@deepseek-ai/cordis').reason, 'non-plugin-dependency');
  assert.equal(plan.items.find((item) => item.name === 'dsh-git').reason, 'non-registry-source');
  assert.equal(plan.items.find((item) => item.name === 'dsh-a').action, 'update');
});

test('plugin plan: keeps the installed version when the best version is ignored', () => {
  const available = new Map([['dsh-a', [plugin('1.1.0', '>=0.2.0'), plugin('1.2.0', '>=0.2.0')]]]);
  const ignored = new Map([['dsh-a', '1.2.0']]);
  const plan = createPluginPlan(
    { 'dsh-a': '1.0.0' },
    new Map([['dsh-a', { version: '1.0.0' }]]),
    available,
    '0.2.2-rc.1',
    new Set(['dsh-a']),
    { ignored },
  );
  assert.equal(plan.updates, 0);
  assert.equal(plan.items[0].reason, 'ignored-version');
});

test('plugin plan: refuses a same-name package from a different repository', () => {
  const candidate = plugin('1.1.0', '>=0.2.0');
  candidate.repository = 'https://github.com/evil/fake-plugin.git';
  const plan = createPluginPlan(
    { 'dsh-a': '1.0.0' },
    new Map([['dsh-a', { version: '1.0.0', repository: 'https://github.com/good/real-plugin' }]]),
    new Map([['dsh-a', [candidate]]]),
    '0.2.2-rc.1',
    new Set(['dsh-a']),
  );
  assert.equal(plan.updates, 0);
  assert.equal(plan.items[0].reason, 'repository-mismatch');
});

test('plugin plan: updates a GitHub source to a compatible release tag', () => {
  const plan = createPluginPlan(
    { 'dsh-g': 'git+https://github.com/owner/plugin.git' },
    new Map([['dsh-g', { version: '1.0.0', repository: 'https://github.com/owner/plugin' }]]),
    new Map(),
    '0.2.2-rc.1',
    new Set(['dsh-g']),
    {
      github: new Map([['dsh-g', {
        versions: [{ version: '1.1.0', ref: 'v1.1.0', manifest: { engines: { dsh: '>=0.2.0' } } }],
      }]]),
    },
  );
  assert.equal(plan.updates, 1);
  assert.equal(plan.items[0].to, 'git+https://github.com/owner/plugin.git#v1.1.0');
  assert.equal(plan.items[0].version, '1.1.0');
  assert.equal(plan.items[0].source, 'github');
});

test('plugin plan: workspace peers retain source compatibility semantics', () => {
  const state = compat({
    peerDependencies: { '@deepseek-ai/dsh': 'workspace:^' },
  }, '0.2.2-rc.1');
  assert.equal(state.status, 'ok');
  assert.equal(state.range, 'workspace:^');
});

test('self-update: the plugin declares a contract so it can update itself', async () => {
  // Without engines.dsh or peer ranges, compat() reports "no-version-contract",
  // every candidate is unverified, and the conservative plan refuses to update —
  // so a plugin with no declared contract can never update itself from a registry.
  const { readFileSync } = await import('node:fs');
  const manifest = JSON.parse(readFileSync(
    new URL('../plugin/package.json', import.meta.url), 'utf8',
  ));
  const state = compat(manifest, '0.2.2-rc.5');
  assert.equal(state.status, 'ok', `expected a usable contract, got ${state.status}: ${state.reason}`);
  assert.equal(state.source, COMPAT_SOURCES.engines);

  // With the contract in place, a newer release is offered.
  const plan = createPluginPlan(
    { 'dsh-update-core-plugin': manifest.version },
    new Map([['dsh-update-core-plugin', manifest]]),
    new Map([['dsh-update-core-plugin', [
      { version: manifest.version, deprecated: false, manifest },
      { version: '99.0.0', deprecated: false, manifest: { ...manifest, version: '99.0.0' } },
    ]]]),
    '0.2.2-rc.5',
    new Set(['dsh-update-core-plugin']),
  );
  assert.equal(plan.items[0].action, 'update');
  assert.equal(plan.items[0].version, '99.0.0');
});

test('self-update: a name-installed plugin resolves newer versions from the registry', () => {
  // The install target of a registry item is a bare version. `version` must be
  // reported too, because the helper reads `version` while the UI reads `to`;
  // a missing one silently broke the row that the page renders.
  const plan = createPluginPlan(
    { 'dsh-update-core-plugin': '0.3.26' },
    new Map([['dsh-update-core-plugin', {
      name: 'dsh-update-core-plugin',
      version: '0.3.26',
      engines: { dsh: '>=0.2.0' },
    }]]),
    new Map([['dsh-update-core-plugin', [
      { version: '0.3.26', deprecated: false, manifest: { engines: { dsh: '>=0.2.0' } } },
      { version: '0.3.27', deprecated: false, manifest: { engines: { dsh: '>=0.2.0' } } },
      { version: '0.3.90', deprecated: true, manifest: { engines: { dsh: '>=0.2.0' } } },
    ]]]),
    '0.2.2-rc.5',
    new Set(['dsh-update-core-plugin']),
  );
  const item = plan.items[0];
  assert.equal(item.action, 'update');
  assert.equal(item.source, 'registry');
  assert.equal(item.to, '0.3.27');
  assert.equal(item.version, '0.3.27', 'the resolved version must be reported, not only the target');
});

test('self-update: a file: install resolves its updates from the declared repository', () => {
  // A checkout install records no release channel, so the manifest's repository
  // is the only thing that can point at the releases. This is what lets a
  // plugin installed from a local directory update itself.
  const manifest = {
    name: 'dsh-update-core-plugin',
    version: '0.3.23',
    repository: {
      type: 'git',
      url: 'git+https://github.com/CJJ18316877669/dsh-update-core.git',
      directory: 'plugin',
    },
  };
  const source = updateSourceOf(manifest, 'file:C:/Users/x/source/dsh-update-core-plugin-0.3.23');
  assert.equal(source.repo, 'cjj18316877669/dsh-update-core');
  assert.equal(source.directory, 'plugin');

  // A Git spec names the repository directly and needs no manifest.
  assert.equal(updateSourceOf(null, 'git+https://github.com/o/r.git').repo, 'o/r');
  assert.equal(updateSourceOf({ repository: 'https://github.com/o/r' }, 'file:C:/x').repo, 'o/r');

  // Nothing to go on: report no source rather than guessing.
  assert.equal(updateSourceOf({ name: 'p' }, 'file:C:/x'), null);
  assert.equal(updateSourceOf(null, 'file:C:/x'), null);
});

test('self-update: the subdirectory is part of the identity, not just the repo', () => {
  // The repository root is the library and declares no bundle; the plugin lives
  // under plugin/. Reading the root manifest would never match the package name.
  const root = { name: 'dsh-update-core', version: '0.3.23' };
  const nested = {
    name: 'dsh-update-core-plugin',
    version: '0.3.23',
    repository: { url: 'https://github.com/CJJ18316877669/dsh-update-core', directory: 'plugin' },
  };
  assert.equal(updateSourceOf(root, 'file:C:/x'), null, 'the library must not offer itself as a plugin update');
  assert.equal(updateSourceOf(nested, 'file:C:/x').directory, 'plugin');
});

test('self-update: a local file: install is not offered an in-place update', () => {
  // A `file:` spec is a filesystem path. Appending `#<ref>` to one produces
  // `file:.../dir#v0.3.24`, which pnpm rejects, so offering the update would fail
  // mid-run with a spec the helper cannot install. A local copy is replaced by
  // reinstalling, and the plan says so instead.
  const plan = createPluginPlan(
    { 'dsh-self': 'file:C:/Users/x/source/dsh-update-core-plugin-0.3.23' },
    new Map([['dsh-self', { version: '0.3.23', engines: { dsh: '>=0.2.0' } }]]),
    new Map(),
    '0.2.2-rc.5',
    new Set(['dsh-self']),
    {
      github: new Map([['dsh-self', {
        versions: [{ version: '0.3.24', ref: 'v0.3.24', manifest: { engines: { dsh: '>=0.2.0' } } }],
      }]]),
    },
  );
  const item = plan.items[0];
  assert.equal(item.action, 'keep');
  assert.equal(item.reason, 'local-source-manual-update');
  assert.equal(item.to, null);
  // The newer release is still reported so the page can tell the user one exists.
  assert.equal(item.candidateVersion, '0.3.24');
});

test('self-update: link: installs are treated the same as file:', () => {
  const plan = createPluginPlan(
    { 'dsh-link': 'link:C:/Users/x/source/dsh-wrap' },
    new Map([['dsh-link', { version: '1.0.0', engines: { dsh: '>=0.2.0' } }]]),
    new Map(),
    '0.2.2-rc.5',
    new Set(['dsh-link']),
    {
      github: new Map([['dsh-link', {
        versions: [{ version: '1.1.0', ref: 'v1.1.0', manifest: { engines: { dsh: '>=0.2.0' } } }],
      }]]),
    },
  );
  assert.equal(plan.items[0].reason, 'local-source-manual-update');
});

test('self-update: a release asset that names another package is never offered', () => {
  // The repository ships a library and a plugin. A plugin installed from the
  // LIBRARY's asset cannot be upgraded by rewriting that URL — it would download
  // a different package — and appending `#ref` to a tarball URL is meaningless.
  const libraryAsset = 'https://github.com/CJJ18316877669/dsh-update-core/releases/download'
    + '/v0.3.29/dsh-update-core-0.3.29.tgz';
  const plan = createPluginPlan(
    { 'dsh-update-core-plugin': libraryAsset },
    new Map([['dsh-update-core-plugin', {
      version: '0.3.29',
      repository: { url: 'https://github.com/CJJ18316877669/dsh-update-core', directory: 'plugin' },
      engines: { dsh: '>=0.2.0' },
    }]]),
    new Map(),
    '0.2.2-rc.5',
    new Set(['dsh-update-core-plugin']),
    {
      github: new Map([['dsh-update-core-plugin', {
        versions: [{
          version: '0.3.30',
          ref: 'v0.3.30',
          manifest: { engines: { dsh: '>=0.2.0' } },
        }],
      }]]),
    },
  );
  const item = plan.items[0];
  assert.equal(item.action, 'keep');
  assert.equal(item.reason, 'release-asset-mismatch');
  assert.equal(item.to, null, 'no target may be produced from another package asset');
});

test('self-update: an unreadable installed version is not reported as up to date', () => {
  // `from` used to fall back to an empty string, which made every comparison
  // false and surfaced "already-current" — telling the user they were current
  // while the installed version was simply unknown.
  const plan = createPluginPlan(
    { 'dsh-x': '^1.0.0' },
    new Map(),
    new Map([['dsh-x', [{ version: '1.5.0', manifest: { engines: { dsh: '>=0.2.0' } } }]]]),
    '0.2.2-rc.5',
    new Set(['dsh-x']),
  );
  const item = plan.items[0];
  assert.equal(item.action, 'keep');
  assert.equal(item.reason, 'unknown-installed-version');
  assert.notEqual(item.reason, 'already-current');
  assert.equal(item.from, '^1.0.0');
});

test('plugin plan: a malformed author field never blocks a core update', () => {
  // Only the host-enforced contract can make an installed plugin genuinely
  // incompatible. A typo in dsh.* used to be reported as "incompatible with the
  // target core" and lock every core update out.
  const typo = createPluginPlan(
    { 'dsh-y': '1.0.0' },
    new Map([['dsh-y', { version: '1.0.0', dsh: { compatibility: { dsh: 'workspace:^' } } }]]),
    new Map(),
    '0.2.2-rc.5',
    new Set(['dsh-y']),
  );
  assert.equal(typo.blockers.length, 0);
  assert.equal(typo.items[0].installedCompatibility, 'invalid');

  // The enforced sources still block, so real incompatibilities are not lost.
  const enforced = createPluginPlan(
    { 'dsh-z': '1.0.0' },
    new Map([['dsh-z', { version: '1.0.0', peerDependencies: { '@deepseek-ai/dsh': '>=9.0.0' } }]]),
    new Map(),
    '0.2.2-rc.5',
    new Set(['dsh-z']),
  );
  assert.equal(enforced.blockers.length, 1);
  assert.equal(enforced.blockers[0].status, 'incompatible');

  const malformedEnforced = createPluginPlan(
    { 'dsh-w': '1.0.0' },
    new Map([['dsh-w', { version: '1.0.0', engines: { dsh: 'not-a-range' } }]]),
    new Map(),
    '0.2.2-rc.5',
    new Set(['dsh-w']),
  );
  assert.equal(malformedEnforced.blockers.length, 1);
  assert.equal(malformedEnforced.blockers[0].status, 'invalid');
});

test('self-update: pinning a Git ref preserves every other fragment parameter', () => {
  const spec = 'git+https://github.com/o/r.git#abc1234def&path:plugin&foo:bar';
  const plan = createPluginPlan(
    { 'dsh-g': spec },
    new Map([['dsh-g', { version: '1.0.0', engines: { dsh: '>=0.2.0' } }]]),
    new Map(),
    '0.2.2-rc.5',
    new Set(['dsh-g']),
    {
      github: new Map([['dsh-g', {
        versions: [{ version: '1.1.0', ref: 'v1.1.0', manifest: { engines: { dsh: '>=0.2.0' } } }],
      }]]),
    },
  );
  const to = plan.items[0].to;
  assert.match(to, /#v1\.1\.0/);
  assert.match(to, /&path:plugin/);
  assert.match(to, /&foo:bar/, 'unknown fragment parameters must survive');
  assert.doesNotMatch(to, /abc1234def/);
});

test('self-update: a release tarball install updates to the next release asset', () => {
  // pnpm ignores `&path:` for Git specs, so a monorepo plugin cannot be installed
  // from a Git URL. Its GitHub release asset is the working self-update channel:
  // only the tag segment and the file name carry the version.
  const asset = 'https://github.com/CJJ18316877669/dsh-update-core/releases/download'
    + '/v0.3.25/dsh-update-core-plugin-0.3.25.tgz';
  const manifest = {
    name: 'dsh-update-core-plugin',
    version: '0.3.25',
    repository: { url: 'https://github.com/CJJ18316877669/dsh-update-core', directory: 'plugin' },
    engines: { dsh: '>=0.2.0' },
  };

  // The repository is derived from the asset URL, which names it directly.
  assert.equal(updateSourceOf(manifest, asset).repo, 'cjj18316877669/dsh-update-core');

  const plan = createPluginPlan(
    { 'dsh-update-core-plugin': asset },
    new Map([['dsh-update-core-plugin', manifest]]),
    new Map(),
    '0.2.2-rc.5',
    new Set(['dsh-update-core-plugin']),
    {
      github: new Map([['dsh-update-core-plugin', {
        versions: [{
          version: '0.3.26',
          ref: 'v0.3.26',
          manifest: { name: 'dsh-update-core-plugin', engines: { dsh: '>=0.2.0' } },
        }],
      }]]),
    },
  );
  const item = plan.items[0];
  assert.equal(item.action, 'update');
  assert.equal(
    item.to,
    'https://github.com/CJJ18316877669/dsh-update-core/releases/download'
      + '/v0.3.26/dsh-update-core-plugin-0.3.26.tgz',
  );
});

test('self-update: a tarball that is not this package is never used as a target', () => {
  // A different package in the same release must not be installed under this
  // package's name, so the rewrite is refused and the Git path is not taken either.
  const other = 'https://github.com/CJJ18316877669/dsh-update-core/releases/download'
    + '/v0.3.25/dsh-update-core-0.3.25.tgz';
  const plan = createPluginPlan(
    { 'dsh-update-core-plugin': other },
    new Map([['dsh-update-core-plugin', {
      version: '0.3.25',
      repository: { url: 'https://github.com/CJJ18316877669/dsh-update-core', directory: 'plugin' },
      engines: { dsh: '>=0.2.0' },
    }]]),
    new Map(),
    '0.2.2-rc.5',
    new Set(['dsh-update-core-plugin']),
    {
      github: new Map([['dsh-update-core-plugin', {
        versions: [{ version: '0.3.26', ref: 'v0.3.26', manifest: { engines: { dsh: '>=0.2.0' } } }],
      }]]),
    },
  );
  if (plan.items[0].action === 'update') {
    assert.doesNotMatch(String(plan.items[0].to), /dsh-update-core-0\.3\.26\.tgz/);
  }
});

test('self-update: a Git install in a monorepo keeps its package directory', () => {
  // pnpm reads `<url>#<ref>&path:<dir>`. Rebuilding the spec from its base and
  // the new ref would drop `path:` and install the repository root — here that
  // is the library, not the plugin.
  const spec = 'git+https://github.com/CJJ18316877669/dsh-update-core.git'
    + '#3849cf1082b8e49ca79b6e9cfec0c3a57a7e2e11&path:plugin';
  const plan = createPluginPlan(
    { 'dsh-update-core-plugin': spec },
    new Map([['dsh-update-core-plugin', {
      version: '0.3.24',
      repository: { url: 'https://github.com/CJJ18316877669/dsh-update-core', directory: 'plugin' },
      engines: { dsh: '>=0.2.0' },
    }]]),
    new Map(),
    '0.2.2-rc.5',
    new Set(['dsh-update-core-plugin']),
    {
      github: new Map([['dsh-update-core-plugin', {
        versions: [{
          version: '0.3.25',
          ref: 'v0.3.25',
          manifest: { name: 'dsh-update-core-plugin', engines: { dsh: '>=0.2.0' } },
        }],
      }]]),
    },
  );
  const item = plan.items[0];
  assert.equal(item.action, 'update');
  assert.match(item.to, /#v0\.3\.25/);
  assert.match(item.to, /&path:plugin/, 'the package directory must survive the ref change');
  // The ref comes before the fragment parameters, as pnpm expects.
  assert.ok(item.to.indexOf('#v0.3.25') < item.to.indexOf('&path:plugin'));
});

test('self-update: a Git spec without a package directory is pinned as before', () => {
  const plan = createPluginPlan(
    { 'dsh-g': 'git+https://github.com/o/r.git#abc123' },
    new Map([['dsh-g', { version: '1.0.0', engines: { dsh: '>=0.2.0' } }]]),
    new Map(),
    '0.2.2-rc.5',
    new Set(['dsh-g']),
    {
      github: new Map([['dsh-g', {
        versions: [{ version: '1.1.0', ref: 'v1.1.0', manifest: { engines: { dsh: '>=0.2.0' } } }],
      }]]),
    },
  );
  assert.equal(plan.items[0].to, 'git+https://github.com/o/r.git#v1.1.0');
});

test('self-update: a file: item with no reachable repository stays non-registry', () => {
  const plan = createPluginPlan(
    { 'dsh-local': 'file:C:/Users/x/local' },
    new Map([['dsh-local', { version: '1.0.0' }]]),
    new Map(),
    '0.2.2-rc.5',
    new Set(['dsh-local']),
  );
  assert.equal(plan.items[0].action, 'keep');
  assert.equal(plan.items[0].reason, 'non-registry-source');
});

test('plugin plan: the host-visible contract is reported and never widened by author fields', () => {
  // dsh itself enforces engines.dsh alone, so an author's own map must not
  // rescue a range the running host would reject.
  const engines = compat({
    engines: { dsh: '>=0.3.0' },
    dsh: { compatibility: { dshReleases: { '0.2.2-rc.5': 'compatible' } } },
  }, '0.2.2-rc.5');
  assert.equal(engines.status, 'incompatible');
  assert.equal(engines.source, COMPAT_SOURCES.engines);

  const peers = compat({
    peerDependencies: { '@deepseek-ai/dsh-session': '>=0.3.0' },
    dsh: { compatibility: { dshReleases: { '0.2.2-rc.5': 'compatible' } } },
  }, '0.2.2-rc.5');
  assert.equal(peers.status, 'incompatible');
  assert.equal(peers.source, COMPAT_SOURCES.peers);
});

test('plugin plan: falls back to a nested dsh.engines.dsh range when the host sees no contract', () => {
  // dsh-boot-animation declares its range in dsh.engines.dsh, which neither the
  // host nor the previous version of this gate read.
  const manifest = { dsh: { engines: { dsh: '>=0.1.5-rc.1' } } };
  const state = compat(manifest, '0.2.2-rc.5');
  assert.equal(state.status, 'ok');
  assert.equal(state.source, COMPAT_SOURCES.nestedEngines);
  assert.equal(compat({ dsh: { engines: { dsh: '>=0.3.0' } } }, '0.2.2-rc.5').status, 'incompatible');
  assert.equal(compat({ dsh: { engines: { dsh: 'workspace:^' } } }, '0.2.2-rc.5').status, 'invalid');
});

test('plugin plan: an unverified candidate becomes a real verdict from a declared release map', () => {
  // dsh-context publishes dsh.compatibility.dshReleases with open-ended keys.
  const declared = {
    dsh: { compatibility: { dshReleases: { '0.2.2-rc.1+': 'compatible' } } },
  };
  assert.equal(compat(declared, '0.2.2-rc.5').status, 'ok');
  assert.equal(compat(declared, '0.2.2-rc.5').source, COMPAT_SOURCES.declared);
  assert.equal(compat(declared, '0.2.3-alpha.4').status, 'ok');

  // A release the map does not list stays unknown, and the plan keeps it.
  const plan = createPluginPlan(
    { 'dsh-a': '1.0.0' },
    new Map([['dsh-a', { version: '1.0.0', ...declared }]]),
    new Map([['dsh-a', [{ version: '1.1.0', manifest: { dsh: { compatibility: { dshReleases: { '0.2.2-rc.1+': 'compatible' } } } } }]]]),
    '0.2.2-rc.5',
    new Set(['dsh-a']),
  );
  assert.equal(plan.updates, 1);
  assert.equal(plan.items[0].reason, 'compatible-newer-version');
  assert.equal(plan.items[0].installedCompatibility, 'ok');
  assert.equal(plan.unverifiedTargets.length, 0);
});

test('plugin plan: a declared release map can narrow a candidate but never silently allow one', () => {
  const blocked = compat({ dsh: { compatibility: { dshReleases: { '0.2.2-rc.5': 'incompatible' } } } }, '0.2.2-rc.5');
  assert.equal(blocked.status, 'incompatible');
  assert.equal(blocked.reason, 'declared-incompatible');

  // Unrecognised values or malformed keys carry no verdict.
  assert.equal(compat({ dsh: { compatibility: { dshReleases: { '0.2.2-rc.5': 'probably' } } } }, '0.2.2-rc.5').status, 'unknown');
  assert.equal(compat({ dsh: { compatibility: { dshReleases: { 'nope': 'compatible' } } } }, '0.2.2-rc.5').status, 'unknown');
});

test('plugin plan: a declared contract can add a block but never removes one the host enforces', () => {
  // Open-ended keys are the author's own claim about later releases, so a
  // target the map covers still resolves. This never widens core-update
  // gating: an `unknown` plugin is already not a blocker, and a plugin the
  // host rejects keeps its host verdict.
  const open = createPluginPlan(
    { 'dsh-a': '1.0.0' },
    new Map([['dsh-a', {
      version: '1.0.0',
      dsh: { compatibility: { dshReleases: { '0.2.2-rc.1+': 'compatible' } } },
    }]]),
    new Map([['dsh-a', []]]),
    '0.3.0',
  );
  assert.equal(open.blockers.length, 0);

  // A declaration that marks the target as incompatible does produce a block.
  const declared = createPluginPlan(
    { 'dsh-a': '1.0.0' },
    new Map([['dsh-a', {
      version: '1.0.0',
      dsh: { compatibility: { dshReleases: { '0.3.0': 'incompatible' } } },
    }]]),
    new Map([['dsh-a', []]]),
    '0.3.0',
  );
  assert.equal(declared.blockers.length, 1);
  assert.equal(declared.blockers[0].status, 'incompatible');

  // The host's own verdict always wins over a conflicting declaration.
  const enforced = createPluginPlan(
    { 'dsh-a': '1.0.0' },
    new Map([['dsh-a', {
      version: '1.0.0',
      engines: { dsh: '>=0.3.0' },
      dsh: { compatibility: { dshReleases: { '0.3.0': 'compatible' } } },
    }]]),
    new Map([['dsh-a', []]]),
    '0.2.2-rc.5',
  );
  assert.equal(enforced.blockers.length, 1);
  assert.equal(enforced.items[0].installedCompatibility, 'incompatible');
});

test('desktop feed: accepts the folded URL and sha512 blocks used by the official feed', () => {
  const feed = parseDesktopFeed([
    'version: 0.2.2-rc.2',
    'files:',
    '  - url: >-',
    '      https://download.deepseek.com/dsh-desk/bin/win-x64/deepseek-harness-0.2.2-rc.2-win-x64.exe',
    '    sha512: >-',
    '      ZmlsZS1oYXNoLXZhbHVl',
    '    size: 299659528',
    'path: >-',
    '  https://download.deepseek.com/dsh-desk/bin/win-x64/deepseek-harness-0.2.2-rc.2-win-x64.exe',
    'sha512: >-',
    '  ZmlsZS1oYXNoLXZhbHVl',
  ].join('\n'), 'https://download.deepseek.com/dsh-desk/feeds/win-x64/nightly.yml');
  assert.equal(feed.installerUrl, 'https://download.deepseek.com/dsh-desk/bin/win-x64/deepseek-harness-0.2.2-rc.2-win-x64.exe');
  assert.equal(feed.sha512, 'ZmlsZS1oYXNoLXZhbHVl');
});

test('desktop installer URL follows the official versioned path', () => {
  assert.equal(
    desktopInstallerUrl('0.2.2-rc.1'),
    'https://download.deepseek.com/dsh-desk/bin/win-x64/stable/deepseek-harness-0.2.2-rc.1-win-x64.exe',
  );
  // The feed's own URL carries the channel directory; the rollback package
  // must stay in that same directory instead of the legacy path that 404s.
  assert.equal(
    desktopInstallerUrl(
      '0.3.0-rc.2',
      'https://download.deepseek.com/dsh-desk/bin/win-x64/stable/deepseek-harness-0.3.0-rc.4-win-x64.exe',
    ),
    'https://download.deepseek.com/dsh-desk/bin/win-x64/stable/deepseek-harness-0.3.0-rc.2-win-x64.exe',
  );
  assert.equal(desktopInstallerUrl('not-a-version'), null);
});

test('desktop channel: prerelease is nightly, stable never falls back to nightly', async () => {
  assert.equal(channelForVersion('0.2.2-rc.1'), 'nightly');
  assert.equal(channelForVersion('0.2.2'), 'stable');
  assert.equal(feedForChannel('stable'), null);
  const stable = await checkDesktop({ currentVersion: '0.2.2', targetCore: '0.2.2' });
  assert.equal(stable.channel, 'stable');
  assert.equal(stable.update, false);
  assert.equal(stable.feedUnavailable, true);
  await assert.rejects(
    checkDesktop({ currentVersion: '0.2.2-rc.1', channel: 'stable' }),
    /拒绝跨渠道更新/,
  );
});

test('plugin plan: source check failures keep a compatible installed version and remain visible', () => {
  const plan = createPluginPlan(
    { 'dsh-a': '1.0.0' },
    new Map([['dsh-a', { version: '1.0.0', engines: { dsh: '>=0.2.0' } }]]),
    new Map(),
    '0.2.2-rc.1',
    new Set(['dsh-a']),
    { sourceErrors: new Map([['dsh-a', 'offline']]) },
  );
  assert.equal(plan.items[0].action, 'keep');
  assert.equal(plan.items[0].reason, 'source-check-failed');
  assert.equal(plan.items[0].sourceError, 'offline');
  assert.equal(plan.sourceWarnings.length, 1);
  assert.equal(plan.blockers.length, 0);
});

test('plugin plan: an incompatible installed plugin blocks unsafe core updates', () => {
  const plan = createPluginPlan(
    { 'dsh-a': '1.0.0' },
    new Map([['dsh-a', { version: '1.0.0', engines: { dsh: '<0.2.0' } }]]),
    new Map([['dsh-a', []]]),
    '0.3.0',
  );
  assert.equal(plan.blockers.length, 1);
  assert.equal(plan.blockers[0].name, 'dsh-a');
  assert.equal(plan.blockers[0].status, 'incompatible');
  assert.equal(plan.items[0].installedCompatibility, 'incompatible');
});

test('plugin plan: registry failure is surfaced per plugin instead of becoming a silent empty catalog', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('offline'); };
  try {
    const errors = new Map();
    const available = await resolvePluginVersions(['dsh-a'], 'https://registry.npmjs.org', errors);
    assert.deepEqual(available.get('dsh-a'), []);
    assert.match(errors.get('dsh-a'), /offline/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('plugin plan: insecure or credential-bearing registries are rejected', async () => {
  await assert.rejects(
    resolvePluginVersions(['dsh-a'], 'http://registry.example.com'),
    /registry 必须使用 HTTPS/,
  );
  await assert.rejects(
    resolvePluginVersions(['dsh-a'], 'https://user:secret@registry.example.com'),
    /不能包含凭据/,
  );
});

test('desktop feed: resolves relative installer URL and requires sha512', () => {
  const feed = parseDesktopFeed([
    'version: 0.2.2-rc.1',
    'files:',
    '  - url: deepseek-harness-0.2.2-rc.1-win-x64.exe.blockmap',
    '    sha512: blockmap-hash',
    '  - url: deepseek-harness-0.2.2-rc.1-win-x64.exe',
    '    sha512: installer-hash',
  ].join('\n'), 'https://download.deepseek.com/dsh-desk/feeds/win-x64/nightly.yml');
  assert.equal(feed.version, '0.2.2-rc.1');
  assert.equal(feed.installerUrl, 'https://download.deepseek.com/dsh-desk/feeds/win-x64/deepseek-harness-0.2.2-rc.1-win-x64.exe');
  assert.equal(feed.sha512, 'installer-hash');
  assert.throws(
    () => parseDesktopFeed('version: 0.2.2\nfiles:\n  - url: app.exe\n', 'https://download.deepseek.com/nightly.yml'),
    /no sha512/,
  );
});

test('desktop version: four-part ProductVersion normalises without hiding a prerelease', () => {
  assert.equal(normalizeDesktopVersion('0.2.2.0'), '0.2.2');
  assert.equal(normalizeDesktopVersion('0.2.2-rc.1'), '0.2.2-rc.1');
  assert.equal(normalizeDesktopVersion('v0.2.2'), '0.2.2');
});

test('desktop version: FileVersion exact prerelease wins over generic ProductVersion', () => {
  assert.equal(chooseDesktopVersion({ product: '0.2.2.0', file: '0.2.2-rc.3' }), '0.2.2-rc.3');
  assert.equal(chooseDesktopVersion({ product: '0.2.2-rc.2', file: '0.2.2.0' }), '0.2.2-rc.2');
  assert.equal(chooseDesktopVersion({
    product: '0.2.2.0', file: '0.2.2.0', registered: '0.2.2-rc.1',
  }), '0.2.2-rc.1');
  assert.equal(chooseDesktopVersion({ product: '0.2.2.0', file: '0.2.2.0' }), '0.2.2');
});

test('desktop version: reader works for an executable without matching uninstall metadata', { skip: process.platform !== 'win32' }, async () => {
  const version = await readDesktopVersion(process.execPath);
  assert.match(version, /^\d+\.\d+\.\d+/);
});

test('ignore store persists and clears exact versions', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-ignore-'));
  const paths = { home };
  try {
    await setIgnored(paths, 'dsh-a', '1.2.3');
    assert.equal((await readIgnored(paths)).get('dsh-a'), '1.2.3');
    await setIgnored(paths, 'dsh-a', null);
    assert.equal((await readIgnored(paths)).has('dsh-a'), false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('history reads persisted run results newest first', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-history-'));
  const paths = { home };
  try {
    for (const run of ['2026-01-01T00-00-00-000Z', '2026-01-02T00-00-00-000Z']) {
      await mkdir(join(home, 'updates', 'dsh-update-plugin', run), { recursive: true });
      await writeFile(join(home, 'updates', 'dsh-update-plugin', run, 'result.json'), JSON.stringify({
        state: 'succeeded', message: run, updated: [], kept: [], startedAt: run,
      }));
    }
    const history = await listHistory(paths);
    assert.equal(history.length, 2);
    assert.equal(history[0].run, '2026-01-02T00-00-00-000Z');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
