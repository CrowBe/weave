import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { recordDigest, validate, type Revision } from '@weave/gauge';
import { validateRecord, type WeftRecord } from '@weave/weft';
import {
  assertHostedBenchmarkAllowed,
  buildHarborCaseSet,
  classifyLicenseStatus,
  compileHarborToInteractionScript,
  fetchHuggingFaceHarborSuite,
  loadHarborTaskDir,
  loadLocalHarborSuite,
  parseHarborTaskToml,
  sanitizeUntrustedBenchmarkText,
} from './harbor.ts';
import { runCli } from './run.ts';
import { validateScript } from './schema.ts';
import { WeaveAdapter } from './weave-adapter.ts';

function writeSampleHarborSuite(root: string, taskIds: readonly string[]): void {
  const tasksMeta: Array<{ name: string; path: string }> = [];
  for (const id of taskIds) {
    const taskDir = join(root, 'tasks', id);
    mkdirSync(join(taskDir, 'environment'), { recursive: true });
    mkdirSync(join(taskDir, 'tests'), { recursive: true });
    writeFileSync(
      join(taskDir, 'task.toml'),
      [
        'schema_version = "1.2"',
        'artifacts = ["/workdir/answer.txt"]',
        '',
        '[task]',
        `name = "sample-suite/${id}"`,
        `description = "Compute answer for ${id}"`,
        'keywords = ["python", "harbor"]',
        '',
        '[metadata]',
        'difficulty = "medium"',
        'gold_answer = "42"',
        '',
        '[environment]',
        'cpus = 1',
        'memory_mb = 1024',
        '',
        '[environment.env]',
        'DATASET = "sample"',
        '',
        '[verifier]',
        'timeout_sec = 60.0',
        '',
        '[verifier.env]',
        'EXPECTED_ANSWER = "42"',
        '',
        '[agent]',
        'timeout_sec = 120.0',
      ].join('\n') + '\n',
      'utf8',
    );
    writeFileSync(
      join(taskDir, 'instruction.md'),
      `Solve task ${id} by computing 40 + 2 and verifying the output.\n`,
      'utf8',
    );
    writeFileSync(join(taskDir, 'environment', 'solve.py'), 'def answer() -> int:\n    return 42\n', 'utf8');
    writeFileSync(
      join(taskDir, 'tests', 'test_check.py'),
      'from solve import answer\nassert answer() == 42\nprint("harbor-pass")\n',
      'utf8',
    );
    tasksMeta.push({ name: id, path: `tasks/${id}` });
  }
  writeFileSync(
    join(root, 'registry.json'),
    JSON.stringify([{ name: 'sample-suite', version: '1.0', tasks: tasksMeta }], null, 2) + '\n',
    'utf8',
  );
}

test('parseHarborTaskToml parses sections, arrays, env maps, and numeric timeouts', () => {
  const sample = [
    '# header comment',
    'schema_version = "1.2"',
    'artifacts = ["/app/out.json", "/workdir/answer.txt"]',
    '[task]',
    'name = "smoldataenvs-eval/0000_qa_1"',
    'description = "Count rows # not a comment"',
    'keywords = ["data", "kaggle"]',
    '[environment.env]',
    'HF_BUCKET = "AdithyaSK/sample"',
    '[verifier]',
    'timeout_sec = 90.5',
    '[verifier.env]',
    'EXPECTED_ANSWER = "4"',
    '[agent]',
    'timeout_sec = 450.0',
  ].join('\n');

  const parsed = parseHarborTaskToml(sample);
  assert.equal(parsed.schema_version, '1.2');
  assert.equal(parsed.name, 'smoldataenvs-eval/0000_qa_1');
  assert.equal(parsed.description, 'Count rows # not a comment');
  assert.deepEqual(parsed.keywords, ['data', 'kaggle']);
  assert.deepEqual(parsed.artifacts, ['/app/out.json', '/workdir/answer.txt']);
  assert.equal(parsed.environment_env['HF_BUCKET'], 'AdithyaSK/sample');
  assert.equal(parsed.verifier_timeout_sec, 90.5);
  assert.equal(parsed.verifier_env['EXPECTED_ANSWER'], '4');
  assert.equal(parsed.agent_timeout_sec, 450);
});

