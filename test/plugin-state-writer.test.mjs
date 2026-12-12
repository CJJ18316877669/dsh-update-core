import test from 'node:test';
import assert from 'node:assert/strict';
import { SerialJsonWriter } from '../plugin/lib/state-writer.mjs';

test('state writer: a failed write is visible to every flush, not just the first', async () => {
  // Consuming the stored error made the second concurrent flush report success
  // for a write that never reached disk.
  let calls = 0;
  const writer = new SerialJsonWriter('result.json', async () => {
    calls += 1;
    throw new Error('disk full');
  });
  writer.write({ state: 'running' });
  const results = await Promise.allSettled([writer.flush(), writer.flush()]);
  assert.equal(calls, 1);
  assert.equal(results[0].status, 'rejected');
  assert.equal(results[1].status, 'rejected', 'the second flush must not claim success');
});

test('state writer: a throwing log sink never poisons the write chain', async () => {
  // If onError threw, #queue became rejected and every later write was skipped
  // silently — state updates simply stopped appearing on disk.
  const written = [];
  const writer = new SerialJsonWriter(
    'result.json',
    async (file, value) => { written.push(value.state); },
    { onError: () => { throw new Error('logger exploded'); } },
  );
  // Force one failure through a value that cannot be cloned, then keep writing.
  writer.write({ byte: undefined, state: 'first' });
  writer.write({ state: 'second' });
  writer.write({ state: 'third' });
  await writer.flush().catch(() => {});
  assert.deepEqual(written, ['first', 'second', 'third'], 'later writes must still reach disk');
});

test('state writer: a value that cannot be cloned fails without escaping the chain', async () => {
  const written = [];
  const writer = new SerialJsonWriter('result.json', async (file, value) => { written.push(value); });
  const cyclic = { state: 'cyclic' };
  cyclic.self = cyclic;
  // Snapshotting throws synchronously; the call must not throw at the caller.
  assert.doesNotThrow(() => writer.write(cyclic));
  writer.write({ state: 'after' });
  await writer.flush().catch(() => {});
  assert.deepEqual(written, [{ state: 'after' }]);
});
