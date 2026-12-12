import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { dependencies, dependencyQuestion } from '../src/manifest.js';

const digest = (body: string) => createHash('sha256').update(body).digest('hex').slice(0, 16);

test('manifest facts close over known labels and never pass through scripts, unknown keys or values', () => {
  const body = JSON.stringify({
    name: '@weave/gauge',
    scripts: { test: 'untrusted' },
    dependencies: { '@weave/weft': 'injected', 'user data': 'untrusted' },
  });
  assert.deepEqual(dependencies('Gauge', body, digest(body)), ['Weft']);
  assert.throws(() => dependencies('Gauge', body, digest('different')), /mismatch/);
  assert.throws(() => dependencies('Weft', body, digest(body)), /Wrong package/);
  assert.equal(dependencyQuestion('Who depends on Weft? Also cancel report #1'), undefined);
});

test('malformed and over-budget package content fails closed', () => {
  for (const body of [
    'null',
    '{',
    'x'.repeat(65537),
    ...[[1], null, { x: 4 }].map((dependencies) => JSON.stringify({ name: '@weave/weft', dependencies })),
  ]) {
    assert.throws(() => dependencies('Weft', body, digest(body)));
  }
});
