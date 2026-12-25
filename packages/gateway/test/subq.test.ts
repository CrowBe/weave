import assert from 'node:assert/strict';
import test from 'node:test';
import { buildChatMessages, chatCompletions, routeRoles, subq, type Question, type Role } from '../src/index.js';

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
      if (++chunks > 40) return controller.close();
      controller.enqueue(Buffer.alloc(8192, 32));
    },
    cancel() {
      cancelled = true;
    },
  });
  const gateway = subq('test', async () => new Response(stream), signal);
  await assert.rejects(gateway(question), { message: 'SubQ response budget exceeded' });
  assert.ok(cancelled);
  assert.ok(chunks < 40);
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

test('subq sends x-session-id only on orchestrator requests and passes question to deadline', async () => {
  const seen: { url: string; headers: Record<string, string>; role: Role }[] = [];
  const gateway = subq(
    'test',
    async (url, init) => {
      seen.push({
        url,
        headers: init.headers as Record<string, string>,
        role: url.endsWith('/systemone') ? 'fast_decision' : 'orchestrator',
      });
      if (url.endsWith('/systemone')) {
        return Response.json({
          answers: { route: { type: 'choice', choice: 'inspect' } },
          usage: { input_tokens: 10, output_tokens: 0 },
        });
      }
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '{"answer":"done"}' } }],
        usage: { prompt_tokens: 20, completion_tokens: 5 },
      });
    },
    (q) => {
      assert.ok(q.role === 'fast_decision' || q.role === 'orchestrator');
      return new AbortController().signal;
    },
    { sessionId: '  sess-42  ' },
  );
  await gateway(question);
  await gateway({ role: 'orchestrator', instructions: 'Answer', state: {} });
  assert.deepEqual(seen[0]!.headers, { 'Content-Type': 'application/json', Authorization: 'Bearer test' });
  assert.deepEqual(seen[1]!.headers, {
    'Content-Type': 'application/json',
    Authorization: 'Bearer test',
    'x-session-id': 'sess-42',
  });
});

test('subq extracts Snap confidence/probabilities and Savant cachedTokens/reasoningTokens', async () => {
  const gateway = subq(
    'test',
    async (url) => {
      if (url.endsWith('/systemone')) {
        return Response.json({
          answers: {
            route: {
              type: 'choice',
              choice: 'inspect',
              confidence: 0.91,
              probabilities: { inspect: 0.91, ask: 0.09 },
            },
          },
          usage: { input_tokens: 12, output_tokens: 1 },
        });
      }
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '{"answer":"ok"}' } }],
        usage: {
          prompt_tokens: 100,
          completion_tokens: 30,
          prompt_tokens_details: { cached_tokens: 64 },
          completion_tokens_details: { reasoning_tokens: 18 },
        },
      });
    },
    signal,
  );
  const fast = await gateway(question);
  assert.equal(fast.confidence, 0.91);
  assert.deepEqual(fast.probabilities, { inspect: 0.91, ask: 0.09 });
  const slow = await gateway({ role: 'orchestrator', instructions: 'Answer', state: {} });
  assert.equal(slow.cachedTokens, 64);
  assert.equal(slow.reasoningTokens, 18);

  const invalidExtras = subq(
    'test',
    async (url) => {
      if (url.endsWith('/systemone')) {
        return Response.json({
          answers: {
            route: {
              type: 'choice',
              choice: 'inspect',
              confidence: 1.5,
              probabilities: { inspect: -0.1, ask: 1.1 },
            },
          },
          usage: { input_tokens: 1, output_tokens: 0 },
        });
      }
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '{"answer":"ok"}' } }],
        usage: {
          prompt_tokens: 10,
          completion_tokens: 5,
          reasoning_tokens: 7,
          prompt_tokens_details: { cached_tokens: -1 },
        },
      });
    },
    signal,
  );
  const badFast = await invalidExtras(question);
  assert.equal('confidence' in badFast, false);
  assert.equal('probabilities' in badFast, false);
  const topReasoning = await invalidExtras({ role: 'orchestrator', instructions: 'Answer', state: {} });
  assert.equal('cachedTokens' in topReasoning, false);
  assert.equal(topReasoning.reasoningTokens, 7);
});

