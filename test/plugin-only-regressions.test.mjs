import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

/**
 * These are source-level contracts. The bug they guard against was that a run
 * which does not replace the core still wrote `core-state.json`, so a
 * plugin-only update destroyed the core rollback point recorded by an earlier
 * core update. Exercising the endpoint end to end needs a real Desktop, so the
 * rule is pinned here instead of being left to a manual check.
 */
const source = readFileSync(new URL('../plugin/lib/index.js', import.meta.url), 'utf8');

function blockOf(text, startMarker, endMarker) {
  const start = text.indexOf(startMarker);
  assert.ok(start >= 0, `marker not found: ${startMarker}`);
  const end = text.indexOf(endMarker, start);
  assert.ok(end > start, `end marker not found: ${endMarker}`);
  return text.slice(start, end);
}

test('core state: only a run that installs the core replaces the core rollback point', () => {
  const prepare = blockOf(source, 'const prepare = async () => {', 'void prepare();');
  assert.match(source, /const installCore = !options\.only && snapshot\.core\.update;/);
  assert.match(prepare, /const previousCoreState = installCore \? null : await readCoreState\(paths\)/);
  // Restoring the prior point when no core is installed is what keeps an
  // earlier `0.2.2-rc.1` rollback installer usable after a plugin-only run.
  assert.match(prepare, /rollbackInstaller: installCore[\s\S]*?previousCoreState\?\.rollbackInstaller/);
  assert.match(prepare, /currentBefore: installCore[\s\S]*?previousCoreState\?\.currentBefore/);
  // The raw feed flag must not decide this any more.
  assert.doesNotMatch(prepare, /snapshot\.core\.update/, 'prepare must consult installCore, not the feed flag');
});

test('plugin-only restart: the core is never installed and the plan is rebuilt for the installed core', () => {
  const startUpdate = blockOf(source, 'async function startUpdate(', 'async function startRollback(');
  assert.match(startUpdate, /const installCore = !options\.only && snapshot\.core\.update/);
  // A pending core release must not make a plugin-only request impossible.
  assert.doesNotMatch(startUpdate, /options\.only && snapshot\.core\.update\) \{\s*\n\s*\/\/[\s\S]*?throw httpError\('本次不包含核心更新/);
  assert.match(startUpdate, /if \(options\.only\) \{[\s\S]*?targetCore: snapshot\.current/);
  // A narrowed plan that ends up with nothing to do is a refusal, not a silent
  // success that closes the Desktop for no reason.
  assert.match(startUpdate, /if \(options\.only && plan\.updates === 0\)/);
});

test('plugin-only route: names are validated and the handler answers 202', () => {
  const route = blockOf(source, "path: '/dsh-update/api/plugins/update'", "path: '/dsh-update/api/rollback'");
  assert.match(route, /body\.confirm !== true/);
  assert.match(route, /safePackageName\(name\)/);
  assert.match(route, /send\(response, 202/);
});

test('plugin-only hot run releases the gate and the lock on every path', () => {
  const hot = blockOf(source, 'async function startPluginUpdate(', 'async function startUpdate(');
  assert.match(hot, /if \(!gate\.tryAcquire\(\)\)/);
  // The restarting branch hands ownership over instead of leaking the gate.
  assert.match(hot, /gate\.release\(\);[\s\S]*?await startUpdate\(/);
  assert.match(hot, /finally \{[\s\S]*?gate\.release\(\);[\s\S]*?releaseRunLock\(lockPath, stamp\)/);
  // A refusal must not leave the gate held, or every later click would 409.
  assert.match(hot, /catch \(error\) \{[\s\S]*?gate\.release\(\);[\s\S]*?throw error;/);
});

test('core rollback installer: uses the feed directory and records a failed download', () => {
  const prepare = blockOf(source, 'const prepare = async () => {', 'void prepare();');
  assert.match(prepare, /desktopInstallerUrl\(snapshot\.current, snapshot\.core\.installerUrl\)/);
  assert.match(prepare, /rollbackInstallerError = error instanceof Error \? error\.message/);
  assert.match(prepare, /rollbackInstallerError: installCore/);
  assert.match(prepare, /--rollback-installer-error/);
});
