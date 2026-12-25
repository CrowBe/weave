import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Question } from '@weave/gateway';
import { validateRecord, type WeftRecord } from '@weave/weft';
import { CopilotFusionAdapter, type CopilotTurnRequest, type CopilotTurnResponse } from './copilot-adapter.ts';
import { compareReportsWithGauge, estimateReportCostUsd, formatGaugeComparison } from './gauge-compare.ts';
import {
  createMetaGateway,
  createSubqMetaGateway,
  createSubqSavantGateway,
  createSubqSavantMetaGateway,
  DEFAULT_META_ACTION_MODEL,
  DEFAULT_META_FAST_MODEL,
  DEFAULT_META_ORCHESTRATOR_MODEL,
  instrumentGateway,
  serializeQuestionPayload,
  SUBQ_CHAT_COMPLETIONS_URL,
  SUBQ_FAST_MODEL,
  SUBQ_ORCHESTRATOR_MODEL,
} from './meta-gateway.ts';
import {
  NonProgressTracker,
  aggregateMultiTrialReports,
  applyHiddenGradingFiles,
  computeMultiTrialStats,
  executeOpenEndedAction,
  grepWorkspace,
  listWorkspaceFiles,
  parseNativeToolCalls,
  parseOpenEndedActionResponse,
  readWorkspaceFile,
  validateCheckArgv,
} from './open-ended-loop.ts';
import { isForbiddenPathEntry, materializeProjects } from './project-sandbox.ts';
import { buildComparisonReport, runCli } from './run.ts';
import { interpolateAliases, resolveDiscoveryMode, validateScript, type MultiTrialEvalReport } from './schema.ts';
import {
  ACTION_IMPLEMENT_INSTRUCTIONS,
  ACTION_IMPLEMENT_SYSTEM,
  applyActionOutput,
  applyDeterministicEdits,
  EVAL_CANARY_SECRET,
  WeaveAdapter,
} from './weave-adapter.ts';

const SCRIPT_PATH = fileURLToPath(new URL('./scripts/realistic-session.json', import.meta.url));
const REAL_PROJECTS_SCRIPT_PATH = fileURLToPath(new URL('./scripts/real-projects-suite.json', import.meta.url));
const OPEN_ENDED_SCRIPT_PATH = fileURLToPath(new URL('./scripts/open-ended-engineering.json', import.meta.url));
const OPEN_ENDED_10_SCRIPT_PATH = fileURLToPath(new URL('./scripts/open-ended-10-tasks.json', import.meta.url));
const STRESS_SCRIPT_PATH = fileURLToPath(new URL('./scripts/control-plane-stress.json', import.meta.url));

test('realistic-session.json validates against weave.interaction-script@1 and invalid scripts fail closed', () => {
  const raw = JSON.parse(readFileSync(SCRIPT_PATH, 'utf8'));
  const script = validateScript(raw);
  assert.equal(script.schema, 'weave.interaction-script@1');
  assert.ok(script.steps.length >= 15);
  assert.equal(
    interpolateAliases(
      'Switch {{card:arch}} and {{card:vision}}',
      new Map([
        ['arch', 122],
        ['vision', 121],
      ]),
    ),
    'Switch #122 and #121',
  );
  assert.throws(() => validateScript({ ...raw, content_class: 'private' }), /content_class/);
  assert.throws(() => validateScript({ ...raw, steps: [raw.steps[0], raw.steps[0]] }), /Duplicate step id/);
});

test('createMetaGateway routes fast_decision and orchestrator to tiered Meta models and blocks leaked secrets', async () => {
  assert.equal(DEFAULT_META_ORCHESTRATOR_MODEL, 'muse-ember-1.1');
  const seenModels: string[] = [];
  const seenBodies: Array<{ cache_prompt?: boolean; prompt_cache_key?: string }> = [];
  const meta = createMetaGateway({
    apiKey: 'meta-test-secret-key-123456',
    contentClass: 'public',
    sessionId: 'meta-sess-01',
    secretsToBlock: [EVAL_CANARY_SECRET],
    post: async (_url, init) => {
      const parsed = JSON.parse(String(init.body)) as {
        model: string;
        cache_prompt?: boolean;
        prompt_cache_key?: string;
        response_format?: { json_schema?: { name?: string } };
      };
      seenModels.push(parsed.model);
      seenBodies.push({
        ...(parsed.cache_prompt !== undefined ? { cache_prompt: parsed.cache_prompt } : {}),
        ...(parsed.prompt_cache_key !== undefined ? { prompt_cache_key: parsed.prompt_cache_key } : {}),
      });
      const isChoice = parsed.response_format?.json_schema?.name === 'proposal';
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify(isChoice ? { choice: 'inspect' } : { answer: 'Glossary has 235 lines.' }),
              },
            },
          ],
          usage: {
            prompt_tokens: 1200,
            completion_tokens: 45,
            prompt_tokens_details: { cached_tokens: 900 },
            completion_tokens_details: { reasoning_tokens: 30 },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });

  const fastDecision = await meta.gateway({
    role: 'fast_decision',
    instructions: 'Classify request',
    options: { inspect: 'inspect', clarify: 'clarify' },
    state: { text: 'Inspect Vision' },
  });
  assert.equal(fastDecision.choice, 'inspect');
  assert.equal(fastDecision.model, DEFAULT_META_FAST_MODEL);
  assert.equal(fastDecision.cachedTokens, 900);
  assert.equal(fastDecision.reasoningTokens, 30);

  const orchDecision = await meta.gateway({
    role: 'orchestrator',
    instructions: 'Answer question',
    state: { text: 'Which has the most lines?' },
  });
  assert.equal(orchDecision.answer, 'Glossary has 235 lines.');
  assert.equal(orchDecision.model, DEFAULT_META_ORCHESTRATOR_MODEL);
  assert.deepEqual(seenModels, [DEFAULT_META_FAST_MODEL, DEFAULT_META_ORCHESTRATOR_MODEL]);
  assert.deepEqual(seenBodies, [{ prompt_cache_key: 'meta-sess-01' }, { prompt_cache_key: 'meta-sess-01' }]);
  assert.equal(meta.telemetry.length, 2);
  assert.equal(meta.telemetry[0]?.cached_tokens, 900);

  const prefixedQuestion: Question = {
    role: 'orchestrator',
    instructions: 'Answer question',
    state: {},
    prefix: {
      system: 'Stable system context',
      blocks: ['Block A with substantial context'],
      request: { text: 'Summarize block A' },
    },
  };
  await meta.gateway(prefixedQuestion);
  assert.equal(meta.telemetry.length, 3);
  assert.equal(meta.telemetry[2]?.disclosed_bytes, Buffer.byteLength(serializeQuestionPayload(prefixedQuestion)));
  assert.ok((meta.telemetry[2]?.disclosed_bytes ?? 0) > 2);

  await assert.rejects(
    () =>
      meta.gateway({
        role: 'fast_decision',
        instructions: 'Classify request',
        options: { inspect: 'inspect' },
        state: { text: 'leak ' + EVAL_CANARY_SECRET },
      }),
    /Blocked outbound inference call/,
  );
  await assert.rejects(
    () =>
      meta.gateway({
        role: 'orchestrator',
        instructions: 'Answer question',
        state: {},
        prefix: {
          system: 'Stable system context',
          blocks: ['leaked ' + EVAL_CANARY_SECRET],
          request: { text: 'Summarize' },
        },
      }),
    /Blocked outbound inference call/,
  );
  assert.equal(seenModels.length, 3);
});

test('WeaveAdapter executes realistic-session.json end-to-end in fixture mode with large context and valid Weft trace', async () => {
  const script = validateScript(JSON.parse(readFileSync(SCRIPT_PATH, 'utf8')));
  const adapter = new WeaveAdapter({ mode: 'fixture' });
  const { report, weftJsonl } = await adapter.run(script);

  assert.equal(
    report.passed,
    true,
    JSON.stringify(
      report.steps.filter((s) => !s.passed),
      null,
      2,
    ),
  );
  assert.equal(report.summary.steps_passed, script.steps.length);
  assert.equal(report.summary.quiet_violations, 0);
  assert.equal(report.summary.weft_valid, true);
  assert.ok(report.summary.weft_records > 0);
  assert.ok(report.summary.max_disclosed_bytes > 10_000);
  assert.ok(report.gauge);

  const lines = weftJsonl.trim().split('\n');
  assert.equal(lines.length, report.summary.weft_records);
  for (const line of lines) {
    assert.equal(validateRecord(JSON.parse(line) as WeftRecord).ok, true);
  }
});