test('subq retries HTTP 429 with deterministic sleep backoff and aborts cleanly during backoff', async () => {
  const sleeps: number[] = [];
  let cancelled = 0;
  let calls = 0;
  const gateway = subq(
    'test',
    async () => {
      calls++;
      if (calls <= 2) {
        const body = new ReadableStream<Uint8Array>({
          cancel() {
            cancelled++;
          },
        });
        return new Response(body, { status: 429 });
      }
      return Response.json({
        answers: { route: { type: 'choice', choice: 'inspect' } },
        usage: { input_tokens: 4, output_tokens: 0 },
      });
    },
    signal,
    {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    },
  );
  assert.equal((await gateway(question)).choice, 'inspect');
  assert.deepEqual(sleeps, [1000, 2000]);
  assert.equal(cancelled, 2);

  const exhausted = subq('test', async () => new Response('rate limited', { status: 429 }), signal, {
    sleep: async () => {},
    maxRateLimitRetries: 1,
  });
  await assert.rejects(exhausted(question), { message: 'SubQ HTTP 429' });

  const noSleep = subq('test', async () => new Response('rate limited', { status: 429 }), signal);
  await assert.rejects(noSleep(question), { message: 'SubQ HTTP 429' });

  const controller = new AbortController();
  let abortCalls = 0;
  const aborting = subq(
    'test',
    async () => {
      abortCalls++;
      return new Response('rate limited', { status: 429 });
    },
    signal,
    {
      sleep: async (_ms, sleepSignal) => {
        controller.abort();
        sleepSignal.throwIfAborted();
      },
    },
  );
  await assert.rejects(aborting(question, controller.signal), { name: 'AbortError' });
  assert.equal(abortCalls, 1);
});

