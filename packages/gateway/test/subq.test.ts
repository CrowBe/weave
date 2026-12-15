import assert from 'node:assert/strict';
import test from 'node:test';
import { subq, type Question } from '../src/index.js';

const question: Question = {
  role: 'fast_decision',
  state: { text: 'Inspect Vision' },
  instructions: 'Route',
  options: { inspect: 'Inspect', ask: 'Clarify' },
};
const signal = () => new AbortController().signal;

test('Snap and Savant use separate endpoints for structured choices and read-inference answers', async () => {
  const gateway = subq(
    'test',
    async (url, init) => {
      const body = JSON.parse(String(init.body));
      assert.equal(init.redirect, 'error');
      assert.equal((init.headers as Record<string, string>).Authorization, 'Bearer test');
      assert.ok(init.signal);
      if (url.endsWith('/systemone')) {
        assert.deepEqual(body.questions.route.criteria, question.options);
        return Response.json({
          answers: { route: { type: 'choice', choice: 'inspect' } },
          usage: { input_tokens: 30, output_tokens: 0 },
        });
      }
      assert.equal(url, 'https://api.subq.ai/v1/chat/completions');
      assert.equal('max_tokens' in body, false);
      if (body.response_format.json_schema.name === 'answer') {
        assert.deepEqual(body.response_format.json_schema.schema.required, ['answer']);
        return Response.json({
          choices: [{ finish_reason: 'stop', message: { content: '{"answer":"Architecture has 181 lines."}' } }],
          usage: { prompt_tokens: 80, completion_tokens: 12 },
        });
      }
      assert.deepEqual(body.response_format.json_schema.schema.properties.choice.enum, ['inspect', 'ask']);
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '{"choice":"ask"}' } }],
        usage: { prompt_tokens: 70, completion_tokens: 10 },
      });
    },
    signal,
  );
  assert.equal((await gateway(question)).choice, 'inspect');
  assert.equal((await gateway({ ...question, role: 'orchestrator' })).outputTokens, 10);
  const answer = await gateway({ role: 'orchestrator', state: { text: 'Which is longest?' }, instructions: 'Answer' });
  assert.equal(answer.answer, 'Architecture has 181 lines.');
  assert.equal(answer.outputTokens, 12);
});

test('refuses unconfigured roles, optionless fast decisions, unknown options and errors without disclosing response bodies, and allows large request contexts', async () => {
  let calls = 0;
  const gateway = subq(
    'test',
    async () => {
      calls++;
      if (calls === 1)
        return Response.json({
          answers: { route: { type: 'choice', choice: 'inspect' } },
          usage: { input_tokens: 5, output_tokens: 0 },
        });
      return calls === 2
        ? Response.json({ answers: { route: { type: 'choice', choice: 'save' } }, usage: {} })
        : new Response('secret', { status: 403 });
    },
    signal,
  );
  await assert.rejects(gateway({ ...question, role: 'action' }), /disabled/);
  await assert.rejects(gateway({ role: 'fast_decision', instructions: 'Route', state: {} }), /options/);
  assert.equal((await gateway({ ...question, state: 'a'.repeat(20000) })).choice, 'inspect');
  await assert.rejects(gateway(question), /Unknown choice/);
  await assert.rejects(gateway(question), { message: 'SubQ HTTP 403' });
  assert.equal(calls, 3);
});

test('a cancelled assignment aborts its live transport', async () => {
  let transport: AbortSignal | undefined;
  const gateway = subq(
    'test',
    async (_url, init) => {
      transport = init.signal!;
      return new Promise<Response>((_, reject) =>
        transport!.addEventListener('abort', () => reject(new Error('cancelled')), { once: true }),
      );
    },
    signal,
  );
  const controller = new AbortController();
  const running = gateway({ ...question, role: 'orchestrator' }, controller.signal);
  controller.abort();
  await assert.rejects(running, /cancelled/);
  assert.equal(transport?.aborted, true);
});

test('refuses oversized streamed responses without a content length and cancels unread bytes', async () => {
  let cancelled = false;
  let chunks = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (++chunks > 20) return controller.close();
      controller.enqueue(Buffer.alloc(8192, 32));
    },
    cancel() {
      cancelled = true;
    },
  });
  const gateway = subq('test', async () => new Response(stream), signal);
  await assert.rejects(gateway(question), { message: 'SubQ response budget exceeded' });
  assert.ok(cancelled);
  assert.ok(chunks < 20);
});

test('pre-cancelled requests never reach transport and a cancelled stalled body is released', async () => {
  const before = new AbortController();
  before.abort();
  let started = 0;
  const gateway = subq(
    'test',
    async () => {
      started++;
      return new Response('{}');
    },
    signal,
  );
  await assert.rejects(gateway(question, before.signal), { name: 'AbortError' });
  assert.equal(started, 0);
  const stalled = new AbortController();
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.from('{'));
    },
    cancel() {
      cancelled = true;
    },
  });
  const waiting = subq('test', async () => new Response(stream), signal)(question, stalled.signal);
  await new Promise<void>((resolve) => setImmediate(resolve));
  stalled.abort();
  await assert.rejects(waiting, { name: 'AbortError' });
  assert.ok(cancelled);
});

test('malformed UTF-8, JSON, blank answers and unexpected structured fields fail without echoing provider text', async () => {
  const responses = [
    new Response(new Uint8Array([0xff])),
    new Response('sensitive error response'),
    Response.json({
      choices: [
        { finish_reason: 'stop', message: { content: JSON.stringify({ choice: 'inspect', extra: 'sensitive' }) } },
      ],
      usage: { prompt_tokens: 3, completion_tokens: 2 },
    }),
  ];
  for (const response of responses) {
    const gateway = subq('test', async () => response, signal);
    await assert.rejects(gateway({ ...question, role: 'orchestrator' }), { message: 'Invalid SubQ response' });
  }
  const blankAnswer = subq(
    'test',
    async () =>
      Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '{"answer":"   "}' } }],
        usage: { prompt_tokens: 3, completion_tokens: 2 },
      }),
    signal,
  );
  await assert.rejects(blankAnswer({ role: 'orchestrator', instructions: 'Answer', state: {} }), {
    message: 'Invalid SubQ response',
  });
});

test('accepts a valid multi-byte response split in the middle of a code point', async () => {
  const bytes = Buffer.from(
    JSON.stringify({
      meta: '🧵',
      answers: { route: { type: 'choice', choice: 'inspect' } },
      usage: { input_tokens: 3, output_tokens: 0 },
    }),
  );
  const split = bytes.indexOf('🧵') + 1;
  const gateway = subq(
    'test',
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(bytes.subarray(0, split));
            controller.enqueue(bytes.subarray(split));
            controller.close();
          },
        }),
      ),
    signal,
  );
  assert.equal((await gateway(question)).choice, 'inspect');
});
