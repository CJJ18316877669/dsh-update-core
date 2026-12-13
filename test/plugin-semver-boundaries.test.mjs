import test from 'node:test';
import assert from 'node:assert/strict';
const vendor = await import(new URL('../plugin/lib/vendor/semver.mjs', import.meta.url).href);
const plan = await import(new URL('../plugin/lib/plan.mjs', import.meta.url).href);

// Captured from dsh 0.3.0-rc.1 itself; the updater must agree with the host.
const RUNTIME = '0.3.0-rc.1';

test('vendored semver: a 0.2 caret does not accept a 0.3 prerelease', () => {
  assert.equal(vendor.satisfies('0.3.0-rc.1', '^0.2.0', { includePrerelease: true }), false);
  assert.equal(vendor.satisfies('0.3.0-rc.1', '^0.2.0-rc.1', { includePrerelease: true }), false);
  assert.equal(vendor.satisfies('0.3.0-rc.1', '~0.2.0', { includePrerelease: true }), false);
  assert.equal(vendor.satisfies('0.3.0-rc.1', '0.2.x', { includePrerelease: true }), false);
  // Inside the window it still matches.
  assert.equal(vendor.satisfies('0.2.2-rc.5', '^0.2.0', { includePrerelease: true }), true);
  assert.equal(vendor.satisfies('0.2.5', '^0.2.0', { includePrerelease: true }), true);
});

test('compat: the two plugins dsh refuses are refused here too', () => {
  // These are the real manifests that dsh 0.3.0-rc.1 reported as
  // incompatible-version. Before the fix this gate called both "ok" and let the
  // core update proceed over them.
  const archived = {
    name: 'dsh-archived',
    version: '0.4.1',
    engines: { node: '^22.19.0 || >=24.0.0' },
    peerDependencies: {
      '@deepseek-ai/cordis': '^4.0.4',
      '@deepseek-ai/dsh-agent': '^0.2.0-rc.1',
      '@deepseek-ai/dsh-session': '^0.2.0-rc.1',
      '@deepseek-ai/dsh-workspace': '^0.2.0-rc.1',
    },
  };
  const freeModel = {
    name: 'dsh-our-free-model',
    version: '2.1.0',
    peerDependencies: {
      '@deepseek-ai/dsh-commands': '^0.1.2-rc.1 || ^0.1.7-rc.2 || ^0.2.0-rc.1',
      '@deepseek-ai/dsh-credentials': '^0.1.2-rc.1 || ^0.1.7-rc.2 || ^0.2.0-rc.1',
      '@deepseek-ai/dsh-llm': '^0.1.2-rc.1 || ^0.1.7-rc.2 || ^0.2.0-rc.1',
    },
  };
  assert.equal(plan.compat(archived, RUNTIME).status, 'incompatible');
  assert.equal(plan.compat(freeModel, RUNTIME).status, 'incompatible');

  // The same manifests against the 0.2 line they were written for stay fine.
  assert.equal(plan.compat(archived, '0.2.2-rc.5').status, 'ok');
  assert.equal(plan.compat(freeModel, '0.2.2-rc.5').status, 'ok');
});

test('compat: a plugin declaring a 0.3 range is accepted on 0.3', () => {
  const manifest = {
    name: 'dsh-modern',
    version: '1.0.0',
    peerDependencies: { '@deepseek-ai/dsh-llm': '^0.3.0-rc.1' },
  };
  assert.equal(plan.compat(manifest, RUNTIME).status, 'ok');
});

test('compat: caret and tilde upper bounds agree with the host on both sides', () => {
  const caret = { engine: '^0.2.0' };
  assert.equal(vendor.satisfies('0.2.9', caret.engine, { includePrerelease: true }), true);
  assert.equal(vendor.satisfies('0.3.0', caret.engine, { includePrerelease: true }), false);
  const tilde = '~0.3.0';
  assert.equal(vendor.satisfies('0.3.9', tilde, { includePrerelease: true }), true);
  assert.equal(vendor.satisfies('0.4.0-rc.1', tilde, { includePrerelease: true }), false);
});