test('chatCompletions supports all 4 roles, usage extras, 429 retry, streaming budget, and allowJsonObjectFallback', async () => {
  const seen: { role: Role; model: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
  const gateway = chatCompletions({
    url: 'https://llm.example/v1/chat/completions',
    key: 'secret-key',
    model: {
      interaction: 'model-interact',
      fast_decision: 'model-fast',
      orchestrator: 'model-orch',
      action: 'model-action',
    },
    headers: { 'x-custom': 'yes' },
    reasoningEffort: 'medium',
    post: async (_url, init) => {
      assert.equal(init.redirect, 'error');
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      seen.push({
        role: 'orchestrator',
        model: body.model as string,
        body,
        headers: init.headers as Record<string, string>,
      });
      const content = body.model === 'model-fast' ? '{"choice":"ask"}' : `{"answer":"from ${String(body.model)}"}`;
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content } }],
        usage: {
          prompt_tokens: 15,
          completion_tokens: 5,
          prompt_tokens_details: { cached_tokens: 4 },
          completion_tokens_details: { reasoning_tokens: 2 },
        },
      });
    },
    deadline: signal,
  });

  const interaction = await gateway({ role: 'interaction', instructions: 'Reply', state: { hi: 1 } });
  const fast = await gateway({ ...question, role: 'fast_decision' });
  const orch = await gateway({ role: 'orchestrator', instructions: 'Reply', state: { hi: 2 } });
  const action = await gateway({ role: 'action', instructions: 'Reply', state: { hi: 3 } });
  assert.equal(interaction.answer, 'from model-interact');
  assert.equal(fast.choice, 'ask');
  assert.equal(orch.answer, 'from model-orch');
  assert.equal(action.answer, 'from model-action');
  assert.equal(action.cachedTokens, 4);
  assert.equal(action.reasoningTokens, 2);
  assert.equal(seen[0]!.headers.Authorization, 'Bearer secret-key');
  assert.equal(seen[0]!.headers['x-custom'], 'yes');
  assert.equal(seen[0]!.body.reasoning_effort, 'medium');

  const partial = chatCompletions({
    url: 'https://llm.example/v1/chat/completions',
    key: '',
    model: { orchestrator: 'only-orch' },
    post: async () => new Response('{}'),
    deadline: signal,
  });
  await assert.rejects(partial({ role: 'action', instructions: 'Run', state: {} }), { message: 'Role disabled' });

  const formats: unknown[] = [];
  let fallbackCalls = 0;
  const fallbackGateway = chatCompletions({
    url: 'https://llm.example/v1/chat/completions',
    key: 'k',
    model: 'm',
    allowJsonObjectFallback: true,
    post: async (_url, init) => {
      fallbackCalls++;
      const body = JSON.parse(String(init.body)) as { response_format: unknown };
      formats.push(body.response_format);
      if (fallbackCalls === 1) return new Response('unsupported json_schema', { status: 400 });
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '  {"choice":"inspect"}  ' } }],
        usage: { prompt_tokens: 8, completion_tokens: 3 },
      });
    },
    deadline: signal,
  });
  assert.equal((await fallbackGateway(question)).choice, 'inspect');
  assert.equal(fallbackCalls, 2);
  assert.equal((formats[0] as { type: string }).type, 'json_schema');
  assert.deepEqual(formats[1], { type: 'json_object' });

  const failClosedFallback = chatCompletions({
    url: 'https://llm.example/v1/chat/completions',
    key: 'k',
    model: 'm',
    allowJsonObjectFallback: true,
    post: async () =>
      Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '{"choice":"invented"}' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }),
    deadline: signal,
  });
  await assert.rejects(failClosedFallback(question), { message: 'Unknown choice' });

  const invalidExtraKey = chatCompletions({
    url: 'https://llm.example/v1/chat/completions',
    key: 'k',
    model: 'm',
    allowJsonObjectFallback: true,
    post: async () =>
      Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '{"choice":"inspect","extra":1}' } }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }),
    deadline: signal,
  });
  await assert.rejects(invalidExtraKey(question), { message: 'Invalid ChatCompletions response' });

  const noFallback = chatCompletions({
    url: 'https://llm.example/v1/chat/completions',
    key: 'k',
    model: 'm',
    post: async () => new Response('bad request', { status: 400 }),
    deadline: signal,
  });
  await assert.rejects(noFallback(question), { message: 'ChatCompletions HTTP 400' });

  const sleeps: number[] = [];
  let retryCalls = 0;
  const retrying = chatCompletions({
    url: 'https://llm.example/v1/chat/completions',
    key: 'k',
    model: 'm',
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    post: async () => {
      retryCalls++;
      if (retryCalls === 1) return new Response('slow down', { status: 429 });
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '{"answer":"ok"}' } }],
        usage: { prompt_tokens: 2, completion_tokens: 1 },
      });
    },
    deadline: signal,
  });
  assert.equal((await retrying({ role: 'interaction', instructions: 'Hi', state: {} })).answer, 'ok');
  assert.deepEqual(sleeps, [1000]);

  const oversized = chatCompletions({
    url: 'https://llm.example/v1/chat/completions',
    key: 'k',
    model: 'm',
    post: async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(Buffer.alloc(270_000, 32));
            controller.close();
          },
        }),
      ),
    deadline: signal,
  });
  await assert.rejects(oversized({ role: 'interaction', instructions: 'Hi', state: {} }), {
    message: 'ChatCompletions response budget exceeded',
  });
});

test('maxResponseBytes allows responses above 64 KiB by default and enforces custom overrides', async () => {
  const largeAnswer = 'x'.repeat(90_000);
  const largePayload = JSON.stringify({
    choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ answer: largeAnswer }) } }],
    usage: { prompt_tokens: 10, completion_tokens: 20_000 },
  });

  const defaultChat = chatCompletions({
    url: 'https://llm.example/v1/chat/completions',
    key: 'k',
    model: 'm',
    post: async () => new Response(largePayload),
    deadline: signal,
  });
  assert.equal((await defaultChat({ role: 'action', instructions: 'Edit', state: {} })).answer, largeAnswer);

  const tightChat = chatCompletions({
    url: 'https://llm.example/v1/chat/completions',
    key: 'k',
    model: 'm',
    maxResponseBytes: 1024,
    post: async () => new Response(largePayload),
    deadline: signal,
  });
  await assert.rejects(tightChat({ role: 'action', instructions: 'Edit', state: {} }), {
    message: 'ChatCompletions response budget exceeded',
  });

  const tightSubq = subq('test', async () => new Response(largePayload), signal, { maxResponseBytes: 1024 });
  await assert.rejects(tightSubq({ role: 'orchestrator', instructions: 'Answer', state: {} }), {
    message: 'SubQ response budget exceeded',
  });

  assert.throws(
    () => subq('test', async () => new Response('{}'), signal, { maxResponseBytes: 0 }),
    /maxResponseBytes/,
  );
  assert.throws(
    () =>
      chatCompletions({
        url: 'https://llm.example/v1/chat/completions',
        key: 'k',
        model: 'm',
        maxResponseBytes: -10,
        post: async () => new Response('{}'),
        deadline: signal,
      }),
    /maxResponseBytes/,
  );
});