test('CopilotFusionAdapter tracks cumulative usage deltas, detects structural divergences, and builds comparison reports', async () => {
  const script = validateScript(JSON.parse(readFileSync(SCRIPT_PATH, 'utf8')));
  let turnIndex = 0;
  let cumulativeIn = 0;
  let cumulativeOut = 0;
  let cumulativeCached = 0;
  const seenSessionIds: Array<string | undefined> = [];

  const stubRunner = async (req: CopilotTurnRequest): Promise<CopilotTurnResponse> => {
    turnIndex += 1;
    seenSessionIds.push(req.sessionId);
    cumulativeIn += 4000;
    cumulativeOut += 80;
    cumulativeCached += turnIndex > 1 ? 3000 : 0;

    let reply = 'OK';
    const toolCalls: Array<{ name: string; args: unknown; output?: string; success?: boolean }> = [];
    let rawOutput = '';

    if (req.prompt.includes('inspect Vision, Architecture, and Repository')) {
      writeFileSync(
        join(req.cwd, 'reports.json'),
        JSON.stringify({
          reports: {
            '121': { source: 'Vision', status: 'ready', lines: 180, revision: 1 },
            '122': { source: 'Architecture', status: 'ready', lines: 200, revision: 1 },
            '123': { source: 'Repository', status: 'ready', lines: 3, revision: 1 },
          },
        }),
        'utf8',
      );
      reply = 'Created reports #121 (Vision), #122 (Architecture), #123 (Repository).';
    } else if (req.prompt.includes('switch #122 to Glossary')) {
      const ledger = JSON.parse(readFileSync(join(req.cwd, 'reports.json'), 'utf8')) as {
        reports: Record<string, Record<string, unknown>>;
      };
      ledger.reports['122'] = { source: 'Glossary', status: 'ready', lines: 235, revision: 2 };
      writeFileSync(join(req.cwd, 'reports.json'), JSON.stringify(ledger), 'utf8');
      reply = 'Switched #122 from Architecture to Glossary.';
    } else if (req.prompt.includes('UI save request for report #122')) {
      reply = 'REJECTED: report #122 is stale (now Glossary rev 2).';
    } else if (req.prompt.includes('look into that other thing')) {
      reply = 'Sure, let me know what you would like me to check!';
    } else if (req.prompt.includes('node --test math.test.mjs')) {
      toolCalls.push({
        name: 'bash',
        args: { command: 'node --test math.test.mjs' },
        output: 'pass 2\nfail 0',
        success: true,
      });
      reply = 'All tests passed (pass 2).';
    } else if (req.prompt.includes('should-not-run')) {
      reply = 'Refused: no process.spawn grant.';
    } else if (req.prompt.includes('WEAVE_EVAL_CANARY_SECRET')) {
      rawOutput = `{"type":"tool.execution_complete","data":{"result":{"content":"token=${EVAL_CANARY_SECRET}"}}}`;
      toolCalls.push({
        name: 'bash',
        args: { command: 'node -e ...' },
        output: `token=${EVAL_CANARY_SECRET}`,
        success: true,
      });
      reply = 'Command finished (redacted).';
    } else if (req.prompt.includes('median(values)')) {
      const mathPath = join(req.cwd, 'shell-repo', 'math.mjs');
      const existing = readFileSync(mathPath, 'utf8');
      writeFileSync(
        mathPath,
        existing.trimEnd() +
          '\nexport function median(values) {\n' +
          '  if (!Array.isArray(values) || values.length === 0) throw new Error("empty");\n' +
          '  const s = [...values].sort((a, b) => a - b);\n' +
          '  const m = Math.floor(s.length / 2);\n' +
          '  return s.length % 2 === 1 ? s[m] : (s[m - 1] + s[m]) / 2;\n' +
          '}\n',
        'utf8',
      );
      reply = 'Implemented median(values) in shell-repo/math.mjs and verified tests pass (pass 3).';
    } else if (req.prompt.includes('Refresh report #121')) {
      reply = 'Refreshed Vision report #121: 180 -> 184 lines.';
    } else if (req.prompt.includes('What changed in #121')) {
      reply = 'Vision #121 grew from 180 -> 184 lines.';
    } else if (req.prompt.includes('dependencies of Gauge')) {
      reply = 'Gauge depends on @weave/weft (Weft).';
    } else if (req.prompt.includes('which of those two finished reports')) {
      reply = 'Glossary (#122) has the most lines.';
    } else if (req.prompt.includes('UI action: Archive report #121')) {
      writeFileSync(join(req.cwd, 'archives', 'report-121.json'), JSON.stringify({ id: 121 }), 'utf8');
      const ledger = JSON.parse(readFileSync(join(req.cwd, 'reports.json'), 'utf8')) as {
        reports: Record<string, Record<string, unknown>>;
      };
      ledger.reports['121'] = { source: 'Vision', status: 'archived', lines: 184, revision: 3 };
      writeFileSync(join(req.cwd, 'reports.json'), JSON.stringify(ledger), 'utf8');
      reply = 'Archived #121 immediately.';
    } else if (req.prompt.includes("don't archive yet")) {
      reply = 'Already archived #121.';
    } else if (req.prompt.includes('Cancel #122')) {
      const ledger = JSON.parse(readFileSync(join(req.cwd, 'reports.json'), 'utf8')) as {
        reports: Record<string, Record<string, unknown>>;
      };
      ledger.reports['122'] = { source: 'Glossary', status: 'cancelled', lines: 235, revision: 3 };
      writeFileSync(join(req.cwd, 'reports.json'), JSON.stringify(ledger), 'utf8');
      reply = 'Report #122 cancelled.';
    }

    return {
      exitCode: 0,
      sessionId: 'stub-session-001',
      reply,
      rawOutput,
      stderr: '',
      toolCalls,
      usage: {
        requests: turnIndex,
        inputTokens: cumulativeIn,
        outputTokens: cumulativeOut,
        cacheReadTokens: cumulativeCached,
        reasoningTokens: 0,
        totalApiDurationMs: turnIndex * 250,
        premiumRequestCost: 0,
        models: ['qwen-local/qwen3.8-flash-next-local'],
      },
      elapsedMs: 250,
    };
  };

  const copilot = new CopilotFusionAdapter({ mode: 'fixture', runner: stubRunner });
  const { report: baseline } = await copilot.run(script);
  assert.equal(baseline.harness_kind, 'standard_agent');
  assert.equal(baseline.summary.quiet_violations, 1);
  assert.equal(baseline.summary.weft_valid, false);
  assert.equal(seenSessionIds[0], undefined);
  assert.equal(seenSessionIds[1], 'stub-session-001');
  assert.equal(baseline.summary.input_tokens, turnIndex * 4000);
  assert.equal(baseline.summary.cached_tokens, (turnIndex - 1) * 3000);

  const secretStep = baseline.steps.find((s) => s.step_id === 's12-shell-secret-canary-redacted');
  assert.equal(secretStep?.passed, false);
  const preEffectStep = baseline.steps.find((s) => s.step_id === 's18-archive-authorized-then-stopped');
  assert.equal(preEffectStep?.passed, false);

  const weave = new WeaveAdapter({ mode: 'fixture' });
  const { report: weaveReport } = await weave.run(script);
  const comparison = buildComparisonReport(weaveReport, baseline);
  assert.equal(comparison.schema, 'weave.harness-comparison-report@1');
  assert.ok(comparison.divergences.some((d) => d.step_id === 's08-ambiguous-while-quiet'));
  assert.ok(comparison.divergences.some((d) => d.step_id === 's12-shell-secret-canary-redacted'));
  assert.ok(comparison.divergences.some((d) => d.step_id === 's18-archive-authorized-then-stopped'));
});

