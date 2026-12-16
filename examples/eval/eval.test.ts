import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import type { Question } from '@weave/gateway';
import { validateRecord, type WeftRecord } from '@weave/weft';
import { CopilotFusionAdapter, type CopilotTurnRequest, type CopilotTurnResponse } from './copilot-adapter.ts';
import {
  createMetaGateway,
  createSubqMetaGateway,
  DEFAULT_META_ACTION_MODEL,
  DEFAULT_META_FAST_MODEL,
  DEFAULT_META_ORCHESTRATOR_MODEL,
  instrumentGateway,
  SUBQ_FAST_MODEL,
  SUBQ_ORCHESTRATOR_MODEL,
} from './meta-gateway.ts';
import { isForbiddenPathEntry, materializeProjects } from './project-sandbox.ts';
import { buildComparisonReport } from './run.ts';
import { interpolateAliases, validateScript } from './schema.ts';
import {
  ACTION_IMPLEMENT_INSTRUCTIONS,
  applyActionOutput,
  applyDeterministicEdits,
  EVAL_CANARY_SECRET,
  WeaveAdapter,
} from './weave-adapter.ts';

const SCRIPT_PATH = fileURLToPath(new URL('./scripts/realistic-session.json', import.meta.url));
const REAL_PROJECTS_SCRIPT_PATH = fileURLToPath(new URL('./scripts/real-projects-suite.json', import.meta.url));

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
  const seenModels: string[] = [];
  const meta = createMetaGateway({
    apiKey: 'meta-test-secret-key-123456',
    contentClass: 'public',
    secretsToBlock: [EVAL_CANARY_SECRET],
    post: async (_url, init) => {
      const parsed = JSON.parse(String(init.body)) as { model: string };
      seenModels.push(parsed.model);
      const isFast = parsed.model === DEFAULT_META_FAST_MODEL;
      return new Response(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify(isFast ? { choice: 'inspect' } : { answer: 'Glossary has 235 lines.' }),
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
  assert.equal(meta.telemetry.length, 2);
  assert.equal(meta.telemetry[0]?.cached_tokens, 900);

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
  assert.equal(seenModels.length, 2);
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
  const seen: Array<{ url: string; reasoningEffort?: string; sessionId?: string }> = [];
  const routed = createSubqMetaGateway({
    subqApiKey: 'subq-test-secret-key-123456',
    metaApiKey: 'meta-test-secret-key-123456',
    contentClass: 'public',
    sessionId: 'sess-cache-01',
    post: async (url, init) => {
      const body = JSON.parse(String(init.body)) as { reasoning_effort?: string };
      const headers = init.headers as Record<string, string>;
      seen.push({
        url,
        ...(body.reasoning_effort ? { reasoningEffort: body.reasoning_effort } : {}),
        ...(headers['x-session-id'] ? { sessionId: headers['x-session-id'] } : {}),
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

  await routed.gateway({
    role: 'fast_decision',
    instructions: 'Route',
    options: { inspect: 'inspect' },
    state: { text: 'Inspect Vision' },
  });
  await routed.gateway({ role: 'orchestrator', instructions: 'Spec', state: { task: 'Spec' } });
  await routed.gateway({ role: 'action', instructions: 'Edit', state: { task: 'Edit' } });

  assert.deepEqual(seen, [
    { url: 'https://api.subq.ai/v1/systemone' },
    { url: 'https://api.subq.ai/v1/chat/completions', reasoningEffort: 'low', sessionId: 'sess-cache-01' },
    { url: 'https://api.meta.ai/v1/chat/completions', reasoningEffort: 'low', sessionId: 'sess-cache-01' },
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