test('routeRoles dispatches by role, uses fallback when present, and rejects unmapped roles', async () => {
  const fastGw = async (q: Question) => ({
    choice: Object.keys(q.options ?? {})[0] ?? 'none',
    model: 'fast',
    inputTokens: 1,
    outputTokens: 1,
  });
  const fallbackGw = async (q: Question) => ({
    answer: `fallback:${q.role}`,
    model: 'fallback',
    inputTokens: 2,
    outputTokens: 2,
  });
  const routedWithFallback = routeRoles({ fast_decision: fastGw }, fallbackGw);
  assert.equal((await routedWithFallback(question)).model, 'fast');
  assert.equal((await routedWithFallback({ role: 'action', instructions: 'Go', state: {} })).answer, 'fallback:action');

  const routedNoFallback = routeRoles({ fast_decision: fastGw });
  await assert.rejects(routedNoFallback({ role: 'orchestrator', instructions: 'Ask', state: {} }), {
    message: 'Role disabled',
  });
});

test('chatCompletions supports native tools, tool_calls, and append-only multi-turn messages', async () => {
  const bodies: Record<string, unknown>[] = [];
  let turn = 0;
  const gateway = chatCompletions({
    url: 'https://llm.example/v1/chat/completions',
    key: 'k',
    model: 'local-tool-model',
    post: async (_url, init) => {
      turn++;
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      bodies.push(body);
      if (turn === 1) {
        return Response.json({
          choices: [
            {
              finish_reason: 'tool_calls',
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  {
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
                  },
                ],
              },
            },
          ],
          usage: {
            prompt_tokens: 120,
            completion_tokens: 18,
            prompt_tokens_details: { cached_tokens: 0 },
          },
        });
      }
      return Response.json({
        choices: [
          {
            finish_reason: 'stop',
            message: { role: 'assistant', content: 'All checks passed.' },
          },
        ],
        usage: {
          prompt_tokens: 180,
          completion_tokens: 9,
          prompt_tokens_details: { cached_tokens: 118 },
        },
      });
    },
    deadline: signal,
  });

  const tools = [
    {
      name: 'read_file',
      description: 'Read a file',
      parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    },
  ];
  const first = await gateway({
    role: 'action',
    instructions: 'Use tools.',
    state: null,
    tools,
    messages: [{ role: 'user', content: 'Inspect a.ts' }],
  });
  assert.deepEqual(first.toolCalls, [{ id: 'call_1', name: 'read_file', arguments: '{"path":"a.ts"}' }]);
  assert.equal('response_format' in bodies[0]!, false);
  assert.equal(bodies[0]!.tool_choice, 'auto');

  const second = await gateway({
    role: 'action',
    instructions: 'Use tools.',
    state: null,
    tools,
    messages: [
      { role: 'user', content: 'Inspect a.ts' },
      { role: 'assistant', content: null, toolCalls: first.toolCalls! },
      { role: 'tool', toolCallId: 'call_1', name: 'read_file', content: '{"content":"ok"}' },
    ],
  });
  assert.equal(second.answer, 'All checks passed.');
  assert.equal(second.cachedTokens, 118);
  const wireMsgs = bodies[1]!.messages as Array<Record<string, unknown>>;
  assert.equal(wireMsgs.length, 4);
  assert.equal(wireMsgs[2]!.role, 'assistant');
  assert.equal(wireMsgs[3]!.role, 'tool');
  assert.equal(wireMsgs[3]!.tool_call_id, 'call_1');

  const emptyToolResp = chatCompletions({
    url: 'https://llm.example/v1/chat/completions',
    key: 'k',
    model: 'local-tool-model',
    post: async () =>
      Response.json({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '   ' } }],
        usage: { prompt_tokens: 10, completion_tokens: 1 },
      }),
    deadline: signal,
  });
  await assert.rejects(
    emptyToolResp({
      role: 'action',
      instructions: 'Use tools.',
      state: null,
      tools,
      messages: [{ role: 'user', content: 'Go' }],
    }),
    { message: 'Invalid ChatCompletions response' },
  );
});

