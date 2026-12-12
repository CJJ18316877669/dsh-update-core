import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  hotUpdateCapability,
  canReplaceInPlace,
  replaceInPlace,
  selectPluginUpdates,
  verifyReplacement,
  watchUpdateProgress,
} from '../plugin/lib/hot-update.mjs';
import { runPluginUpdate } from '../plugin/lib/plugin-update.mjs';

const update = (name, from, to, source = 'registry') => ({
  name, action: 'update', from, to, version: to, source,
});

async function writeInstalled(profileDir, name, version) {
  const dir = join(profileDir, 'node_modules', ...name.split('/'));
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name, version }), 'utf8');
}

function fakeManager(behaviour = {}) {
  const calls = [];
  return {
    calls,
    async updateBundle(name, version, options) {
      calls.push({ name, version, options });
      const outcome = behaviour[name];
      if (typeof outcome === 'function') return outcome(name, version);
      if (outcome === 'throw') throw new Error('manager exploded');
      return {
        from: '0.0.0',
        to: version,
        step: 'install',
        result: { application: outcome || 'applied', stage: 'install' },
      };
    },
  };
}

test('hot update: capability requires both the manager and HMR', () => {
  const manager = fakeManager();
  assert.equal(hotUpdateCapability(null).ok, false);
  assert.equal(hotUpdateCapability({ get: () => undefined }).reason, 'plugin-manager-unavailable');

  const services = new Map([['pluginManager', manager]]);
  const noHmr = hotUpdateCapability({ get: (key) => services.get(key) });
  assert.equal(noHmr.ok, false);
  assert.equal(noHmr.reason, 'hmr-unavailable');

  services.set('hmr', {});
  const ok = hotUpdateCapability({ get: (key) => services.get(key) });
  assert.equal(ok.ok, true);
  assert.equal(ok.manager, manager);
});

test('hot update: only registry updates can be replaced in place', () => {
  assert.equal(canReplaceInPlace(update('a', '1.0.0', '1.1.0')), true);
  assert.equal(canReplaceInPlace(update('a', '1.0.0', '1.1.0', 'github')), false);
  assert.equal(canReplaceInPlace({ name: 'a', action: 'keep', to: '1.1.0', source: 'registry' }), false);
  assert.equal(canReplaceInPlace({ name: 'a', action: 'update', source: 'registry' }), false);
  assert.equal(canReplaceInPlace(null), false);
});

test('hot update: selection never widens past the resolved plan', () => {
  const plan = {
    items: [
      update('a', '1.0.0', '1.1.0'),
      { name: 'b', action: 'keep', from: '2.0.0', to: null },
      update('c', '3.0.0', '3.1.0', 'github'),
    ],
  };
  assert.deepEqual(selectPluginUpdates(plan, undefined).selected.map((item) => item.name), ['a', 'c']);
  assert.deepEqual(selectPluginUpdates(plan, []).selected.map((item) => item.name), ['a', 'c']);
  assert.deepEqual(selectPluginUpdates(plan, ['b']).selected, []);
  assert.deepEqual(selectPluginUpdates(plan, ['b']).unknown, ['b']);
  // A version the plan did not approve cannot be requested by name.
  const picked = selectPluginUpdates(plan, ['a', 'zzz']);
  assert.deepEqual(picked.selected.map((item) => item.name), ['a']);
  assert.deepEqual(picked.unknown, ['zzz']);
});

test('hot update: replacement reports every applied item and stops on refusals', async () => {
  const manager = fakeManager();
  const done = await replaceInPlace(manager, [update('a', '1.0.0', '1.1.0'), update('b', '2.0.0', '2.1.0')]);
  assert.equal(done.ok, true);
  assert.deepEqual(done.updated.map((entry) => entry.name), ['a', 'b']);
  assert.deepEqual(manager.calls.map((call) => [call.name, call.version]), [['a', '1.1.0'], ['b', '2.1.0']]);
  // No request id means no options were invented for the manager.
  assert.deepEqual(manager.calls[0].options, {});

  const failed = await replaceInPlace(fakeManager({ b: 'restart-required' }), [update('a', '1.0.0', '1.1.0'), update('b', '2.0.0', '2.1.0')]);
  assert.equal(failed.ok, false);
  assert.equal(failed.restartRequired, true);
  assert.deepEqual(failed.updated.map((entry) => entry.name), ['a']);
  assert.equal(failed.failed.name, 'b');

  const thrown = await replaceInPlace(fakeManager({ a: 'throw' }), [update('a', '1.0.0', '1.1.0')]);
  assert.equal(thrown.ok, false);
  assert.match(thrown.detail, /manager exploded/);
});

