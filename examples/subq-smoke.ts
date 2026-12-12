import assert from 'node:assert/strict';
import { liveGateway, workspace } from './inspection.ts';

// Original synthetic smoke inputs. Only names, status and counts leave the process.
// No benchmark data, file bodies, user conversations or credentials are logged.
const key = process.env['SUBQ_API_KEY'];
if (!key) throw new Error('Set SUBQ_API_KEY for the opt-in SubQ test');
const gateway = liveGateway(key);
const { loom, port } = workspace(
  ':memory:',
  async (question) => {
    const start = performance.now();
    try {
      const result = await gateway(question);
      console.log(question.role, result, Math.round(performance.now() - start) + 'ms');
      return result;
    } catch (error) {
      console.error(
        question.role,
        error instanceof Error && /^SubQ HTTP \d+$/.test(error.message) ? error.message : 'Request failed',
      );
      throw error;
    }
  },
  undefined,
  { maxCalls: 8 },
);
async function send(key: string, text: string) {
  port.write({ key, text, kind: 'chat' });
  await loom.run();
}
try {
  await send('a', 'Inspect Vision and Architecture and prepare one line count report for each.');
  const [first, second] = port.read().cards;
  assert.ok(first?.canSave && second?.canSave, 'Expected two reports ready for review');
  await send('b', 'Use Glossary for report #2 instead.');
  const current = port.read().cards[1]!;
  assert.ok(current.source === 'Glossary' && current.canSave);
  assert.equal(
    port.write({ key: 'stale', kind: 'save', id: 2, rev: second.rev, watermark: second.watermark }).accepted,
    false,
  );
  await send('c', 'Which finished report has the most lines?');
  assert.match(port.read().chat.at(-1)!.text, /had the most lines/);
  assert.ok(port.write({ key: 'save', kind: 'save', id: 1, rev: first.rev, watermark: first.watermark }).accepted);
  assert.ok(
    port.write({ key: 'stop', kind: 'cancel', id: 2, rev: current.rev, watermark: current.watermark }).accepted,
  );
  console.log(
    'Live slice passed',
    port.read().cards.map((c) => [c.source, c.status]),
  );
} finally {
  loom.close();
}