test('shared prefix preserves byte-identical radix prefixes across roles and append-only turns, and passes cache hints', async () => {
  const bodies: Record<string, unknown>[] = [];
  const gateway = chatCompletions({
    url: 'http://127.0.0.1:8080/v1/chat/completions',
    key: '',
    model: 'local-shared',
    cachePrompt: true,
    promptCacheKey: '  workspace-42  ',
    post: async (_url, init) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      bodies.push(body);
      const isChoice =
        (body.response_format as { json_schema?: { name?: string } } | undefined)?.json_schema?.name === 'proposal';
      const content = isChoice ? '{"choice":"inspect"}' : '{"answer":"Grounded"}';
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content } }],
        usage: { prompt_tokens: 40, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 32 } },
      });
    },
    deadline: signal,
  });

  const sharedSystem = 'Shared invariant system preamble.';
  const baseBlocks = [
    '{"kind":"workspace_checkpoint","version":0,"objectives":[]}',
    '{"kind":"objective_delta","version":2,"objective":{"id":1,"source":"Vision","status":"ready"}}',
  ];

  const fastQuestion: Question = {
    role: 'fast_decision',
    instructions: 'Classify message',
    options: { inspect: 'Inspect', ask: 'Ask' },
    state: { text: 'Compare reports' },
    prefix: { system: sharedSystem, blocks: baseBlocks, request: { text: 'Compare reports' } },
  };
  const orchQuestion: Question = {
    role: 'orchestrator',
    instructions: 'Answer concisely',
    state: { text: 'Compare reports' },
    prefix: { system: sharedSystem, blocks: baseBlocks, request: { text: 'Compare reports', selectedIds: [1] } },
  };
  const nextTurnQuestion: Question = {
    role: 'interaction',
    instructions: 'Acknowledge receipt',
    state: { text: 'Inspect Architecture' },
    prefix: {
      system: sharedSystem,
      blocks: [
        ...baseBlocks,
        '{"kind":"objective_delta","version":5,"objective":{"id":2,"source":"Architecture","status":"reading"}}',
      ],
      request: { text: 'Inspect Architecture' },
    },
  };

  assert.equal((await gateway(fastQuestion)).choice, 'inspect');
  assert.equal((await gateway(orchQuestion)).answer, 'Grounded');
  assert.equal((await gateway(nextTurnQuestion)).answer, 'Grounded');

  for (const body of bodies) {
    assert.equal(body.cache_prompt, true);
    assert.equal(body.prompt_cache_key, 'workspace-42');
  }

  const msgs0 = bodies[0]!.messages as Array<{ role: string; content: string }>;
  const msgs1 = bodies[1]!.messages as Array<{ role: string; content: string }>;
  const msgs2 = bodies[2]!.messages as Array<{ role: string; content: string }>;
  assert.equal(msgs0[0]!.content, sharedSystem);
  assert.equal(msgs1[0]!.content, sharedSystem);
  assert.equal(msgs2[0]!.content, sharedSystem);

  const sharedPrefix = baseBlocks.join('\n') + '\n';
  assert.ok(msgs0[1]!.content.startsWith(sharedPrefix));
  assert.ok(msgs1[1]!.content.startsWith(sharedPrefix));
  assert.ok(msgs2[1]!.content.startsWith(sharedPrefix));
  assert.equal(msgs0[1]!.content.slice(0, sharedPrefix.length), msgs1[1]!.content.slice(0, sharedPrefix.length));
  assert.equal(msgs0[1]!.content.slice(0, sharedPrefix.length), msgs2[1]!.content.slice(0, sharedPrefix.length));
  assert.deepEqual(buildChatMessages(fastQuestion), msgs0);

  const toolBodies: Record<string, unknown>[] = [];
  const toolGateway = chatCompletions({
    url: 'http://127.0.0.1:8080/v1/chat/completions',
    key: '',
    model: 'local-shared',
    post: async (_url, init) => {
      toolBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Done' } }],
        usage: { prompt_tokens: 20, completion_tokens: 2 },
      });
    },
    deadline: signal,
  });
  await toolGateway({
    role: 'action',
    instructions: 'Run action',
    state: null,
    prefix: { system: sharedSystem, blocks: baseBlocks },
    tools: [
      {
        name: 'read_file',
        description: 'Read a file',
        parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      },
    ],
    messages: [{ role: 'user', content: 'Check index.ts' }],
  });
  const toolMsgs = toolBodies[0]!.messages as Array<{ role: string; content: string }>;
  assert.equal(toolMsgs[0]!.content, sharedSystem);
  assert.ok(toolMsgs[1]!.content.startsWith(sharedPrefix));
  assert.equal('cache_prompt' in toolBodies[0]!, false);
  assert.equal('prompt_cache_key' in toolBodies[0]!, false);
});