test('hot update: a replacement that lands on the wrong version fails the check', async () => {
  const profileDir = await mkdtemp(join(tmpdir(), 'dsh-hot-'));
  try {
    await writeInstalled(profileDir, 'dsh-a', '1.1.0');
    assert.deepEqual(await verifyReplacement(profileDir, [update('dsh-a', '1.0.0', '1.1.0')]), []);

    await writeInstalled(profileDir, 'dsh-a', '1.0.0');
    assert.match((await verifyReplacement(profileDir, [update('dsh-a', '1.0.0', '1.1.0')]))[0], /expected 1\.1\.0, got 1\.0\.0/);
    assert.match((await verifyReplacement(profileDir, [update('dsh-missing', '1.0.0', '1.1.0')]))[0], /dsh-missing/);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

test('hot update: progress listeners match only their own request id', () => {
  const handlers = new Map();
  const ctx = {
    on(event, handler) {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
  };
  const logs = [];
  const steps = [];
  const detach = watchUpdateProgress(ctx, 'run-1', (text) => logs.push(text), (step) => steps.push(step));

  handlers.get('plugin-manager/install-log')({ requestId: 'other', chunk: 'ignore me' });
  handlers.get('plugin-manager/install-log')({ requestId: 'run-1', chunk: 'Progress: resolved' });
  handlers.get('plugin-manager/update-state')({ requestId: 'run-1', step: 'installing' });
  handlers.get('plugin-manager/update-state')({ requestId: 'other', step: 'removing' });

  assert.deepEqual(logs, ['Progress: resolved']);
  assert.deepEqual(steps, ['installing']);
  detach();
  assert.equal(handlers.size, 0);
});

test('plugin update: a hot run installs only registry items and refuses to half-apply', async () => {
  const profileDir = await mkdtemp(join(tmpdir(), 'dsh-plugin-update-'));
  try {
    await writeInstalled(profileDir, 'dsh-a', '1.1.0');
    const manager = fakeManager();
    const result = await runPluginUpdate({
      items: [update('dsh-a', '1.0.0', '1.1.0')],
      manager,
      profileDir,
    });
    assert.equal(result.ok, true);
    assert.equal(result.mode, 'hot');
    assert.deepEqual(result.updated, [{ name: 'dsh-a', from: '1.0.0', to: '1.1.0' }]);
    assert.match(result.detail, /无需重启/);

    // A Git item cannot be swapped in place. It must not be silently dropped:
    // the registry ones still go hot and the Git one is named as needing a restart.
    const restarted = [];
    const mixed = await runPluginUpdate({
      items: [update('dsh-a', '1.0.0', '1.1.0'), update('dsh-g', '2.0.0', '2.1.0', 'github')],
      manager,
      profileDir,
      restart: async (items) => {
        restarted.push(items.map((item) => item.name));
        return { started: true };
      },
    });
    // The Git item cannot go hot, so this run cannot honestly report success for
    // the whole request: it says `partial`, names what changed, and names what
    // still needs the restarting transport. The caller decides whether to run it.
    assert.equal(mixed.ok, false);
    assert.equal(mixed.mode, 'partial');
    assert.deepEqual(mixed.updated.map((item) => item.name), ['dsh-a']);
    assert.deepEqual(mixed.restartRequired, ['dsh-g']);
    assert.match(mixed.detail, /dsh-g 需要重启/);
    // A partial hot run never starts the restarting helper on its own.
    assert.deepEqual(restarted, []);
  } finally {
    await rm(profileDir, { recursive: true, force: true });
  }
});

test('plugin update: without a manager the restarting transport is the only option', async () => {
  const restarted = [];
  const result = await runPluginUpdate({
    items: [update('dsh-a', '1.0.0', '1.1.0')],
    manager: undefined,
    profileDir: 'C:\\irrelevant',
    restart: async (items) => {
      restarted.push(items.map((item) => item.name));
      return { started: true };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(result.mode, 'restart');
  assert.deepEqual(restarted, [['dsh-a']]);

  const none = await runPluginUpdate({ items: [], manager: undefined, profileDir: '' });
  assert.equal(none.ok, false);
  assert.match(none.detail, /没有待更新的插件/);
});

test('hot update: a malformed selection is refused, not widened to everything', () => {
  // `requested` is user input. A string, number or object there is a mistake, and
  // treating it as "no filter" turned a typo into "update every pending plugin".
  const plan = { items: [update('a', '1.0.0', '1.1.0'), update('b', '2.0.0', '2.1.0')] };
  for (const bad of ['plugin-a', 42, {}, null, true]) {
    const out = selectPluginUpdates(plan, bad);
    assert.deepEqual(out.selected, [], `non-array ${JSON.stringify(bad)} must not select anything`);
    assert.equal(out.invalidRequest, true, `non-array ${JSON.stringify(bad)} must be reported`);
  }
  // An explicit empty array keeps its documented meaning: every pending update.
  assert.deepEqual(selectPluginUpdates(plan, []).selected.map((i) => i.name), ['a', 'b']);
});

test('hot update: an item is selectable when only `version` is set', () => {
  // Reading `to` here while installing `version` elsewhere meant such an item was
  // unselectable, and the user naming it was told it had no pending update.
  const plan = { items: [{ name: 'a', action: 'update', from: '1.0.0', version: '1.1.0', source: 'registry' }] };
  const out = selectPluginUpdates(plan, undefined);
  assert.deepEqual(out.selected.map((i) => i.name), ['a']);
});
