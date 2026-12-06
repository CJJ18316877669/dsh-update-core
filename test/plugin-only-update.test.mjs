import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { subsetPlanForRestart } from '../plugin/lib/index.js';

const plan = {
  targetCore: '0.2.2-rc.5',
  items: [
    { name: 'a', action: 'update', from: '1.0.0', to: '1.1.0', version: '1.1.0', source: 'registry' },
    { name: 'b', action: 'update', from: '2.0.0', to: '2.1.0', version: '2.1.0', source: 'registry' },
    { name: 'c', action: 'keep', from: '3.0.0', to: null, reason: 'already-current' },
  ],
  updates: 2,
  keeps: 1,
};

test('plugin-only restart: narrowing keeps untargeted updates as keep, never drops them', () => {
  const narrowed = subsetPlanForRestart(plan, ['a']);
  assert.equal(narrowed.updates, 1);
  assert.equal(narrowed.keeps, 2);
  assert.deepEqual(narrowed.items.map((item) => item.action), ['update', 'keep', 'keep']);
  assert.equal(narrowed.items[1].reason, 'not-selected');
  assert.equal(narrowed.items[1].to, null);
  // The original plan is untouched, so the cache cannot be mutated in place.
  assert.equal(plan.items[1].action, 'update');
  assert.equal(plan.updates, 2);
});

test('plugin-only restart: already-kept rows keep their own reason', () => {
  const narrowed = subsetPlanForRestart(plan, ['b']);
  assert.equal(narrowed.items[2].reason, 'already-current');
  assert.equal(narrowed.items[0].reason, 'not-selected');
});

test('plugin-only restart: an empty selection means every pending update, not none', () => {
  // The endpoint treats "no names" as "all", matching the page's button that
  // omits the field. A caller who wants a single package must name it.
  const all = subsetPlanForRestart(plan, []);
  assert.equal(all.updates, 2);
  assert.deepEqual(all.items.map((item) => item.name), ['a', 'b', 'c']);

  const none = subsetPlanForRestart(plan, ['c']);
  assert.equal(none.updates, 0);
  assert.equal(none.items[0].reason, 'not-selected');
  assert.equal(none.items[1].reason, 'not-selected');
});

test('update page: the inline script parses and wires every new control', () => {
  const html = readFileSync(new URL('../plugin/public/index.html', import.meta.url), 'utf8');
  const block = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(block, 'page keeps one inline script');
  assert.doesNotThrow(() => new vm.Script(block[1], { filename: 'index.html' }));

  // The plugin-only transport, its two controls and the per-row action must all
  // exist, or the page would render buttons that never call the endpoint.
  assert.match(html, /\/dsh-update\/api\/plugins\/update/);
  assert.match(html, /id="updateAllPlugins"/);
  assert.match(html, /data-update-one/);
  assert.match(html, /data-update-one="' \+ esc\(item\.name\)/);
  // A registry item is offered as a hot update; anything else must say restart.
  assert.match(html, /item\.source === 'registry'/);

  // Every element the script addresses by id must exist in the markup.
  const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map((match) => match[1]));
  const referenced = [...block[1].matchAll(/\$\('([^']+)'\)/g)].map((match) => match[1]);
  for (const id of new Set(referenced)) {
    assert.ok(ids.has(id), `page is missing #${id}`);
  }
});
