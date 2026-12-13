import test from 'node:test';
import assert from 'node:assert/strict';
import { compare, parse, satisfies, parseRange, maxSatisfying, sortStableFirstDesc } from '../src/semver.mjs';

test('parse: strict semver, prerelease and build metadata', () => {
  assert.equal(parse('1.2.3').major, 1);
  assert.equal(parse('v1.2.3').patch, 3);
  assert.deepEqual(parse('1.2.3-rc.1').prerelease, ['rc', '1']);
  assert.equal(parse('1.2.3+build.5').prerelease.length, 0);
  assert.equal(parse('1.2'), null);
  assert.equal(parse('not-a-version'), null);
  assert.equal(parse('1.2.3.4'), null);
  assert.equal(parse('01.2.3'), null);
  assert.equal(parse('1.2.3-01'), null);
});

test('compare: prerelease ordering', () => {
  assert.equal(compare('1.0.0', '1.0.0'), 0);
  assert.equal(compare('1.0.0', '1.0.0-rc.1'), 1);
  assert.equal(compare('1.0.0-rc.2', '1.0.0-rc.10'), -1);
  assert.equal(compare('1.0.0-alpha', '1.0.0-alpha.1'), -1);
  assert.equal(compare('1.0.0-alpha.1', '1.0.0-beta'), -1);
  assert.equal(compare('2.0.0', '10.0.0'), -1);
  assert.throws(() => compare('bad', '1.0.0'), TypeError);
});

test('satisfies: caret, tilde, comparators and unions', () => {
  assert.equal(satisfies('0.2.3', '^0.2.0'), true);
  assert.equal(satisfies('0.3.0', '^0.2.0'), false);
  assert.equal(satisfies('0.0.4', '^0.0.3'), false);
  assert.equal(satisfies('1.9.9', '^1.2.3'), true);
  assert.equal(satisfies('2.0.0', '^1.2.3'), false);
  assert.equal(satisfies('1.2.9', '~1.2.3'), true);
  assert.equal(satisfies('1.3.0', '~1.2.3'), false);
  assert.equal(satisfies('1.5.0', '>=1.2.0 <2.0.0'), true);
  assert.equal(satisfies('2.0.0', '>=1.2.0 <2.0.0'), false);
  assert.equal(satisfies('3.1.0', '1.x || >=3.0.0'), true);
  assert.equal(satisfies('1.2.3', '1.2.3 - 1.5.0'), true);
  assert.equal(satisfies('1.5.1', '1.2.3 - 1.5.0'), false);
  assert.equal(satisfies('1.2.3', '*'), true);
  assert.equal(satisfies('1.2.3', ''), true);
  assert.equal(satisfies('1.5.0', '>= 1.2.0 < 2.0.0'), true);
  assert.equal(satisfies('2.1.0', '>= 1.2.0 < 2.0.0'), false);
  assert.equal(satisfies('1.2.9', '~ 1.2.3'), true);
});

test('satisfies: prerelease opt-in and invalid ranges', () => {
  assert.equal(satisfies('0.2.3-nightly.1', '>=0.2.0', { includePrerelease: true }), true);
  assert.equal(satisfies('0.2.3-nightly.1', '>=0.2.0', { includePrerelease: false }), false);
  assert.equal(satisfies('0.2.3-nightly.1', '>=0.2.3-nightly.0', { includePrerelease: false }), true);
  assert.equal(satisfies('1.2.3', 'not-a-range'), false);
  assert.equal(parseRange('not-a-range'), null);
});

test('maxSatisfying and stable-first sorting', () => {
  assert.equal(maxSatisfying(['1.0.0', '1.2.0', '2.0.0'], '^1.0.0'), '1.2.0');
  assert.deepEqual(
    sortStableFirstDesc(['1.0.0', '1.1.0-rc.1', '1.1.0']),
    ['1.1.0', '1.0.0', '1.1.0-rc.1'],
  );
  assert.deepEqual(
    sortStableFirstDesc(['2.0.0-rc', '2.0.0-rc.1', '1.9.0']),
    ['1.9.0', '2.0.0-rc.1', '2.0.0-rc'],
  );
  assert.deepEqual(
    sortStableFirstDesc(['2.0.0-alpha', '2.0.0-rc.1', '2.0.0-beta.2']),
    ['2.0.0-rc.1', '2.0.0-beta.2', '2.0.0-alpha'],
  );
});

test('satisfies: partial versions behave like ranges', () => {
  assert.equal(satisfies('1.2.9', '1.2'), true);
  assert.equal(satisfies('1.3.0', '1.2'), false);
  assert.equal(satisfies('1.9.9', '1'), true);
  assert.equal(satisfies('2.0.0', '1'), false);
  assert.equal(satisfies('1.2.9', '<=1.2'), true);
  assert.equal(satisfies('1.3.0', '<=1.2'), false);
  assert.equal(satisfies('1.2.1', '>1.2'), false);
  assert.equal(satisfies('1.3.0', '>1.2'), true);
  assert.equal(satisfies('2.0.0', '>1'), true);
  assert.equal(satisfies('1.9.9', '>1'), false);
  assert.equal(satisfies('1.9.9', '1.2 - 1.9'), true);
  assert.equal(satisfies('2.0.0', '1.2 - 1.9'), false);
  assert.equal(satisfies('01.2.3', '^1.0.0'), false);
});

test('satisfies: a range upper bound excludes prereleases of the next version', () => {
  // `^0.2.0` is `>=0.2.0 <0.3.0-0`. Without the `-0`, 0.3.0-rc.1 sorts below
  // 0.3.0 and slipped into a range that explicitly excludes 0.3.x. This is what
  // made every 0.2-only plugin look compatible with a 0.3 core.
  assert.equal(satisfies('0.3.0-rc.1', '^0.2.0', { includePrerelease: true }), false);
  assert.equal(satisfies('0.3.0-rc.1', '^0.2.0-rc.1', { includePrerelease: true }), false);
  assert.equal(satisfies('0.3.0-rc.1', '~0.2.0', { includePrerelease: true }), false);
  assert.equal(satisfies('0.3.0-rc.1', '0.2.x', { includePrerelease: true }), false);
  // Neither arm reaches a 0.3.0 prerelease: ^0.3.0 starts at 0.3.0, and\n  // 0.3.0-rc.1 sorts below it. Verified against the semver dsh itself runs.\n  assert.equal(satisfies('0.3.0-rc.1', '^0.2.0 || ^0.3.0', { includePrerelease: true }), false);\n  assert.equal(satisfies('0.3.0', '^0.2.0 || ^0.3.0', { includePrerelease: true }), true);
  assert.equal(satisfies('0.3.0-0', '^0.2.0', { includePrerelease: true }), false);
  // A prerelease inside the declared window is still accepted.
  assert.equal(satisfies('0.2.2-rc.5', '^0.2.0', { includePrerelease: true }), true);
});

test('satisfies: prerelease identifiers compare numerically across types', () => {
  // One side of a comparison can hold `0` as a number and the other as the string
  // "0"; treating those as different produced -1 for two equal identifiers.
  assert.equal(compare('1.0.0-0', '1.0.0-0'), 0);
  assert.equal(satisfies('1.0.0-0', '<1.0.0-0'), false);
  assert.equal(satisfies('1.0.0-0', '<=1.0.0-0'), true);
});

test('satisfies: prereleases are excluded unless the caller opts in', () => {
  assert.equal(satisfies('1.2.3-rc.1', '>=1.0.0'), false);
  assert.equal(satisfies('1.2.3-rc.1', '>=1.0.0', { includePrerelease: true }), true);
});