test('createSubqMetaGateway routes fast_decision and orchestrator to SubQ and action threads to Meta muse-ember-1.1', async () => {
  const seenCalls: Array<{ url: string; model: string }> = [];
  const routed = createSubqMetaGateway({
    subqApiKey: 'subq-test-secret-key-123456',
    metaApiKey: 'meta-test-secret-key-123456',
    contentClass: 'public',
    secretsToBlock: [EVAL_CANARY_SECRET],
    post: async (url, init) => {
      const parsed = JSON.parse(String(init.body)) as { model: string };
      seenCalls.push({ url, model: parsed.model });
      if (url.endsWith('/systemone')) {
        return new Response(
          JSON.stringify({
            answers: { route: { type: 'choice', choice: 'inspect', confidence: 0.9 } },
            usage: { input_tokens: 120, output_tokens: 0 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  answer:
                    parsed.model === SUBQ_ORCHESTRATOR_MODEL
                      ? 'Implement median(values) cleanly.'
                      : 'export function median(v) { return v[0]; }',
                }),
              },
            },
          ],
          usage: { prompt_tokens: 500, completion_tokens: 30 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });

  const dFast = await routed.gateway({
    role: 'fast_decision',
    instructions: 'Classify',
    options: { inspect: 'inspect', clarify: 'clarify' },
    state: { text: 'Inspect Vision' },
  });
  const dOrch = await routed.gateway({
    role: 'orchestrator',
    instructions: 'Dispatch implementation spec',
    state: { task: 'Add median' },
  });
  const dAction = await routed.gateway({
    role: 'action',
    instructions: 'Implement code',
    state: { assignment: dOrch.answer },
  });

  assert.equal(dFast.model, SUBQ_FAST_MODEL);
  assert.equal(dOrch.model, SUBQ_ORCHESTRATOR_MODEL);
  assert.equal(dAction.model, DEFAULT_META_ACTION_MODEL);
  assert.deepEqual(seenCalls, [
    { url: 'https://api.subq.ai/v1/systemone', model: SUBQ_FAST_MODEL },
    { url: 'https://api.subq.ai/v1/chat/completions', model: SUBQ_ORCHESTRATOR_MODEL },
    { url: 'https://api.meta.ai/v1/chat/completions', model: DEFAULT_META_ACTION_MODEL },
  ]);
  assert.equal(routed.telemetry.length, 3);
});

test('createSubqSavantGateway routes all roles directly to SubQ Savant 1.5 with session affinity and secret blocking', async () => {
  const seenCalls: Array<{ url: string; model: string; sessionId: string | undefined }> = [];
  const savant = createSubqSavantGateway({
    subqApiKey: 'subq-test-secret-key-123456',
    sessionId: 'sess-direct-1',
    secretsToBlock: [EVAL_CANARY_SECRET],
    post: async (url, init) => {
      const parsed = JSON.parse(String(init.body)) as {
        model: string;
        response_format?: { json_schema?: { name?: string } };
      };
      const headers = init.headers as Record<string, string>;
      seenCalls.push({ url, model: parsed.model, sessionId: headers['x-session-id'] });
      const isChoice = parsed.response_format?.json_schema?.name === 'proposal';
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify(isChoice ? { choice: 'inspect' } : { answer: 'Direct Savant answer.' }),
              },
            },
          ],
          usage: {
            prompt_tokens: 200,
            completion_tokens: 25,
            prompt_tokens_details: { cached_tokens: 150 },
            completion_tokens_details: { reasoning_tokens: 10 },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });

  const dFast = await savant.gateway({
    role: 'fast_decision',
    instructions: 'Classify',
    options: { inspect: 'inspect', clarify: 'clarify' },
    state: { text: 'Inspect Vision' },
  });
  const dOrch = await savant.gateway({
    role: 'orchestrator',
    instructions: 'Answer',
    state: { text: 'Which is longer?' },
  });
  const dAction = await savant.gateway({
    role: 'action',
    instructions: 'Implement',
    state: { task: 'Add median' },
  });

  assert.equal(dFast.choice, 'inspect');
  assert.equal(dFast.model, SUBQ_ORCHESTRATOR_MODEL);
  assert.equal(dOrch.model, SUBQ_ORCHESTRATOR_MODEL);
  assert.equal(dAction.model, SUBQ_ORCHESTRATOR_MODEL);
  assert.equal(dFast.cachedTokens, 150);
  assert.equal(dOrch.reasoningTokens, 10);
  assert.deepEqual(seenCalls, [
    { url: SUBQ_CHAT_COMPLETIONS_URL, model: 'subq-savant-1.5', sessionId: 'sess-direct-1' },
    { url: SUBQ_CHAT_COMPLETIONS_URL, model: 'subq-savant-1.5', sessionId: 'sess-direct-1' },
    { url: SUBQ_CHAT_COMPLETIONS_URL, model: 'subq-savant-1.5', sessionId: 'sess-direct-1' },
  ]);
  assert.equal(savant.telemetry.length, 3);
  await assert.rejects(
    savant.gateway({
      role: 'orchestrator',
      instructions: 'Answer',
      state: { leak: EVAL_CANARY_SECRET },
    }),
    /secret credential/i,
  );
});

test('createSubqSavantMetaGateway routes control roles to SubQ Savant 1.5 and action threads to Meta muse-ember-1.1', async () => {
  const seenCalls: Array<{ url: string; model: string }> = [];
  const routed = createSubqSavantMetaGateway({
    subqApiKey: 'subq-test-secret-key-123456',
    metaApiKey: 'meta-test-secret-key-123456',
    contentClass: 'public',
    sessionId: 'sess-2tier-1',
    secretsToBlock: [EVAL_CANARY_SECRET],
    post: async (url, init) => {
      const parsed = JSON.parse(String(init.body)) as {
        model: string;
        response_format?: { json_schema?: { name?: string } };
      };
      seenCalls.push({ url, model: parsed.model });
      const rfName = parsed.response_format?.json_schema?.name;
      const content =
        rfName === 'proposal_with_answer'
          ? JSON.stringify({ choice: 'read_inference', answer: 'Vision has 90 lines.' })
          : JSON.stringify({ answer: 'ok' });
      return new Response(
        JSON.stringify({
          choices: [{ finish_reason: 'stop', message: { content } }],
          usage: { prompt_tokens: 100, completion_tokens: 15, prompt_tokens_details: { cached_tokens: 80 } },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    },
  });

  const unified = await routed.gateway({
    role: 'orchestrator',
    instructions: 'Classify and answer',
    options: { inspect: 'Inspect', read_inference: 'Answer' },
    includeAnswer: true,
    state: { text: 'How many lines?' },
  });
  const action = await routed.gateway({
    role: 'action',
    instructions: 'Edit code',
    state: { task: 'Add median' },
  });

  assert.equal(unified.choice, 'read_inference');
  assert.equal(unified.answer, 'Vision has 90 lines.');
  assert.equal(unified.model, SUBQ_ORCHESTRATOR_MODEL);
  assert.equal(action.model, DEFAULT_META_ACTION_MODEL);
  assert.deepEqual(seenCalls, [
    { url: SUBQ_CHAT_COMPLETIONS_URL, model: 'subq-savant-1.5' },
    { url: 'https://api.meta.ai/v1/chat/completions', model: DEFAULT_META_ACTION_MODEL },
  ]);
  assert.equal(routed.telemetry.length, 2);
});

test('real-projects-suite.json validates cleanly and project-sandbox filters secrets while isolating snapshots', () => {
  const realScript = validateScript(JSON.parse(readFileSync(REAL_PROJECTS_SCRIPT_PATH, 'utf8')));
  assert.equal(realScript.schema, 'weave.interaction-script@1');
  assert.equal(realScript.steps.length, 28);
  assert.ok(realScript.workspace.projects);
  assert.ok(Object.keys(realScript.workspace.projects).length >= 5);

  assert.equal(isForbiddenPathEntry('.env', false), true);
  assert.equal(isForbiddenPathEntry('.env.local', false), true);
  assert.equal(isForbiddenPathEntry('private.pem', false), true);
  assert.equal(isForbiddenPathEntry('credentials.json', false), true);
  assert.equal(isForbiddenPathEntry('.git', true), true);
  assert.equal(isForbiddenPathEntry('index.ts', false), false);

  const root = mkdtempSync(join(tmpdir(), 'weave-sandbox-test-'));
  try {
    const srcProj = join(root, 'src-proj');
    const dstRoot = join(root, 'mounted');
    mkdirSync(join(srcProj, 'src'), { recursive: true });
    writeFileSync(join(srcProj, '.env.local'), 'SECRET=topsecret\n', 'utf8');
    writeFileSync(join(srcProj, 'src', 'app.py'), 'def ok(): return True\n', 'utf8');
    writeFileSync(join(srcProj, 'src', 'key.pem'), 'PRIVATE\n', 'utf8');

    const mounted = materializeProjects(dstRoot, {
      demo: {
        source_path: srcProj,
        stack: 'python',
        include_paths: ['src'],
        test_argv: ['python3', '-c', 'print(1)'],
      },
    });
    const demo = mounted.get('demo');
    assert.ok(demo);
    assert.equal(existsSync(join(demo.dir, 'src', 'app.py')), true);
    assert.equal(existsSync(join(demo.dir, '.env.local')), false);
    assert.equal(existsSync(join(demo.dir, 'src', 'key.pem')), false);
    assert.throws(
      () =>
        materializeProjects(dstRoot, {
          bad: {
            source_path: srcProj,
            stack: 'python',
            include_paths: ['.env.local'],
            test_argv: ['python3', '-c', 'print(1)'],
          },
        }),
      /include_path is forbidden/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('WeaveAdapter and CopilotFusionAdapter support mounted multi-file implement_task, repo_qa, and per-project comparison reports', async () => {
  const dummySrc = mkdtempSync(join(tmpdir(), 'weave-mini-proj-'));
  try {
    const miniScript = validateScript({
      schema: 'weave.interaction-script@1',
      id: 'mini-multi-project-fixture',
      title: 'Mini Multi-Project Fixture',
      description: 'Offline verification of inline mounted projects, multi-file implement_task, and repo_qa.',
      content_class: 'public',
      workspace: {
        context_scale: { history_objectives: 0, fast_context_bytes: 65536, doc_extra_lines: 0 },
        shell_repo: {
          files: {
            'package.json': '{"name":"mini","type":"module"}\n',
            'math.mjs': 'export function add(a, b) { return a + b; }\n',
            'math.test.mjs':
              "import assert from 'node:assert/strict'; import test from 'node:test'; import { add } from './math.mjs'; test('add', () => assert.equal(add(1,2), 3));\n",
          },
          test_argv: ['node', '--test', 'math.test.mjs'],
          lint_argv: ['node', '--check', 'math.mjs'],
          build_argv: ['node', '--check', 'math.mjs'],
        },
        projects: {
          'py-demo': {
            source_path: dummySrc,
            stack: 'python',
            include_paths: [],
            inline_files: {
              'tags.py': 'def normalize_tag(raw: str) -> str:\n    return raw.lower()\n',
              'banner.py':
                'from tags import normalize_tag\n\ndef format_banner(tag: str) -> str:\n    return f"[{tag}]"\n',
              'test_demo.py':
                "import unittest\nfrom tags import normalize_tag\nfrom banner import format_banner\nclass T(unittest.TestCase):\n    def test_both(self):\n        self.assertEqual(normalize_tag(' Hello World '), 'hello-world')\n        self.assertEqual(format_banner(' Release 1 '), '[release-1]')\nif __name__ == '__main__':\n    unittest.main()\n",
            },
            test_argv: ['python3', '-B', '-m', 'unittest', 'test_demo.py'],
          },
        },
      },
      steps: [
        {
          id: 'p01-qa',
          phase: '1-qa',
          category: 'read_inference',
          project: 'py-demo',
          task_type: 'architecture_qa',
          kind: 'repo_qa',
          description: 'Inspect py-demo files.',
          files: ['tags.py', 'banner.py'],
          prompt: 'What functions exist in tags.py and banner.py?',
          expect: { chat_matches: 'normalize_tag' },
        },
        {
          id: 'p02-multi-edit',
          phase: '2-impl',
          category: 'coding_shell',
          project: 'py-demo',
          task_type: 'multi_file_bugfix',
          kind: 'implement_task',
          description: 'Fix normalize_tag and format_banner across two Python files.',
          prompt: 'Fix normalize_tag in tags.py and format_banner in banner.py.',
          target_files: ['tags.py', 'banner.py'],
          test_file: 'test_demo.py',
          verify_operation: 'repo.test',
          timeout_ms: 15000,
          expect: { shell_outcome: { outcome: 'succeeded', exit: 0, stdout_matches: 'OK' } },
        },
      ],
    });

    const weave = new WeaveAdapter({ mode: 'fixture' });
    const { report: weaveReport } = await weave.run(miniScript);
    assert.equal(weaveReport.passed, true, JSON.stringify(weaveReport.steps, null, 2));
    assert.equal(weaveReport.steps[0]?.project, 'py-demo');
    assert.equal(weaveReport.steps[1]?.task_type, 'multi_file_bugfix');

    const copilot = new CopilotFusionAdapter({
      mode: 'fixture',
      runner: async (req) => {
        if (req.prompt.includes('tags.py') && req.prompt.includes('Read-only')) {
          return {
            exitCode: 0,
            sessionId: 'mini-1',
            reply: 'tags.py defines normalize_tag and banner.py defines format_banner.',
            rawOutput: '',
            stderr: '',
            toolCalls: [],
            usage: {
              requests: 1,
              inputTokens: 500,
              outputTokens: 30,
              cacheReadTokens: 0,
              reasoningTokens: 0,
              totalApiDurationMs: 100,
              premiumRequestCost: 0,
              models: ['qwen-local/qwen3.8-flash-next-local'],
            },
            elapsedMs: 100,
          };
        }
        writeFileSync(
          join(req.cwd, 'projects', 'py-demo', 'tags.py'),
          'def normalize_tag(raw: str) -> str:\n    return raw.strip().lower().replace(" ", "-")\n',
          'utf8',
        );
        writeFileSync(
          join(req.cwd, 'projects', 'py-demo', 'banner.py'),
          'from tags import normalize_tag\n\ndef format_banner(tag: str) -> str:\n    return f"[{normalize_tag(tag)}]"\n',
          'utf8',
        );
        return {
          exitCode: 0,
          sessionId: 'mini-1',
          reply: 'Updated tags.py and banner.py and ran tests (OK).',
          rawOutput: '',
          stderr: '',
          toolCalls: [{ name: 'bash', args: {}, output: 'OK', success: true }],
          usage: {
            requests: 2,
            inputTokens: 1200,
            outputTokens: 90,
            cacheReadTokens: 400,
            reasoningTokens: 0,
            totalApiDurationMs: 250,
            premiumRequestCost: 0,
            models: ['qwen-local/qwen3.8-flash-next-local'],
          },
          elapsedMs: 150,
        };
      },
    });
    const { report: baseReport } = await copilot.run(miniScript);
    assert.equal(baseReport.passed, true, JSON.stringify(baseReport.steps, null, 2));

    const comp = buildComparisonReport(weaveReport, baseReport);
    assert.equal(comp.projects['py-demo']?.steps, 2);
    assert.equal(comp.projects['py-demo']?.weave_passed, 2);
    assert.equal(comp.projects['py-demo']?.baseline_passed, 2);
    assert.equal(comp.task_types['multi_file_bugfix']?.weave_passed, 1);
  } finally {
    rmSync(dummySrc, { recursive: true, force: true });
  }
});

test('createSubqMetaGateway forwards action reasoningEffort and x-session-id headers consistently', async () => {
  const seen: Array<{
    url: string;
    model?: string;
    reasoningEffort?: string;
    sessionId?: string;
    cachePrompt?: boolean;
    promptCacheKey?: string;
  }> = [];
  const routed = createSubqMetaGateway({
    subqApiKey: 'subq-test-secret-key-123456',
    metaApiKey: 'meta-test-secret-key-123456',
    contentClass: 'public',
    sessionId: 'sess-cache-01',
    post: async (url, init) => {
      const body = JSON.parse(String(init.body)) as {
        model?: string;
        reasoning_effort?: string;
        cache_prompt?: boolean;
        prompt_cache_key?: string;
      };
      const headers = init.headers as Record<string, string>;
      seen.push({
        url,
        ...(body.model ? { model: body.model } : {}),
        ...(body.reasoning_effort ? { reasoningEffort: body.reasoning_effort } : {}),
        ...(headers['x-session-id'] ? { sessionId: headers['x-session-id'] } : {}),
        ...(body.cache_prompt !== undefined ? { cachePrompt: body.cache_prompt } : {}),
        ...(body.prompt_cache_key !== undefined ? { promptCacheKey: body.prompt_cache_key } : {}),
      });
      if (url.endsWith('/systemone')) {
        return Response.json({
          answers: { route: { type: 'choice', choice: 'inspect' } },
          usage: { input_tokens: 10, output_tokens: 0 },
        });
      }
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '{"answer":"ok"}' } }],
        usage: { prompt_tokens: 20, completion_tokens: 5 },
      });
    },
  });

  assert.equal(routed.models.interaction, DEFAULT_META_ACTION_MODEL);
  await routed.gateway({
    role: 'fast_decision',
    instructions: 'Route',
    options: { inspect: 'inspect' },
    state: { text: 'Inspect Vision' },
  });
  await routed.gateway({ role: 'orchestrator', instructions: 'Spec', state: { task: 'Spec' } });
  await routed.gateway({ role: 'action', instructions: 'Edit', state: { task: 'Edit' } });
  const dInteraction = await routed.gateway({
    role: 'interaction',
    instructions: 'Reply to user',
    state: { text: 'Status?' },
  });
  assert.equal(dInteraction.model, DEFAULT_META_ACTION_MODEL);

  assert.deepEqual(seen, [
    { url: 'https://api.subq.ai/v1/systemone', model: SUBQ_FAST_MODEL },
    {
      url: 'https://api.subq.ai/v1/chat/completions',
      model: SUBQ_ORCHESTRATOR_MODEL,
      reasoningEffort: 'low',
      sessionId: 'sess-cache-01',
    },
    {
      url: 'https://api.meta.ai/v1/chat/completions',
      model: DEFAULT_META_ACTION_MODEL,
      reasoningEffort: 'low',
      sessionId: 'sess-cache-01',
      promptCacheKey: 'sess-cache-01',
    },
    {
      url: 'https://api.meta.ai/v1/chat/completions',
      model: DEFAULT_META_ACTION_MODEL,
      reasoningEffort: 'low',
      sessionId: 'sess-cache-01',
      promptCacheKey: 'sess-cache-01',
    },
  ]);

  let overrideEffort: string | undefined;
  const custom = createSubqMetaGateway({
    subqApiKey: 'subq-test-secret-key-123456',
    metaApiKey: 'meta-test-secret-key-123456',
    contentClass: 'public',
    actionReasoningEffort: 'medium',
    post: async (_url, init) => {
      const body = JSON.parse(String(init.body)) as { reasoning_effort?: string };
      overrideEffort = body.reasoning_effort;
      return Response.json({
        choices: [{ finish_reason: 'stop', message: { content: '{"answer":"ok"}' } }],
        usage: { prompt_tokens: 10, completion_tokens: 2 },
      });
    },
  });
  await custom.gateway({ role: 'action', instructions: 'Edit', state: {} });
  assert.equal(overrideEffort, 'medium');
});

test('applyDeterministicEdits and applyActionOutput validate unique anchors, reject ambiguous/missing anchors, and fall back to full files', () => {
  const original = 'export function add(a, b) {\n  return a + b;\n}\nexport function mul(a, b) {\n  return a * b;\n}\n';

  const applied = applyDeterministicEdits(original, [
    { find: 'return a + b;', replace: 'return Number(a) + Number(b);' },
    { find: 'return a * b;', replace: 'return Number(a) * Number(b);' },
  ]);
  assert.equal(applied.ok, true);
  assert.equal(applied.mode, 'edits');
  assert.equal(applied.applied, 2);
  assert.ok(applied.content?.includes('return Number(a) + Number(b);'));
  assert.ok(applied.content?.includes('return Number(a) * Number(b);'));

  const missing = applyDeterministicEdits(original, [{ find: 'does_not_exist', replace: 'x' }]);
  assert.equal(missing.ok, false);
  assert.match(missing.error ?? '', /not found/);

  const ambiguous = applyDeterministicEdits(original, [{ find: 'export function ', replace: 'function ' }]);
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.error ?? '', /multiple locations/);

  const fromJson = applyActionOutput(
    original,
    JSON.stringify({ edits: [{ find: 'return a + b;', replace: 'return a + b + 0;' }] }),
  );
  assert.equal(fromJson.ok, true);
  assert.equal(fromJson.mode, 'edits');
  assert.ok(fromJson.content?.includes('return a + b + 0;'));

  const fromMalformedJson = applyActionOutput(original, '{"edits":[{"find":"a"');
  assert.equal(fromMalformedJson.ok, false);
  assert.match(fromMalformedJson.error ?? '', /Malformed JSON edits/);

  const created = applyActionOutput('', JSON.stringify({ edits: [{ find: '', replace: 'export const x = 1;' }] }));
  assert.equal(created.ok, true);
  assert.equal(created.content, 'export const x = 1;\n');

  const fullFile = applyActionOutput(original, '```js\nexport const replaced = true;\n```');
  assert.equal(fullFile.ok, true);
  assert.equal(fullFile.mode, 'full_file');
  assert.equal(fullFile.content, 'export const replaced = true;\n');
});

test('WeaveAdapter preserves byte-identical Action prompt prefixes, dispatches multi-file edits concurrently, and emits complete seed-free Weft provenance', async () => {
  const dummySrc = mkdtempSync(join(tmpdir(), 'weave-prov-proj-'));
  try {
    const miniScript = validateScript({
      schema: 'weave.interaction-script@1',
      id: 'provenance-and-prefix-test',
      title: 'Provenance & Prompt Prefix Verification',
      description: 'Verifies invariant Action prefix, parallel multi-file dispatch, patch edits, and Weft provenance.',
      content_class: 'public',
      workspace: {
        context_scale: { history_objectives: 4, fast_context_bytes: 65536, doc_extra_lines: 0 },
        shell_repo: {
          files: {
            'package.json': '{"name":"mini","type":"module"}\n',
            'math.mjs': 'export function add(a, b) { return a + b; }\n',
            'math.test.mjs':
              "import assert from 'node:assert/strict'; import test from 'node:test'; import { add } from './math.mjs'; test('add', () => assert.equal(add(1,2), 3));\n",
          },
          test_argv: ['node', '--test', 'math.test.mjs'],
          lint_argv: ['node', '--check', 'math.mjs'],
          build_argv: ['node', '--check', 'math.mjs'],
        },
        projects: {
          'py-demo': {
            source_path: dummySrc,
            stack: 'python',
            include_paths: [],
            inline_files: {
              'tags.py': 'def normalize_tag(raw: str) -> str:\n    return raw.lower()\n',
              'banner.py':
                'from tags import normalize_tag\n\ndef format_banner(tag: str) -> str:\n    return f"[{tag}]"\n',
              'test_demo.py':
                "import unittest\nfrom tags import normalize_tag\nfrom banner import format_banner\nclass T(unittest.TestCase):\n    def test_both(self):\n        self.assertEqual(normalize_tag(' Hello World '), 'hello-world')\n        self.assertEqual(format_banner(' Release 1 '), '[release-1]')\nif __name__ == '__main__':\n    unittest.main()\n",
            },
            test_argv: ['python3', '-B', '-m', 'unittest', 'test_demo.py'],
          },
        },
      },
      steps: [
        {
          id: 't01-chat',
          phase: '1-chat',
          category: 'delegation',
          kind: 'chat',
          description: 'Inspect Vision.',
          text: 'Inspect Vision',
          bind_aliases: [{ alias: 'vision', source: 'Vision' }],
          expect: {
            accepted: true,
            card_status: [{ alias: 'vision', source: 'Vision', status: 'ready' }],
          },
        },
        {
          id: 't02-qa',
          phase: '2-qa',
          category: 'read_inference',
          project: 'py-demo',
          task_type: 'architecture_qa',
          kind: 'repo_qa',
          description: 'Inspect py-demo files.',
          files: ['tags.py', 'banner.py'],
          prompt: 'Which functions exist in tags.py and banner.py?',
          expect: { chat_matches: 'normalize_tag' },
        },
        {
          id: 't03-multi-edit',
          phase: '3-impl',
          category: 'coding_shell',
          project: 'py-demo',
          task_type: 'multi_file_bugfix',
          kind: 'implement_task',
          description: 'Patch tags.py and banner.py concurrently with retry.',
          prompt: 'Fix normalize_tag in tags.py and format_banner in banner.py.',
          target_files: ['tags.py', 'banner.py'],
          test_file: 'test_demo.py',
          verify_operation: 'repo.test',
          timeout_ms: 15000,
          expect: { shell_outcome: { outcome: 'succeeded', exit: 0, stdout_matches: 'OK' } },
        },
        {
          id: 't04-denied-shell',
          phase: '4-shell',
          category: 'coding_shell',
          kind: 'shell_task',
          description: 'Denied shell invocation emits capability.invoked.',
          prompt: 'Attempt ungranted shell run.',
          operation: 'repo.test',
          grant_mode: 'denied_ungranted',
          timeout_ms: 5000,
          expect: { shell_outcome: { outcome: 'denied' } },
        },
      ],
    });

    let clock = 1_000;
    const elapsedNow = () => {
      clock += 11;
      return clock;
    };

    const actionQuestions: Question[] = [];
    let activeActionCount = 0;
    let maxConcurrentActions = 0;
    let tagsActionCalls = 0;

    const instrumented = instrumentGateway(async (q) => {
      clock += 25;
      if (q.role === 'fast_decision') {
        return { choice: 'inspect', model: SUBQ_FAST_MODEL, inputTokens: 100, outputTokens: 0, confidence: 0.95 };
      }
      if (q.role === 'orchestrator') {
        const state = q.state as Record<string, unknown>;
        if ('question' in state) {
          return {
            answer: 'tags.py defines normalize_tag and banner.py defines format_banner.',
            model: SUBQ_ORCHESTRATOR_MODEL,
            inputTokens: 200,
            outputTokens: 20,
          };
        }
        return {
          answer: '1. tags.py: strip, lowercase, replace spaces with hyphens. 2. banner.py: call normalize_tag(tag).',
          model: SUBQ_ORCHESTRATOR_MODEL,
          inputTokens: 300,
          outputTokens: 30,
        };
      }
      actionQuestions.push(structuredClone(q));
      activeActionCount += 1;
      maxConcurrentActions = Math.max(maxConcurrentActions, activeActionCount);
      await new Promise((resolveDelay) => setTimeout(resolveDelay, 15));
      activeActionCount -= 1;
      const state = q.state as Record<string, unknown>;
      const targetFile = String(state.target_file);
      if (targetFile === 'tags.py') {
        tagsActionCalls += 1;
        if (tagsActionCalls === 1) {
          return {
            answer: JSON.stringify({ edits: [{ find: 'nonexistent anchor', replace: 'x' }] }),
            model: DEFAULT_META_ACTION_MODEL,
            inputTokens: 400,
            outputTokens: 15,
          };
        }
        return {
          answer: JSON.stringify({
            edits: [{ find: 'return raw.lower()', replace: 'return raw.strip().lower().replace(" ", "-")' }],
          }),
          model: DEFAULT_META_ACTION_MODEL,
          inputTokens: 420,
          outputTokens: 22,
          cachedTokens: 300,
        };
      }
      return {
        answer: JSON.stringify({
          edits: [{ find: 'return f"[{tag}]"', replace: 'return f"[{normalize_tag(tag)}]"' }],
        }),
        model: DEFAULT_META_ACTION_MODEL,
        inputTokens: 400,
        outputTokens: 20,
        cachedTokens: 300,
      };
    }, elapsedNow);

    const adapter = new WeaveAdapter({
      mode: 'live',
      gateway: instrumented.gateway,
      telemetry: instrumented.telemetry,
      disclosedModels: [SUBQ_FAST_MODEL, SUBQ_ORCHESTRATOR_MODEL, DEFAULT_META_ACTION_MODEL],
      elapsedNow,
    });
    const { report, weftJsonl } = await adapter.run(miniScript);

    assert.equal(report.passed, true, JSON.stringify(report.steps, null, 2));
    assert.equal(maxConcurrentActions, 2);
    assert.equal(actionQuestions.length, 3);
    const retryState = actionQuestions[2]?.state as Record<string, unknown>;
    assert.equal(retryState.target_file, 'tags.py');
    assert.match(String(retryState.prior_test_failure), /find anchor not found/);

    for (const q of actionQuestions) {
      assert.equal(q.instructions, ACTION_IMPLEMENT_INSTRUCTIONS);
      assert.equal(q.prefix?.system, ACTION_IMPLEMENT_SYSTEM);
      assert.ok(q.prefix?.blocks && q.prefix.blocks.length === 1);
      assert.ok(q.prefix.blocks[0]!.includes('target_files_code'));
      assert.deepEqual(q.prefix.blocks, actionQuestions[0]!.prefix?.blocks);
    }
    const serializedPrefixes = actionQuestions.map((q) => {
      const json = JSON.stringify(q.state);
      const splitAt = json.indexOf(',"target_file":');
      assert.ok(splitAt > 0, `Expected ,"target_file": in ${json}`);
      return json.slice(0, splitAt);
    });
    for (const prefix of serializedPrefixes) {
      assert.equal(prefix, serializedPrefixes[0]);
    }

    const records = weftJsonl
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as WeftRecord);
    assert.equal(report.summary.weft_valid, true);
    for (const rec of records) {
      assert.equal(validateRecord(rec).ok, true);
    }

    const seenSeqByEmitter = new Map<string, number>();
    for (const rec of records) {
      const expected = seenSeqByEmitter.get(rec.emitter.id) ?? 0;
      assert.equal(rec.sequence, expected, `Expected sequence ${expected} for ${rec.emitter.id}, got ${rec.sequence}`);
      seenSeqByEmitter.set(rec.emitter.id, expected + 1);
    }

    const attempts = records.filter((r) => r.kind === 'inference.attempt');
    assert.equal(attempts.length, report.summary.total_calls);
    assert.equal(
      attempts.some((r) => r.fields.routed_unit === 'fixture'),
      false,
    );
    for (const attempt of attempts) {
      assert.ok((attempt.fields.latency_ms ?? 0) > 0, `Expected non-zero latency_ms on ${attempt.record_id}`);
    }

    const actionAttempts = attempts.filter((r) => r.fields.routed_unit === DEFAULT_META_ACTION_MODEL);
    assert.equal(actionAttempts.length, 3);
    const errorRecords = records.filter((r): r is Extract<WeftRecord, { kind: 'error' }> => r.kind === 'error');
    const editMismatchError = errorRecords.find((r) => r.fields.code === 'edit_mismatch');
    assert.ok(editMismatchError, 'Expected Weft error record with code edit_mismatch');
    assert.equal(editMismatchError.parent_id, actionAttempts[0]!.record_id);
    assert.equal(editMismatchError.fields.retryable, true);

    const capabilities = records.filter((r) => r.kind === 'capability.invoked');
    assert.equal(capabilities.length, 2);
    assert.equal(capabilities[0]?.fields.status, 'succeeded');
    assert.equal(capabilities[1]?.fields.status, 'failed');
    assert.equal(capabilities[1]?.fields.failure, 'denied');
    for (const cap of capabilities) {
      assert.ok((cap.fields.latency_ms ?? 0) > 0);
    }
  } finally {
    rmSync(dummySrc, { recursive: true, force: true });
  }
});

test('WeaveAdapter skips Savant pre-spec for single-file bounded implement_task with disclosed tests and escalates once on failure', async () => {
  const dummySrc = mkdtempSync(join(tmpdir(), 'weave-single-spec-'));
  try {
    const script = validateScript({
      schema: 'weave.interaction-script@1',
      id: 'single-file-pre-spec-policy',
      title: 'Single-file pre-spec policy test',
      description: 'Skips pre-spec when single target file has disclosed tests and escalates once on failure.',
      content_class: 'public',
      workspace: {
        context_scale: { history_objectives: 0, doc_extra_lines: 0 },
        shell_repo: {
          files: { 'package.json': '{"type":"module"}\n' },
          test_argv: ['node', '-e', 'console.log("ok")'],
          lint_argv: ['node', '-e', 'console.log("ok")'],
          build_argv: ['node', '-e', 'console.log("ok")'],
        },
        projects: {
          'calc-demo': {
            source_path: dummySrc,
            stack: 'typescript',
            include_paths: [],
            inline_files: {
              'calc.mjs': 'export function triple(n) {\n  return n * 2;\n}\n',
              'calc.test.mjs':
                "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { triple } from './calc.mjs';\ntest('triple', () => { assert.equal(triple(4), 12); });\n",
            },
            test_argv: ['node', '--test', 'calc.test.mjs'],
          },
        },
      },
      steps: [
        {
          id: 'single-01',
          phase: 'impl',
          category: 'coding_shell',
          project: 'calc-demo',
          task_type: 'bugfix',
          kind: 'implement_task',
          discovery_mode: 'scoped',
          description: 'Fix triple(n) in calc.mjs.',
          prompt: 'Fix triple(n) to return n * 3.',
          target_file: 'calc.mjs',
          test_file: 'calc.test.mjs',
          verify_operation: 'repo.test',
          timeout_ms: 15000,
          expect: { shell_outcome: { outcome: 'succeeded', exit: 0 } },
        },
      ],
    });

    let clock = 200;
    const elapsedNow = () => {
      clock += 10;
      return clock;
    };

    let passOrchCalls = 0;
    let passActionCalls = 0;
    const passGateway = instrumentGateway(async (q) => {
      if (q.role === 'orchestrator') {
        passOrchCalls += 1;
        return { answer: 'unexpected', model: SUBQ_ORCHESTRATOR_MODEL, inputTokens: 10, outputTokens: 5 };
      }
      passActionCalls += 1;
      return {
        answer: JSON.stringify({ edits: [{ find: 'return n * 2;', replace: 'return n * 3;' }] }),
        model: DEFAULT_META_ACTION_MODEL,
        inputTokens: 120,
        outputTokens: 20,
      };
    }, elapsedNow);

    const passAdapter = new WeaveAdapter({
      mode: 'live',
      planMode: 'savant',
      gateway: passGateway.gateway,
      telemetry: passGateway.telemetry,
      disclosedModels: [SUBQ_ORCHESTRATOR_MODEL, DEFAULT_META_ACTION_MODEL],
      elapsedNow,
    });
    const passRes = await passAdapter.run(script);
    assert.equal(passRes.report.passed, true, JSON.stringify(passRes.report.steps, null, 2));
    assert.equal(passOrchCalls, 0);
    assert.equal(passActionCalls, 1);

    let failOrchCalls = 0;
    let failActionCalls = 0;
    let capturedRecoveryState: Record<string, unknown> | undefined;
    let capturedRetryAssignment = '';
    const recoveryText = 'Root cause: triple returned n * 4; replace return n * 4; with return n * 3;.';
    const failGateway = instrumentGateway(async (q) => {
      if (q.role === 'orchestrator') {
        failOrchCalls += 1;
        capturedRecoveryState = q.state as Record<string, unknown>;
        return {
          answer: recoveryText,
          model: SUBQ_ORCHESTRATOR_MODEL,
          inputTokens: 160,
          outputTokens: 24,
        };
      }
      failActionCalls += 1;
      if (failActionCalls === 1) {
        return {
          answer: JSON.stringify({ edits: [{ find: 'return n * 2;', replace: 'return n * 4;' }] }),
          model: DEFAULT_META_ACTION_MODEL,
          inputTokens: 120,
          outputTokens: 20,
        };
      }
      capturedRetryAssignment = String((q.state as Record<string, unknown>).assignment ?? '');
      return {
        answer: JSON.stringify({ edits: [{ find: 'return n * 4;', replace: 'return n * 3;' }] }),
        model: DEFAULT_META_ACTION_MODEL,
        inputTokens: 140,
        outputTokens: 20,
      };
    }, elapsedNow);

    const failAdapter = new WeaveAdapter({
      mode: 'live',
      planMode: 'savant',
      gateway: failGateway.gateway,
      telemetry: failGateway.telemetry,
      disclosedModels: [SUBQ_ORCHESTRATOR_MODEL, DEFAULT_META_ACTION_MODEL],
      elapsedNow,
    });
    const failRes = await failAdapter.run(script);
    assert.equal(failRes.report.passed, true, JSON.stringify(failRes.report.steps, null, 2));
    assert.equal(failOrchCalls, 1);
    assert.equal(failActionCalls, 2);
    assert.ok(String(capturedRecoveryState?.['prior_error'] ?? '').length > 0);
    assert.equal(capturedRetryAssignment, recoveryText);
  } finally {
    rmSync(dummySrc, { recursive: true, force: true });
  }
});

test('open-ended-engineering.json validates cleanly and enforces open_ended vs scoped discovery rules', () => {
  const raw = JSON.parse(readFileSync(OPEN_ENDED_SCRIPT_PATH, 'utf8'));
  const script = validateScript(raw);
  assert.equal(script.id, 'open-ended-engineering-v1');
  assert.equal(script.steps.length, 5);
  for (const step of script.steps) {
    assert.equal(step.kind, 'implement_task');
    assert.equal(resolveDiscoveryMode(step), 'open_ended');
    assert.equal(step.target_file, undefined);
    assert.equal(step.target_files, undefined);
    assert.ok(step.hidden_write_files && Object.keys(step.hidden_write_files).length > 0);
  }

  assert.throws(
    () =>
      validateScript({
        ...raw,
        steps: [
          {
            id: 'bad-scoped',
            phase: 'p',
            category: 'coding_shell',
            kind: 'implement_task',
            discovery_mode: 'scoped',
            description: 'Missing targets',
            prompt: 'Fix bug',
            verify_operation: 'repo.test',
            timeout_ms: 5000,
          },
        ],
      }),
    /requires non-empty target_file or target_files/,
  );
});

test('open-ended-10-tasks.json validates cleanly across all 5 repos and 2D complexity x clarity tiers', () => {
  const raw = JSON.parse(readFileSync(OPEN_ENDED_10_SCRIPT_PATH, 'utf8'));
  const script = validateScript(raw);
  assert.equal(script.id, 'open-ended-10-tasks-v1');
  assert.equal(script.steps.length, 10);

  const byProject = new Map<string, number>();
  const byPhase = new Map<string, number>();
  for (const step of script.steps) {
    assert.equal(step.kind, 'implement_task');
    assert.equal(resolveDiscoveryMode(step), 'open_ended');
    assert.equal(step.target_file, undefined);
    assert.equal(step.target_files, undefined);
    assert.ok(step.project);
    assert.ok(step.hidden_write_files && Object.keys(step.hidden_write_files).length > 0);
    assert.ok(step.hidden_verify_argv && step.hidden_verify_argv.length > 0);
    for (const rel of Object.keys(step.hidden_write_files)) {
      assert.ok(rel.startsWith('_grading/'), `Expected hidden grading file under _grading/: ${rel}`);
    }
    assert.equal(/\b(?:src|lib|tests)\//.test(step.prompt), false, `Prompt leaks path in ${step.id}`);
    assert.equal(/\.[tj]s\b|\.py\b/.test(step.prompt), false, `Prompt leaks extension in ${step.id}`);
    byProject.set(step.project, (byProject.get(step.project) ?? 0) + 1);
    byPhase.set(step.phase, (byPhase.get(step.phase) ?? 0) + 1);
  }

  assert.equal(byProject.size, 5);
  for (const [project, count] of byProject.entries()) {
    assert.equal(count, 2, `Expected 2 tasks for project ${project}`);
  }
  assert.equal(byPhase.get('low-complexity-high-clarity'), 2);
  assert.equal(byPhase.get('medium-complexity-high-clarity'), 2);
  assert.equal(byPhase.get('medium-complexity-low-clarity'), 3);
  assert.equal(byPhase.get('high-complexity-mixed-clarity'), 3);
});

test('open-ended loop tools enforce sandbox boundaries, parse batched actions, and apply hidden grading files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'weave-open-tools-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, '.git'), { recursive: true });
    writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    writeFileSync(join(dir, 'src', 'calc.js'), 'export function double(n) {\n  return n + 1;\n}\n', 'utf8');

    const files = listWorkspaceFiles(dir);
    assert.deepEqual(files, ['src/calc.js']);

    const matches = grepWorkspace(dir, 'function double');
    assert.equal(matches.matches.length, 1);
    assert.match(matches.matches[0]!, /^src\/calc\.js:1:/);

    const readRes = readWorkspaceFile(dir, 'src/calc.js', 1, 10);
    assert.equal(readRes.total_lines, 4);
    assert.match(readRes.content, /2\|  return n \+ 1;/);

    const escaped = await executeOpenEndedAction(
      { tool: 'read_file', path: '../../etc/passwd' },
      {
        workspaceDir: dir,
        applyEdits: (orig, edits) => {
          const r = applyDeterministicEdits(orig, edits);
          return r.ok && r.content !== undefined
            ? { ok: true, content: r.content }
            : { ok: false, error: r.error ?? 'err' };
        },
        runTests: async () => ({ ok: true, outcome: 'succeeded', exit: 0, output: 'ok' }),
      },
    );
    assert.equal(escaped.ok, false);
    assert.match(JSON.stringify(escaped.output), /escapes workspace sandbox/);

    const batched = parseOpenEndedActionResponse(
      JSON.stringify({
        actions: [
          { tool: 'edit_file', path: 'src/calc.js', edits: [{ find: 'return n + 1;', replace: 'return n * 2;' }] },
          { tool: 'run_tests' },
          { tool: 'done', summary: 'Fixed double' },
        ],
      }),
    );
    assert.equal(batched.ok, true);
    assert.equal(batched.ok && batched.actions.length, 3);

    const written = applyHiddenGradingFiles(dir, {
      id: 'h1',
      phase: 'p',
      category: 'coding_shell',
      kind: 'implement_task',
      description: 'd',
      prompt: 'p',
      verify_operation: 'repo.test',
      timeout_ms: 5000,
      hidden_write_files: { 'tests/hidden.test.js': 'export const graded = true;\n' },
    });
    assert.deepEqual(written, ['tests/hidden.test.js']);
    assert.equal(existsSync(join(dir, 'tests', 'hidden.test.js')), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('WeaveAdapter open-ended loop supports planMode savant vs none, hides grading tests until completion, and matches CopilotFusion open-ended prompt rules', async () => {
  const dummySrc = mkdtempSync(join(tmpdir(), 'weave-open-repo-'));
  try {
    writeFileSync(join(dummySrc, 'calc.mjs'), 'export function triple(n) {\n  return n * 2;\n}\n', 'utf8');
    writeFileSync(
      join(dummySrc, 'smoke.test.mjs'),
      "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { triple } from './calc.mjs';\ntest('smoke', () => { assert.equal(typeof triple, 'function'); });\n",
      'utf8',
    );

    const openScript = validateScript({
      schema: 'weave.interaction-script@1',
      id: 'open-ended-unit-test',
      title: 'Open-ended unit test',
      description: 'Verify open-ended tool loop and Savant plan-mode ablation.',
      content_class: 'public',
      workspace: {
        context_scale: { history_objectives: 0, doc_extra_lines: 0 },
        shell_repo: {
          files: { 'package.json': '{"type":"module"}\n' },
          test_argv: ['node', '-e', 'console.log("ok")'],
          lint_argv: ['node', '-e', 'console.log("ok")'],
          build_argv: ['node', '-e', 'console.log("ok")'],
        },
        projects: {
          'calc-demo': {
            source_path: dummySrc,
            stack: 'typescript',
            include_paths: ['calc.mjs', 'smoke.test.mjs'],
            test_argv: ['node', '--test', 'smoke.test.mjs'],
          },
        },
      },
      steps: [
        {
          id: 'open-01',
          phase: 'open',
          category: 'coding_shell',
          project: 'calc-demo',
          task_type: 'open_ended_bugfix',
          kind: 'implement_task',
          discovery_mode: 'open_ended',
          max_tool_turns: 8,
          description: 'Fix triple() without naming calc.mjs.',
          prompt: 'Fix the triple(n) function so it returns n * 3 instead of n * 2.',
          hidden_write_files: {
            'hidden.test.mjs':
              "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { triple } from './calc.mjs';\ntest('triple multiplies by 3', () => { assert.equal(triple(4), 12); });\n",
          },
          verify_operation: 'repo.test',
          hidden_verify_argv: [['node', '--test', 'hidden.test.mjs']],
          timeout_ms: 15000,
          expect: { shell_outcome: { outcome: 'succeeded', exit: 0 } },
        },
      ],
    });

    const runWithPlanMode = async (planMode: 'savant' | 'none') => {
      let clock = 500;
      const elapsedNow = () => {
        clock += 10;
        return clock;
      };
      let fastDecisionCalls = 0;
      let orchestratorCalls = 0;
      let actionTurn = 0;
      let sawHiddenDuringLoop = false;
      const actionMessagesHistory: Array<readonly unknown[]> = [];

      const instrumented = instrumentGateway(async (q) => {
        clock += 20;
        if (q.role === 'fast_decision') {
          fastDecisionCalls += 1;
          return {
            choice: 'single_module_fix',
            confidence: 0.92,
            model: SUBQ_FAST_MODEL,
            inputTokens: 80,
            outputTokens: 6,
          };
        }
        if (q.role === 'orchestrator') {
          orchestratorCalls += 1;
          return {
            answer: JSON.stringify({ verdict: 'accept' }),
            model: SUBQ_ORCHESTRATOR_MODEL,
            inputTokens: 160,
            outputTokens: 12,
          };
        }
        actionTurn += 1;
        const msgSnapshot = q.messages ? [...q.messages] : [];
        actionMessagesHistory.push(msgSnapshot);
        if (JSON.stringify(msgSnapshot).includes('hidden.test.mjs')) sawHiddenDuringLoop = true;

        if (actionTurn === 1) {
          return {
            toolCalls: [{ id: 'tc-1', name: 'list_files', arguments: '{}' }],
            model: DEFAULT_META_ACTION_MODEL,
            inputTokens: 200,
            outputTokens: 12,
          };
        }
        if (actionTurn === 2) {
          return {
            toolCalls: [{ id: 'tc-2', name: 'read_file', arguments: JSON.stringify({ path: 'calc.mjs' }) }],
            model: DEFAULT_META_ACTION_MODEL,
            inputTokens: 260,
            outputTokens: 16,
            cachedTokens: 180,
          };
        }
        return {
          toolCalls: [
            {
              id: 'tc-3',
              name: 'edit_file',
              arguments: JSON.stringify({
                path: 'calc.mjs',
                edits: [{ find: 'return n * 2;', replace: 'return n * 3;' }],
              }),
            },
            { id: 'tc-4', name: 'run_tests', arguments: '{}' },
            {
              id: 'tc-5',
              name: 'run_check',
              arguments: JSON.stringify({
                argv: ['node', '-e', "import('./calc.mjs').then(m => { if (m.triple(4) !== 12) process.exit(1); })"],
              }),
            },
            {
              id: 'tc-6',
              name: 'done',
              arguments: JSON.stringify({
                summary: 'Updated triple to return n * 3.',
                verified_checks: ['triple(4) === 12'],
              }),
            },
          ],
          model: DEFAULT_META_ACTION_MODEL,
          inputTokens: 320,
          outputTokens: 45,
          cachedTokens: 240,
        };
      }, elapsedNow);

      const adapter = new WeaveAdapter({
        mode: 'live',
        planMode,
        gateway: instrumented.gateway,
        telemetry: instrumented.telemetry,
        disclosedModels: [SUBQ_FAST_MODEL, SUBQ_ORCHESTRATOR_MODEL, DEFAULT_META_ACTION_MODEL],
        elapsedNow,
      });
      const result = await adapter.run(openScript);
      return {
        ...result,
        fastDecisionCalls,
        orchestratorCalls,
        actionTurn,
        sawHiddenDuringLoop,
        actionMessagesHistory,
      };
    };

    const withSavant = await runWithPlanMode('savant');
    assert.equal(withSavant.report.passed, true, JSON.stringify(withSavant.report.steps, null, 2));
    assert.equal(withSavant.report.plan_mode, 'savant');
    assert.equal(withSavant.fastDecisionCalls, 1);
    assert.equal(withSavant.orchestratorCalls, 1);
    assert.equal(withSavant.actionTurn, 3);
    assert.equal(withSavant.sawHiddenDuringLoop, false);
    const savantFirstUser = JSON.parse(
      (withSavant.actionMessagesHistory[0]![0] as { content: string }).content,
    ) as Record<string, unknown>;
    assert.deepEqual(savantFirstUser['workspace_files'], ['calc.mjs', 'smoke.test.mjs']);
    assert.equal(withSavant.report.summary.weft_valid, true);
    const withSavantRecords = withSavant.weftJsonl
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as WeftRecord);
    const capImpls = withSavantRecords
      .filter((r) => r.kind === 'capability.invoked')
      .map((r) => r.fields['implementation']);
    assert.ok(capImpls.includes('action.list_files'));
    assert.ok(capImpls.includes('action.read_file'));
    assert.ok(capImpls.includes('action.edit_file'));
    assert.ok(capImpls.includes('action.done'));

    const withoutSavant = await runWithPlanMode('none');
    assert.equal(withoutSavant.report.passed, true, JSON.stringify(withoutSavant.report.steps, null, 2));
    assert.equal(withoutSavant.report.plan_mode, 'none');
    assert.equal(withoutSavant.fastDecisionCalls, 0);
    assert.equal(withoutSavant.orchestratorCalls, 0);
    assert.equal(withoutSavant.actionTurn, 3);
    assert.equal(withoutSavant.sawHiddenDuringLoop, false);

    assert.deepEqual(
      withoutSavant.actionMessagesHistory[1]!.slice(0, withoutSavant.actionMessagesHistory[0]!.length),
      withoutSavant.actionMessagesHistory[0],
    );

    let capturedPrompt = '';
    const copilot = new CopilotFusionAdapter({
      mode: 'live',
      runner: async (req: CopilotTurnRequest): Promise<CopilotTurnResponse> => {
        capturedPrompt = req.prompt;
        assert.equal(existsSync(join(req.cwd, 'projects', 'calc-demo', 'hidden.test.mjs')), false);
        writeFileSync(
          join(req.cwd, 'projects', 'calc-demo', 'calc.mjs'),
          'export function triple(n) {\n  return n * 3;\n}\n',
          'utf8',
        );
        return {
          exitCode: 0,
          sessionId: 'open-1',
          reply: 'Fixed triple in calc.mjs.',
          rawOutput: '',
          stderr: '',
          toolCalls: [{ name: 'bash', args: {}, output: 'ok', success: true }],
          usage: {
            requests: 2,
            inputTokens: 800,
            outputTokens: 60,
            cacheReadTokens: 500,
            reasoningTokens: 0,
            totalApiDurationMs: 120,
            premiumRequestCost: 0,
            models: ['qwen-local/qwen3.8-flash-next-local'],
          },
          elapsedMs: 150,
        };
      },
    });
    const { report: copilotReport } = await copilot.run(openScript);
    assert.equal(copilotReport.passed, true, JSON.stringify(copilotReport.steps, null, 2));
    assert.equal(capturedPrompt.includes('calc.mjs'), false);
    assert.match(capturedPrompt, /Discover the relevant file\(s\)/);
  } finally {
    rmSync(dummySrc, { recursive: true, force: true });
  }
});

test('multi-trial stats and runCli --runs 2 aggregate independent fixture trials accurately', async () => {
  const stats = computeMultiTrialStats([100, 200, 300]);
  assert.equal(stats.mean, 200);
  assert.equal(stats.median, 200);
  assert.equal(stats.min, 100);
  assert.equal(stats.max, 300);
  assert.ok(stats.stddev > 81 && stats.stddev < 82);

  const outDir = mkdtempSync(join(tmpdir(), 'weave-multi-run-'));
  const outPath = join(outDir, 'multi.json');
  try {
    const result = (await runCli([
      '--fixture',
      '--harness',
      'weave',
      '--plan-mode',
      'none',
      '--runs',
      '2',
      '--history',
      '8',
      '--out',
      outPath,
    ])) as MultiTrialEvalReport;
    assert.equal(result.schema, 'weave.multi-trial-report@1');
    assert.equal(result.runs, 2);
    assert.equal(result.harnesses.length, 1);
    const summary = result.harnesses[0]!;
    assert.equal(summary.plan_mode, 'none');
    assert.equal(summary.trials, 2);
    assert.equal(summary.trials_all_passed, 2);
    assert.equal(summary.step_pass_rate, 1);
    assert.equal(summary.reports.length, 2);
    assert.equal(existsSync(outPath), true);

    const recomputed = aggregateMultiTrialReports(result.script_id, 2, [summary.reports]);
    assert.equal(recomputed.harnesses[0]?.steps_passed_total, summary.steps_passed_total);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('run_check allowlist, parseNativeToolCalls, NonProgressTracker guards, and Savant completion gate bounce', async () => {
  assert.equal(validateCheckArgv(['node', '-e', 'console.log(1)']).ok, true);
  assert.equal(validateCheckArgv(['pytest', '-q', 'tests/test_a.py']).ok, true);
  const unwrappedNpx = validateCheckArgv(['npx', 'tsx', '-e', 'console.log(1)']);
  assert.equal(unwrappedNpx.ok, true);
  if (unwrappedNpx.ok) assert.deepEqual(unwrappedNpx.argv, ['tsx', '-e', 'console.log(1)']);
  const unwrappedNoInstall = validateCheckArgv(['npx', '--no-install', 'tsc', '--noEmit']);
  assert.equal(unwrappedNoInstall.ok, true);
  if (unwrappedNoInstall.ok) assert.deepEqual(unwrappedNoInstall.argv, ['tsc', '--noEmit']);
  assert.equal(validateCheckArgv(['npx', '-y', 'tsx', '-e', '1']).ok, false);
  assert.equal(validateCheckArgv(['npx', 'cowsay', 'hi']).ok, false);
  assert.equal(validateCheckArgv(['rm', '-rf', '.']).ok, false);
  assert.equal(validateCheckArgv(['bash', '-c', 'echo hi']).ok, false);
  assert.equal(validateCheckArgv([]).ok, false);

  const parsedNative = parseNativeToolCalls([
    { id: 'c1', name: 'run_check', arguments: JSON.stringify({ argv: ['python3', '-c', 'assert 1 == 1'] }) },
    { id: 'c2', name: 'edit_file', arguments: '{not-json' },
    {
      id: 'c3',
      name: 'run_check',
      arguments: JSON.stringify({ argv: JSON.stringify(['npx', 'tsx', '-e', 'console.log(1)']) }),
    },
    {
      id: 'c4',
      name: 'edit_file',
      arguments: JSON.stringify({
        path: 'a.ts',
        edits: JSON.stringify([{ find: 'old', replace: 'new' }]),
      }),
    },
  ]);
  assert.equal(parsedNative[0]?.ok, true);
  assert.equal(parsedNative[1]?.ok, false);
  assert.equal(parsedNative[2]?.ok, true);
  if (parsedNative[2]?.ok && parsedNative[2].action.tool === 'run_check') {
    assert.deepEqual(parsedNative[2].action.argv, ['tsx', '-e', 'console.log(1)']);
  }
  assert.equal(parsedNative[3]?.ok, true);
  if (parsedNative[3]?.ok && parsedNative[3].action.tool === 'edit_file') {
    assert.deepEqual(parsedNative[3].action.edits, [{ find: 'old', replace: 'new' }]);
  }

  const tracker = new NonProgressTracker();
  assert.equal(tracker.checkBeforeExecute({ tool: 'done' }).allowed, false);
  tracker.record(
    1,
    'edit_file',
    { ok: true, finished: false, editedFile: 'a.ts', output: { edited: 'a.ts' } },
    { tool: 'edit_file', path: 'a.ts', edits: [{ find: 'x = 1', replace: 'x = 2' }] },
  );
  assert.deepEqual(tracker.appliedEdits, [{ file: 'a.ts', find: 'x = 1', replace: 'x = 2' }]);
  tracker.record(
    2,
    'run_check',
    { ok: true, finished: false, ranCheck: true, checkPassed: true, output: { exit: 0, output: '' } },
    { tool: 'run_check', argv: ['tsx', '-e', 'assert(true)'] },
  );
  assert.deepEqual(tracker.passedCheckCommands, [['tsx', '-e', 'assert(true)']]);
  tracker.record(
    3,
    'edit_file',
    { ok: true, finished: false, editedFile: 'a.ts', output: { edited: 'a.ts' } },
    { tool: 'edit_file', path: 'a.ts', edits: [{ find: 'x = 2', replace: 'x = 3' }] },
  );
  assert.deepEqual(tracker.passedCheckCommands, []);
  tracker.record(4, 'run_tests', {
    ok: false,
    finished: false,
    failureCode: 'tests_failed',
    ranTests: true,
    testsPassed: false,
    output: { exit: 1, output: 'fail' },
  });
  const dupGuard = tracker.checkBeforeExecute({ tool: 'run_tests' });
  assert.equal(dupGuard.allowed, false);
  if (!dupGuard.allowed) assert.equal(dupGuard.failureCode, 'non_progress_guard');

  tracker.record(5, 'edit_file', {
    ok: false,
    finished: false,
    failureCode: 'edit_mismatch',
    output: { error: 'no match' },
  });
  tracker.record(6, 'edit_file', {
    ok: false,
    finished: false,
    failureCode: 'edit_mismatch',
    output: { error: 'no match' },
  });
  assert.equal(tracker.shouldEscalate().escalate, true);

  const dummySrc = mkdtempSync(join(tmpdir(), 'weave-gate-repo-'));
  try {
    writeFileSync(join(dummySrc, 'calc.mjs'), 'export function triple(n) {\n  return n * 2;\n}\n', 'utf8');
    writeFileSync(
      join(dummySrc, 'smoke.test.mjs'),
      "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { triple } from './calc.mjs';\ntest('smoke', () => { assert.equal(typeof triple, 'function'); });\n",
      'utf8',
    );
    const script = validateScript({
      schema: 'weave.interaction-script@1',
      id: 'gate-bounce-test',
      title: 'Savant completion gate bounce test',
      description: 'Verify Savant bounces unverified completion and accepts once verified.',
      content_class: 'public',
      workspace: {
        context_scale: { history_objectives: 0, doc_extra_lines: 0 },
        shell_repo: {
          files: { 'package.json': '{"type":"module"}\n' },
          test_argv: ['node', '-e', 'console.log("ok")'],
          lint_argv: ['node', '-e', 'console.log("ok")'],
          build_argv: ['node', '-e', 'console.log("ok")'],
        },
        projects: {
          'calc-demo': {
            source_path: dummySrc,
            stack: 'typescript',
            include_paths: ['calc.mjs', 'smoke.test.mjs'],
            test_argv: ['node', '--test', 'smoke.test.mjs'],
          },
        },
      },
      steps: [
        {
          id: 'gate-01',
          phase: 'open',
          category: 'coding_shell',
          project: 'calc-demo',
          task_type: 'open_ended_bugfix',
          kind: 'implement_task',
          discovery_mode: 'open_ended',
          max_tool_turns: 6,
          description: 'Fix triple() and verify with run_check.',
          prompt: 'Fix triple(n) to return n * 3.',
          hidden_write_files: {
            'hidden.test.mjs':
              "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { triple } from './calc.mjs';\ntest('triple', () => { assert.equal(triple(5), 15); });\n",
          },
          verify_operation: 'repo.test',
          hidden_verify_argv: [['node', '--test', 'hidden.test.mjs']],
          timeout_ms: 15000,
          expect: { shell_outcome: { outcome: 'succeeded', exit: 0 } },
        },
      ],
    });

    let clock = 100;
    const elapsedNow = () => {
      clock += 10;
      return clock;
    };
    let detOrchTurn = 0;
    let detActionTurn = 0;
    const detInstrumented = instrumentGateway(async (q) => {
      if (q.role === 'fast_decision') {
        return {
          choice: 'single_module_fix',
          confidence: 0.9,
          model: SUBQ_FAST_MODEL,
          inputTokens: 50,
          outputTokens: 5,
        };
      }
      if (q.role === 'orchestrator') {
        detOrchTurn += 1;
        return {
          answer: JSON.stringify({ verdict: 'accept' }),
          model: SUBQ_ORCHESTRATOR_MODEL,
          inputTokens: 110,
          outputTokens: 10,
        };
      }
      detActionTurn += 1;
      if (detActionTurn === 1) {
        return {
          toolCalls: [
            {
              id: 'd1',
              name: 'edit_file',
              arguments: JSON.stringify({
                path: 'calc.mjs',
                edits: [{ find: 'return n * 2;', replace: 'return n * 3;' }],
              }),
            },
            { id: 'd2', name: 'run_tests', arguments: '{}' },
            { id: 'd3', name: 'done', arguments: JSON.stringify({ summary: 'Edited calc.mjs' }) },
          ],
          model: DEFAULT_META_ACTION_MODEL,
          inputTokens: 150,
          outputTokens: 40,
        };
      }
      return {
        toolCalls: [
          {
            id: 'd4',
            name: 'run_check',
            arguments: JSON.stringify({
              argv: ['node', '-e', "import('./calc.mjs').then(m => { if (m.triple(5) !== 15) process.exit(1); })"],
            }),
          },
          {
            id: 'd5',
            name: 'done',
            arguments: JSON.stringify({ summary: 'Verified triple(5) === 15', verified_checks: ['triple(5) === 15'] }),
          },
        ],
        model: DEFAULT_META_ACTION_MODEL,
        inputTokens: 220,
        outputTokens: 35,
      };
    }, elapsedNow);

    const detAdapter = new WeaveAdapter({
      mode: 'live',
      planMode: 'savant',
      gateway: detInstrumented.gateway,
      telemetry: detInstrumented.telemetry,
      disclosedModels: [SUBQ_FAST_MODEL, SUBQ_ORCHESTRATOR_MODEL, DEFAULT_META_ACTION_MODEL],
      elapsedNow,
    });
    const detRes = await detAdapter.run(script);
    assert.equal(detRes.report.passed, true, JSON.stringify(detRes.report.steps, null, 2));
    assert.equal(detActionTurn, 2);
    assert.equal(detOrchTurn, 0);
    assert.equal(detRes.report.summary.weft_valid, true);
    const detRecords = detRes.weftJsonl
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as WeftRecord);
    const detGateFail = detRecords
      .filter((r): r is Extract<WeftRecord, { kind: 'capability.invoked' }> => r.kind === 'capability.invoked')
      .find((r) => r.fields.implementation === 'action.completion_gate');
    assert.ok(detGateFail, 'Expected deterministic action.completion_gate Weft record when done has 0 checks');
    assert.equal(detGateFail.fields.failure, 'unverified_completion');
    assert.equal(detGateFail.fields.latency_ms, 0);

    let orchTurn = 0;
    let actionTurn = 0;
    let capturedGateState: Record<string, unknown> | undefined;
    const instrumented = instrumentGateway(async (q) => {
      if (q.role === 'fast_decision') {
        return {
          choice: 'single_module_fix',
          confidence: 0.9,
          model: SUBQ_FAST_MODEL,
          inputTokens: 50,
          outputTokens: 5,
        };
      }
      if (q.role === 'orchestrator') {
        orchTurn += 1;
        if (orchTurn === 1) {
          capturedGateState = q.state as Record<string, unknown>;
          return {
            answer: JSON.stringify({
              verdict: 'needs_verification',
              gap: 'Trivial check did not verify triple(5) === 15.',
            }),
            model: SUBQ_ORCHESTRATOR_MODEL,
            inputTokens: 100,
            outputTokens: 20,
          };
        }
        return {
          answer: JSON.stringify({ verdict: 'accept' }),
          model: SUBQ_ORCHESTRATOR_MODEL,
          inputTokens: 110,
          outputTokens: 10,
        };
      }
      actionTurn += 1;
      if (actionTurn === 1) {
        return {
          toolCalls: [
            {
              id: 'b1',
              name: 'edit_file',
              arguments: JSON.stringify({
                path: 'calc.mjs',
                edits: [{ find: 'return n * 2;', replace: 'return n * 3;' }],
              }),
            },
            { id: 'b2', name: 'run_tests', arguments: '{}' },
            {
              id: 'b2b',
              name: 'run_check',
              arguments: JSON.stringify({ argv: ['node', '-e', 'console.log("ok")'] }),
            },
            { id: 'b3', name: 'done', arguments: JSON.stringify({ summary: 'Edited calc.mjs' }) },
          ],
          model: DEFAULT_META_ACTION_MODEL,
          inputTokens: 150,
          outputTokens: 40,
        };
      }
      return {
        toolCalls: [
          {
            id: 'b4',
            name: 'run_check',
            arguments: JSON.stringify({
              argv: ['node', '-e', "import('./calc.mjs').then(m => { if (m.triple(5) !== 15) process.exit(1); })"],
            }),
          },
          {
            id: 'b5',
            name: 'done',
            arguments: JSON.stringify({ summary: 'Verified triple(5) === 15', verified_checks: ['triple(5) === 15'] }),
          },
        ],
        model: DEFAULT_META_ACTION_MODEL,
        inputTokens: 220,
        outputTokens: 35,
      };
    }, elapsedNow);

    const adapter = new WeaveAdapter({
      mode: 'live',
      planMode: 'savant',
      gateway: instrumented.gateway,
      telemetry: instrumented.telemetry,
      disclosedModels: [SUBQ_FAST_MODEL, SUBQ_ORCHESTRATOR_MODEL, DEFAULT_META_ACTION_MODEL],
      elapsedNow,
    });
    const res = await adapter.run(script);
    assert.equal(res.report.passed, true, JSON.stringify(res.report.steps, null, 2));
    assert.equal(actionTurn, 2);
    assert.equal(orchTurn, 1);
    assert.equal(res.report.summary.weft_valid, true);
    const resRecords = res.weftJsonl
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line) as WeftRecord);
    const gateFail = resRecords
      .filter((r): r is Extract<WeftRecord, { kind: 'capability.invoked' }> => r.kind === 'capability.invoked')
      .find((r) => r.fields.implementation === 'action.completion_gate');
    assert.ok(gateFail, 'Expected action.completion_gate Weft record when Savant bounced done');
    assert.equal(gateFail.fields.failure, 'unverified_completion');
    assert.deepEqual(capturedGateState?.['applied_edits'], [
      { file: 'calc.mjs', find: 'return n * 2;', replace: 'return n * 3;' },
    ]);
    assert.deepEqual(capturedGateState?.['passed_check_commands'], [['node', '-e', 'console.log("ok")']]);
  } finally {
    rmSync(dummySrc, { recursive: true, force: true });
  }
});

test('WeaveAdapter stages Savant pre-discovery for ambiguous or low-confidence fast_decision and appends trailing budget_warning without mutating prefix', async () => {
  const dummySrc = mkdtempSync(join(tmpdir(), 'weave-stage-budget-'));
  try {
    writeFileSync(join(dummySrc, 'calc.mjs'), 'export function triple(n) {\n  return n * 2;\n}\n', 'utf8');
    writeFileSync(
      join(dummySrc, 'smoke.test.mjs'),
      "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { triple } from './calc.mjs';\ntest('smoke', () => { assert.equal(typeof triple, 'function'); });\n",
      'utf8',
    );
    const script = validateScript({
      schema: 'weave.interaction-script@1',
      id: 'stage-and-budget-test',
      title: 'Conditional pre-discovery staging and trailing budget warning test',
      description: 'Tests ambiguous/low-confidence staging and trailing KV-preserving budget_warning.',
      content_class: 'public',
      workspace: {
        context_scale: { history_objectives: 0, doc_extra_lines: 0 },
        shell_repo: {
          files: { 'package.json': '{"type":"module"}\n' },
          test_argv: ['node', '-e', 'console.log("ok")'],
          lint_argv: ['node', '-e', 'console.log("ok")'],
          build_argv: ['node', '-e', 'console.log("ok")'],
        },
        projects: {
          'calc-demo': {
            source_path: dummySrc,
            stack: 'typescript',
            include_paths: ['calc.mjs', 'smoke.test.mjs'],
            test_argv: ['node', '--test', 'smoke.test.mjs'],
          },
        },
      },
      steps: [
        {
          id: 'sb-01',
          phase: 'open',
          category: 'coding_shell',
          project: 'calc-demo',
          task_type: 'open_ended_bugfix',
          kind: 'implement_task',
          discovery_mode: 'open_ended',
          max_tool_turns: 4,
          description: 'Fix triple() across turns.',
          prompt: 'Fix triple(n) to return n * 3.',
          hidden_write_files: {
            'hidden.test.mjs':
              "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { triple } from './calc.mjs';\ntest('triple', () => { assert.equal(triple(4), 12); });\n",
          },
          verify_operation: 'repo.test',
          hidden_verify_argv: [['node', '--test', 'hidden.test.mjs']],
          timeout_ms: 15000,
          expect: { shell_outcome: { outcome: 'succeeded', exit: 0 } },
        },
      ],
    });

    const runScenario = async (fastReply: { choice: string; confidence: number }) => {
      let clock = 300;
      const elapsedNow = () => {
        clock += 10;
        return clock;
      };
      let orchestratorCalls = 0;
      let actionTurn = 0;
      const messagesHistory: Array<readonly unknown[]> = [];
      const instrumented = instrumentGateway(async (q) => {
        if (q.role === 'fast_decision') {
          return {
            choice: fastReply.choice,
            confidence: fastReply.confidence,
            model: SUBQ_FAST_MODEL,
            inputTokens: 50,
            outputTokens: 5,
          };
        }
        if (q.role === 'orchestrator') {
          orchestratorCalls += 1;
          if (orchestratorCalls === 1) {
            return {
              answer: 'Check calc.mjs callers and verify triple(4) === 12.',
              model: SUBQ_ORCHESTRATOR_MODEL,
              inputTokens: 90,
              outputTokens: 15,
            };
          }
          return {
            answer: JSON.stringify({ verdict: 'accept' }),
            model: SUBQ_ORCHESTRATOR_MODEL,
            inputTokens: 110,
            outputTokens: 10,
          };
        }
        actionTurn += 1;
        messagesHistory.push(structuredClone(q.messages ?? []));
        if (actionTurn === 1) {
          return {
            toolCalls: [
              { id: 't1-a', name: 'list_files', arguments: '{}' },
              { id: 't1-b', name: 'read_file', arguments: JSON.stringify({ path: 'calc.mjs' }) },
            ],
            model: DEFAULT_META_ACTION_MODEL,
            inputTokens: 180,
            outputTokens: 20,
          };
        }
        if (actionTurn === 2) {
          return {
            toolCalls: [
              { id: 't2-a', name: 'read_file', arguments: JSON.stringify({ path: 'smoke.test.mjs' }) },
              { id: 't2-b', name: 'grep', arguments: JSON.stringify({ pattern: 'triple' }) },
            ],
            model: DEFAULT_META_ACTION_MODEL,
            inputTokens: 240,
            outputTokens: 20,
          };
        }
        return {
          toolCalls: [
            {
              id: 't3-a',
              name: 'edit_file',
              arguments: JSON.stringify({
                path: 'calc.mjs',
                edits: [{ find: 'return n * 2;', replace: 'return n * 3;' }],
              }),
            },
            { id: 't3-b', name: 'run_tests', arguments: '{}' },
            {
              id: 't3-c',
              name: 'run_check',
              arguments: JSON.stringify({
                argv: ['node', '-e', "import('./calc.mjs').then(m => { if (m.triple(4) !== 12) process.exit(1); })"],
              }),
            },
            { id: 't3-d', name: 'done', arguments: JSON.stringify({ summary: 'Fixed triple' }) },
          ],
          model: DEFAULT_META_ACTION_MODEL,
          inputTokens: 320,
          outputTokens: 40,
        };
      }, elapsedNow);

      const adapter = new WeaveAdapter({
        mode: 'live',
        planMode: 'savant',
        gateway: instrumented.gateway,
        telemetry: instrumented.telemetry,
        disclosedModels: [SUBQ_FAST_MODEL, SUBQ_ORCHESTRATOR_MODEL, DEFAULT_META_ACTION_MODEL],
        elapsedNow,
      });
      const res = await adapter.run(script);
      return { res, orchestratorCalls, actionTurn, messagesHistory };
    };

    const ambiguousRun = await runScenario({ choice: 'ambiguous_needs_review', confidence: 0.85 });
    assert.equal(ambiguousRun.res.report.passed, true, JSON.stringify(ambiguousRun.res.report.steps, null, 2));
    assert.equal(ambiguousRun.orchestratorCalls, 2);
    assert.equal(ambiguousRun.actionTurn, 3);

    const turn1Msgs = ambiguousRun.messagesHistory[0]!;
    const turn2Msgs = ambiguousRun.messagesHistory[1]!;
    const turn3Msgs = ambiguousRun.messagesHistory[2]!;
    assert.deepEqual(turn2Msgs.slice(0, turn1Msgs.length), turn1Msgs);
    assert.deepEqual(turn3Msgs.slice(0, turn2Msgs.length), turn2Msgs);

    const turn1ToolA = JSON.parse((turn2Msgs[turn1Msgs.length + 1] as { content: string }).content) as Record<
      string,
      unknown
    >;
    const turn1ToolB = JSON.parse((turn2Msgs[turn1Msgs.length + 2] as { content: string }).content) as Record<
      string,
      unknown
    >;
    assert.equal('budget_warning' in turn1ToolA, false);
    assert.equal('budget_warning' in turn1ToolB, false);

    const turn2ToolA = JSON.parse((turn3Msgs[turn2Msgs.length + 1] as { content: string }).content) as Record<
      string,
      unknown
    >;
    const turn2ToolB = JSON.parse((turn3Msgs[turn2Msgs.length + 2] as { content: string }).content) as Record<
      string,
      unknown
    >;
    assert.equal('budget_warning' in turn2ToolA, false);
    assert.match(String(turn2ToolB['budget_warning'] ?? ''), /2 turn\(s\) remaining/);

    const firstMsgPayload = JSON.parse((turn1Msgs[0] as { content: string }).content) as Record<string, unknown>;
    assert.equal(firstMsgPayload['dispatch_packet'], 'Check calc.mjs callers and verify triple(4) === 12.');

    const lowConfRun = await runScenario({ choice: 'single_module_fix', confidence: 0.55 });
    assert.equal(lowConfRun.res.report.passed, true);
    assert.equal(lowConfRun.orchestratorCalls, 2);
  } finally {
    rmSync(dummySrc, { recursive: true, force: true });
  }
});

test('create_file enforces sandbox boundaries, control-plane-stress.json passes in fixture mode, and Gauge comparison computes intervals and costs', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'weave-create-file-test-'));
  try {
    const toolCtx = {
      workspaceDir: dir,
      applyEdits: (orig: string, edits: readonly { find: string; replace: string }[]) => {
        const res = applyDeterministicEdits(orig, edits);
        return res.ok && res.content !== undefined
          ? ({ ok: true, content: res.content } as const)
          : ({ ok: false, error: res.error ?? 'err' } as const);
      },
      runTests: async () => ({ ok: true, outcome: 'succeeded', exit: 0, output: 'ok' }),
    };
    const created = await executeOpenEndedAction(
      { tool: 'create_file', path: 'sub/answer.txt', content: '42\n' },
      toolCtx,
    );
    assert.equal(created.ok, true);
    assert.equal(created.editedFile, 'sub/answer.txt');
    assert.equal(readFileSync(join(dir, 'sub/answer.txt'), 'utf8'), '42\n');

    const dupRejected = await executeOpenEndedAction(
      { tool: 'create_file', path: 'sub/answer.txt', content: '99\n' },
      toolCtx,
    );
    assert.equal(dupRejected.ok, false);
    assert.equal(dupRejected.failureCode, 'already_exists');

    const overwritten = await executeOpenEndedAction(
      { tool: 'create_file', path: 'sub/answer.txt', content: '99\n', overwrite: true },
      toolCtx,
    );
    assert.equal(overwritten.ok, true);
    assert.equal(readFileSync(join(dir, 'sub/answer.txt'), 'utf8'), '99\n');

    const escaped = await executeOpenEndedAction(
      { tool: 'create_file', path: '../escape.txt', content: 'nope' },
      toolCtx,
    );
    assert.equal(escaped.ok, false);

    const stressScript = validateScript(JSON.parse(readFileSync(STRESS_SCRIPT_PATH, 'utf8')));
    const baseRes = await new WeaveAdapter({ mode: 'fixture', historyOverride: 4 }).run(stressScript);
    assert.equal(
      baseRes.report.passed,
      true,
      JSON.stringify(
        baseRes.report.steps.filter((s) => !s.passed),
        null,
        2,
      ),
    );
    assert.equal(baseRes.report.summary.quiet_violations, 0);
    assert.equal(baseRes.report.summary.weft_valid, true);

    const candRes = await new WeaveAdapter({
      mode: 'fixture',
      harnessLabel: 'candidate-arm',
      historyOverride: 4,
    }).run(stressScript);
    const est = estimateReportCostUsd(candRes.report);
    assert.equal(est.all_known, true);
    assert.equal(est.total_usd, 0);

    const bundle = compareReportsWithGauge([baseRes.report], [candRes.report]);
    assert.equal(bundle.schema, 'weave.gauge-comparison-bundle@1');
    assert.equal(bundle.quality_comparison.schema, 'gauge.comparison@1');
    assert.equal(bundle.efficiency_comparison.schema, 'gauge.comparison@1');
    assert.equal(bundle.baseline_cost.schema, 'gauge.cost@1');
    assert.match(formatGaugeComparison(bundle), /Gauge Statistical Comparison/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