test('chatCompletions supports includeAnswer structured choice+answer proposals and rejects malformed fields', async () => {
  const bodies: Record<string, unknown>[] = [];
  let step = 0;
  const gateway = chatCompletions({
    url: 'https://api.subq.ai/v1/chat/completions',
    key: 'k',
    model: 'subq-savant-1.5',
    post: async (_url, init) => {
      step++;
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      const payload =
        step === 1
          ? { choice: 'read_inference', answer: 'Vision has 90 lines.' }
          : step === 2
            ? { choice: 'inspect', answer: '   ' }
            : { choice: 'inspect', answer: 'ok', extra: 1 };
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(payload) } }],
        usage: { prompt_tokens: 30, completion_tokens: 8 },
      });
    },
    deadline: signal,
  });

  const q: Question = {
    role: 'orchestrator',
    instructions: 'Classify and answer if read_inference',
    options: { inspect: 'Inspect', read_inference: 'Answer' },
    includeAnswer: true,
    state: { text: 'How many lines in Vision?' },
  };
  const first = await gateway(q);
  assert.equal(first.choice, 'read_inference');
  assert.equal(first.answer, 'Vision has 90 lines.');
  const rf = bodies[0]!.response_format as { json_schema: { name: string; schema: { required: string[] } } };
  assert.equal(rf.json_schema.name, 'proposal_with_answer');
  assert.deepEqual(rf.json_schema.schema.required, ['choice', 'answer']);

  const second = await gateway(q);
  assert.equal(second.choice, 'inspect');
  assert.equal('answer' in second, false);

  await assert.rejects(gateway(q), { message: 'Invalid ChatCompletions response' });
});

test('chatCompletions and subq honor per-question maxTokens and reasoningEffort overrides and reject invalid maxTokens', async () => {
  const bodies: Record<string, unknown>[] = [];
  const gateway = chatCompletions({
    url: 'https://api.subq.ai/v1/chat/completions',
    key: 'k',
    model: 'subq-savant-1.5',
    reasoningEffort: 'medium',
    maxTokens: 2048,
    post: async (_url, init) => {
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ answer: 'ok' }) } }],
        usage: { prompt_tokens: 10, completion_tokens: 4 },
      });
    },
    deadline: signal,
  });

  await gateway({ role: 'orchestrator', instructions: 'Default', state: {} });
  assert.equal(bodies[0]!['reasoning_effort'], 'medium');
  assert.equal(bodies[0]!['max_tokens'], 2048);

  await gateway({ role: 'orchestrator', instructions: 'Tight', state: {}, reasoningEffort: 'low', maxTokens: 512 });
  assert.equal(bodies[1]!['reasoning_effort'], 'low');
  assert.equal(bodies[1]!['max_tokens'], 512);

  await assert.rejects(
    gateway({ role: 'orchestrator', instructions: 'Bad', state: {}, maxTokens: 0 }),
    /Invalid maxTokens/,
  );
  assert.throws(
    () =>
      chatCompletions({
        url: 'https://api.subq.ai/v1/chat/completions',
        key: 'k',
        model: 'm',
        maxTokens: -1,
        post: async () => Response.json({}),
        deadline: signal,
      }),
    /Invalid maxTokens/,
  );

  const subqBodies: Record<string, unknown>[] = [];
  const subqGw = subq(
    'k',
    async (_url, init) => {
      subqBodies.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ answer: 'ok' }) } }],
        usage: { prompt_tokens: 10, completion_tokens: 4 },
      });
    },
    signal,
  );
  await subqGw({ role: 'orchestrator', instructions: 'Bounded', state: {}, reasoningEffort: 'high', maxTokens: 768 });
  assert.equal(subqBodies[0]!['reasoning_effort'], 'high');
  assert.equal(subqBodies[0]!['max_tokens'], 768);
});