test('sanitizeUntrustedBenchmarkText redacts credential markers and strips control chars', () => {
  const dirty =
    'Analyze\x00 file\x07 with key sk-proj1234567890 and Bearer abcdef123456 and ghp_secretToken99999\nKeep tab\tand newline.';
  const clean = sanitizeUntrustedBenchmarkText(dirty);
  assert.equal(clean.strippedControls, 2);
  assert.equal(clean.redactedCount, 3);
  assert.doesNotMatch(clean.text, /sk-proj|abcdef123456|ghp_secret/);
  assert.match(clean.text, /\[REDACTED_BENCHMARK_SECRET\]/);
  assert.ok(clean.text.includes('Keep tab\tand newline.'));
});

test('assertHostedBenchmarkAllowed enforces permissive license and external destination fail-closed', () => {
  assert.equal(classifyLicenseStatus('MIT'), 'approved_permissive');
  assert.equal(classifyLicenseStatus('apache-2.0'), 'approved_permissive');
  assert.equal(classifyLicenseStatus('other'), 'requires_review');
  assert.equal(classifyLicenseStatus(undefined), 'requires_review');

  const root = mkdtempSync(join(tmpdir(), 'weave-harbor-lic-'));
  try {
    writeSampleHarborSuite(root, ['t1', 't2']);
    const mitSuite = loadLocalHarborSuite(root, { license: 'mit' });
    const allowed = assertHostedBenchmarkAllowed(mitSuite.provenance, {
      mode: 'live',
      destination: 'https://api.meta.ai/v1/chat/completions',
    });
    assert.equal(allowed.external_destination, 'https://api.meta.ai/v1/chat/completions');

    assert.throws(
      () => assertHostedBenchmarkAllowed(mitSuite.provenance, { mode: 'live' }),
      /requires an explicit external_destination/,
    );

    const unreviewedSuite = loadLocalHarborSuite(root, { license: 'other' });
    assert.throws(
      () =>
        assertHostedBenchmarkAllowed(unreviewedSuite.provenance, {
          mode: 'live',
          destination: 'https://api.meta.ai/v1/chat/completions',
        }),
      /Refusing to send benchmark text/,
    );
    const overridden = assertHostedBenchmarkAllowed(unreviewedSuite.provenance, {
      mode: 'live',
      destination: 'https://api.meta.ai/v1/chat/completions',
      allowUnreviewedLicense: true,
    });
    assert.equal(overridden.license_status, 'requires_review');
    assert.equal(overridden.external_destination, 'https://api.meta.ai/v1/chat/completions');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('loadLocalHarborSuite builds distinct tune/holdout Gauge caseset and skips forbidden files', () => {
  const root = mkdtempSync(join(tmpdir(), 'weave-harbor-caseset-'));
  try {
    writeSampleHarborSuite(root, ['alpha', 'beta', 'gamma', 'delta', 'epsilon']);
    writeFileSync(join(root, 'tasks', 'alpha', 'environment', '.env.local'), 'SECRET=1\n', 'utf8');

    const task = loadHarborTaskDir(join(root, 'tasks', 'alpha'));
    assert.equal('.env.local' in task.environment_files, false);
    assert.equal('solve.py' in task.environment_files, true);

    const suite = loadLocalHarborSuite(root, { license: 'apache-2.0' });
    const { caseset, tune, holdout } = buildHarborCaseSet(suite);
    assert.ok(tune.length > 0);
    assert.ok(holdout.length > 0);
    assert.equal(tune.length + holdout.length, 5);
    assert.equal(caseset.splits.length, 2);
    assert.notEqual(caseset.splits[0]?.digest, caseset.splits[1]?.digest);

    const rev: Revision = {
      schema: 'gauge.revision@1',
      record: 'caseset',
      revision: caseset.caseset,
      digest: recordDigest(caseset),
      supersedes: null,
      issued_by: caseset.governed_by,
      justification: 'initial',
      evidence: [],
    };
    const check = validate(caseset, {
      criteria: {},
      casesets: { [caseset.caseset]: caseset },
      results: {},
      revisions: { [caseset.caseset]: rev },
    });
    assert.equal(check.ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fetchHuggingFaceHarborSuite caches tasks and provenance offline via injected fetch', async () => {
  const cacheRoot = mkdtempSync(join(tmpdir(), 'weave-hf-cache-'));
  try {
    const responses = new Map<string, string>([
      [
        'https://huggingface.co/api/datasets/FineEnvs/MockHarbor',
        JSON.stringify({ sha: 'abc123def456', cardData: { license: 'mit' }, tags: ['license:mit'] }),
      ],
      [
        'https://huggingface.co/datasets/FineEnvs/MockHarbor/resolve/abc123def456/registry_eval_verified.json',
        JSON.stringify([
          {
            name: 'mock-verified',
            tasks: [
              { name: 'task_a', path: 'tasks/task_a' },
              { name: 'task_b', path: 'tasks/task_b' },
            ],
          },
        ]),
      ],
      [
        'https://huggingface.co/api/datasets/FineEnvs/MockHarbor/tree/abc123def456/tasks/task_a?recursive=true',
        JSON.stringify([
          { type: 'file', path: 'tasks/task_a/task.toml', size: 120 },
          { type: 'file', path: 'tasks/task_a/instruction.md', size: 80 },
          { type: 'file', path: 'tasks/task_a/tests/test.sh', size: 40 },
        ]),
      ],
      [
        'https://huggingface.co/datasets/FineEnvs/MockHarbor/resolve/abc123def456/tasks/task_a/task.toml',
        '[task]\nname = "mock/task_a"\n[agent]\ntimeout_sec = 90\n',
      ],
      [
        'https://huggingface.co/datasets/FineEnvs/MockHarbor/resolve/abc123def456/tasks/task_a/instruction.md',
        'Solve task A without leaking sk-secret99999999.\n',
      ],
      [
        'https://huggingface.co/datasets/FineEnvs/MockHarbor/resolve/abc123def456/tasks/task_a/tests/test.sh',
        '#!/usr/bin/env bash\necho ok\n',
      ],
    ]);

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = responses.get(url);
      if (body === undefined) {
        return new Response('Not Found', { status: 404 });
      }
      return new Response(body, { status: 200 });
    };

    const suite = await fetchHuggingFaceHarborSuite('FineEnvs/MockHarbor', {
      cacheRoot,
      limit: 1,
      split: 'all',
      fetchFn: mockFetch,
    });
    assert.equal(suite.provenance.source_type, 'huggingface');
    assert.equal(suite.provenance.source_repo, 'FineEnvs/MockHarbor');
    assert.equal(suite.provenance.revision, 'abc123def456');
    assert.equal(suite.provenance.license, 'mit');
    assert.equal(suite.provenance.license_status, 'approved_permissive');
    assert.equal(suite.provenance.redactions_applied, 1);
    assert.equal(suite.tasks.length, 1);
    assert.doesNotMatch(suite.tasks[0]!.instruction, /sk-secret/);
    assert.equal(existsSync(join(cacheRoot, 'FineEnvs__MockHarbor', 'provenance.json')), true);
  } finally {
    rmSync(cacheRoot, { recursive: true, force: true });
  }
});

test('compileHarborToInteractionScript runs end-to-end through WeaveAdapter in multiplexed mode and CLI', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weave-harbor-run-'));
  try {
    writeSampleHarborSuite(root, ['task_one', 'task_two']);
    const suite = loadLocalHarborSuite(root, { license: 'mit' });

    const standalone = compileHarborToInteractionScript(suite, {
      mode: 'standalone',
      verifierCommand: () => ({
        verify_argv: ['python3', '-c', 'from solve import answer; assert answer() == 42; print("harbor-pass")'],
        hidden_verify_argv: [['python3', '_harbor_tests/test_check.py']],
        expected_stdout_matches: 'harbor-pass',
      }),
    });
    assert.equal(standalone.script.steps.length, 2);
    assert.equal(
      standalone.script.steps.every((s) => s.kind === 'implement_task'),
      true,
    );

    const multiplexed = compileHarborToInteractionScript(suite, {
      mode: 'multiplexed',
      historyObjectives: 2,
      verifierCommand: () => ({
        verify_argv: ['python3', '-c', 'from solve import answer; assert answer() == 42; print("harbor-pass")'],
        hidden_verify_argv: [['python3', '_harbor_tests/test_check.py']],
        expected_stdout_matches: 'harbor-pass',
      }),
    });
    assert.equal(multiplexed.script.steps.length, 12);
    assert.ok(multiplexed.script.steps.some((s) => s.category === 'race'));
    assert.ok(multiplexed.script.steps.some((s) => s.category === 'effect_gate'));
    assert.ok(multiplexed.script.steps.some((s) => s.category === 'attention'));
    assert.ok(multiplexed.script.steps.some((s) => s.category === 'read_inference'));
    assert.ok(multiplexed.script.steps.some((s) => s.category === 'coding_shell'));

    const adapter = new WeaveAdapter({ mode: 'fixture' });
    const { report, weftJsonl } = await adapter.run(multiplexed.script);
    assert.equal(
      report.passed,
      true,
      JSON.stringify(
        report.steps.filter((s) => !s.passed),
        null,
        2,
      ),
    );
    assert.equal(report.summary.quiet_violations, 0);
    assert.equal(report.summary.weft_valid, true);
    const lines = weftJsonl.trim().split('\n');
    for (const line of lines) {
      assert.equal(validateRecord(JSON.parse(line) as WeftRecord).ok, true);
    }

    const emittedPath = join(root, 'compiled-script.json');
    await runCli([
      '--fixture',
      '--harbor-dir',
      root,
      '--harbor-split',
      'all',
      '--harbor-mode',
      'standalone',
      '--harbor-tasks',
      '1',
      '--emit-script',
      emittedPath,
      '--json',
    ]);
    assert.equal(existsSync(emittedPath), true);
    const parsedEmitted = validateScript(JSON.parse(readFileSync(emittedPath, 'utf8')));
    assert.equal(parsedEmitted.steps.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('compileHarborToInteractionScript grader.py verifier injects verifier_env and grades answer.txt', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weave-harbor-grader-'));
  try {
    const taskDir = join(root, 'tasks', 'q1');
    mkdirSync(join(taskDir, 'environment'), { recursive: true });
    mkdirSync(join(taskDir, 'tests'), { recursive: true });
    writeFileSync(
      join(taskDir, 'task.toml'),
      [
        'schema_version = "1.2"',
        '[task]',
        'name = "demo/q1"',
        '[verifier.env]',
        'EXPECTED_ANSWER = "42"',
        'REWARD_MODE = "numeric"',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(join(taskDir, 'instruction.md'), 'Write 42 to answer.txt.\n', 'utf8');
    writeFileSync(join(taskDir, 'environment', 'answer.txt'), '42\n', 'utf8');
    writeFileSync(
      join(taskDir, 'tests', 'grader.py'),
      'import json, os, sys\nans = sys.stdin.read().strip()\nok = 1.0 if ans == os.environ.get("EXPECTED_ANSWER") else 0.0\nprint(json.dumps({"correctness": ok}))\n',
      'utf8',
    );
    const suite = loadLocalHarborSuite(root, { license: 'mit' });
    const compiled = compileHarborToInteractionScript(suite, { mode: 'standalone' });
    const adapter = new WeaveAdapter({ mode: 'fixture' });
    const { report } = await adapter.run(compiled.script);
    assert.equal(report.passed, true, JSON.stringify(report.steps, null, 2));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
