import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readCoreState,
  readIgnored,
  setIgnored,
  stateDir,
  writeCoreState,
} from '../plugin/lib/store.mjs';

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'dsh-store-'));
  const profileDir = join(home, 'profiles', 'desktop');
  await mkdir(profileDir, { recursive: true });
  return { home, paths: { home, profileDir } };
}

test('store: concurrent ignore toggles never lose a record', async () => {
  // Each toggle is a read-modify-write. Without serialisation two of them read the
  // same map and each wrote back only its own change, silently dropping one.
  const { home, paths } = await fixture();
  try {
    const names = ['a', 'b', 'c', 'd', 'e', 'f'];
    await Promise.all(names.map((n) => setIgnored(paths, `dsh-${n}`, '1.0.0')));
    const ignored = await readIgnored(paths);
    assert.equal(ignored.size, names.length);
    for (const n of names) assert.equal(ignored.get(`dsh-${n}`), '1.0.0');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('store: a failed toggle does not block later ones', async () => {
  const { home, paths } = await fixture();
  try {
    await setIgnored(paths, 'dsh-a', '1.0.0');
    await setIgnored(paths, 'dsh-b', '2.0.0');
    const ignored = await readIgnored(paths);
    assert.equal(ignored.get('dsh-b'), '2.0.0');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('store: core state cannot be written unreadable by an overriding schema', async () => {
  // `schema` used to be spread before the caller's fields, so `{schema: 7}` (or
  // `{schema: undefined}`, which JSON drops) produced a file readCoreState rejects.
  const { home, paths } = await fixture();
  try {
    await writeCoreState(paths, { currentBefore: '0.1.0', schema: 7 });
    const first = await readCoreState(paths);
    assert.ok(first, 'state must be readable');
    assert.equal(first.schema, 1);
    assert.equal(first.currentBefore, '0.1.0');

    await writeCoreState(paths, { currentBefore: '0.2.0', schema: undefined });
    const second = await readCoreState(paths);
    assert.ok(second, 'state must stay readable when schema is erased by a caller');
    assert.equal(second.currentBefore, '0.2.0');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('store: a corrupt file is set aside instead of being silently replaced', async () => {
  // Returning the fallback for a truncated file let the next write overwrite it,
  // destroying whatever was still recoverable.
  const { home, paths } = await fixture();
  try {
    const dir = stateDir(paths);
    await mkdir(dir, { recursive: true });
    const target = join(dir, 'ignored.json');
    const original = '{"schema":1,"versions":{"keep-me":"9.9.9"';
    await writeFile(target, original);

    const ignored = await readIgnored(paths);
    assert.equal(ignored.size, 0, 'a corrupt file reads as empty');

    const files = await readdir(dir);
    const backup = files.find((name) => name.startsWith('ignored.json.corrupt-'));
    assert.ok(backup, 'the corrupt file must be preserved');
    assert.equal(await readFile(join(dir, backup), 'utf8'), original);
    // And the original path is free, so the next write creates a clean file.
    await setIgnored(paths, 'dsh-new', '1.0.0');
    assert.equal((await readIgnored(paths)).get('dsh-new'), '1.0.0');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
