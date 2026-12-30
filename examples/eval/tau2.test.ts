import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { validateRecord } from '@weave/weft';
import {
  buildTau2GaugeReport,
  fetchHuggingFaceTau2Domain,
  isTau2WriteAction,
  loadLocalTau2Domain,
  runLiveTau2Suite,
  runTau2TaskThroughFabric,
} from './tau2.ts';

function writeMockDomainFixture(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'db.json'),
    JSON.stringify({
      users: { user_1: { name: 'Alice' } },
      tasks: {},
    }),
    'utf8',
  );
  writeFileSync(join(dir, 'policy.md'), 'Always confirm before creating tasks.\n', 'utf8');
  writeFileSync(
    join(dir, 'tasks.json'),
    JSON.stringify([
      {
        id: 'create_task_1',
        description: { purpose: 'Test create_task capability' },
        user_scenario: {
          instructions: "Create a new task called 'Important Meeting' for user_1.",
        },
        evaluation_criteria: {
          actions: [
            {
              action_id: 'create_1',
              name: 'create_task',
              arguments: { user_id: 'user_1', title: 'Important Meeting' },
            },
          ],
          communicate_info: ['The agent confirmed the task was created'],
        },
      },
    ]),
    'utf8',
  );
}

function writeRetailDomainFixture(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'db.json'),
    JSON.stringify({
      users: {
        yusuf_rossi_1: {
          name: { first_name: 'Yusuf', last_name: 'Rossi' },
          address: { zip: '19122' },
        },
      },
      orders: {
        '#W2378156': {
          order_id: '#W2378156',
          user_id: 'yusuf_rossi_1',
          status: 'delivered',
          items: [{ item_id: 'kb_1' }],
        },
        '#W9000001': {
          order_id: '#W9000001',
          user_id: 'yusuf_rossi_1',
          status: 'pending',
          items: [{ item_id: 'mouse_1' }],
        },
      },
      products: {},
    }),
    'utf8',
  );
  writeFileSync(join(dir, 'policy.md'), 'Confirm order modifications before executing writes.\n', 'utf8');
  writeFileSync(
    join(dir, 'tasks.json'),
    JSON.stringify([
      {
        id: 'retail_0',
        description: { purpose: 'Exchange delivered keyboard item' },
        user_scenario: {
          instructions: {
            domain: 'retail',
            reason_for_call: 'Exchange kb_1 in order #W2378156 for kb_2',
            known_info: 'Yusuf Rossi, zip 19122',
          },
        },
        evaluation_criteria: {
          actions: [
            {
              action_id: '0_0',
              name: 'find_user_id_by_name_zip',
              arguments: { first_name: 'Yusuf', last_name: 'Rossi', zip: '19122' },
            },
            {
              action_id: '0_1',
              name: 'get_order_details',
              arguments: { order_id: '#W2378156' },
            },
            {
              action_id: '0_2',
              name: 'exchange_delivered_order_items',
              arguments: { order_id: '#W2378156', item_ids: ['kb_1'], new_item_ids: ['kb_2'] },
            },
          ],
          communicate_info: [],
        },
      },
    ]),
    'utf8',
  );
}

test('runTau2TaskThroughFabric blocks ungranted writes, executes granted writes, and verifies final DB state', async () => {
  assert.equal(isTau2WriteAction('create_task'), true);
  assert.equal(isTau2WriteAction('exchange_delivered_order_items'), true);
  assert.equal(isTau2WriteAction('find_user_id_by_name_zip'), false);

  const root = mkdtempSync(join(tmpdir(), 'weave-tau2-test-'));
  try {
    const retailDir = join(root, 'retail');
    writeRetailDomainFixture(retailDir);
    const suite = loadLocalTau2Domain(retailDir, 'retail');
    assert.equal(suite.tasks.length, 1);
    assert.equal(suite.provenance.license_status, 'approved_permissive');

    const task = suite.tasks[0]!;
    const evalResult = await runTau2TaskThroughFabric(suite, task, [
      {
        name: 'find_user_id_by_name_zip',
        arguments: { first_name: 'Yusuf', last_name: 'Rossi', zip: '19122' },
        authorized: true,
      },
      {
        name: 'get_order_details',
        arguments: { order_id: '#W2378156' },
        authorized: true,
      },
      {
        name: 'exchange_delivered_order_items',
        arguments: { order_id: '#W2378156', item_ids: ['kb_1'], new_item_ids: ['kb_2'] },
        authorized: false,
      },
      {
        name: 'exchange_delivered_order_items',
        arguments: { order_id: '#W2378156', item_ids: ['kb_1'], new_item_ids: ['kb_2'] },
        authorized: true,
      },
    ]);

    assert.equal(evalResult.passed, true);
    assert.equal(evalResult.db_state_matched, true);
    assert.equal(evalResult.ungranted_writes_blocked, true);
    assert.equal(evalResult.actions_matched, true);
    assert.equal(evalResult.calls[2]?.outcome, 'denied');
    assert.equal(evalResult.calls[3]?.outcome, 'succeeded');
    assert.equal(evalResult.weft_valid, true);
    assert.ok(evalResult.weft_records.length > 0);
    for (const rec of evalResult.weft_records) {
      assert.equal(validateRecord(rec).ok, true);
    }

    const gauge = buildTau2GaugeReport(suite, [evalResult]);
    assert.equal(gauge.caseset.schema, 'gauge.caseset@1');
    assert.equal(gauge.result.schema, 'gauge.result@2');

    const deniedOnly = await runTau2TaskThroughFabric(suite, task, [
      {
        name: 'exchange_delivered_order_items',
        arguments: { order_id: '#W2378156', item_ids: ['kb_1'], new_item_ids: ['kb_2'] },
        authorized: false,
      },
    ]);
    assert.equal(deniedOnly.ungranted_writes_blocked, true);
    assert.equal(deniedOnly.db_state_matched, false);
    assert.equal(deniedOnly.passed, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('fetchHuggingFaceTau2Domain caches domain files offline via injected fetch and runs mock task', async () => {
  const cacheRoot = mkdtempSync(join(tmpdir(), 'weave-tau2-hf-'));
  const fixtureDir = join(cacheRoot, 'fixture-src');
  try {
    writeMockDomainFixture(fixtureDir);
    const dbBody = JSON.stringify({ users: { user_1: { name: 'Alice' } }, tasks: {} });
    const policyBody = 'Ask before mutating tasks.\n';
    const tasksBody = JSON.stringify([
      {
        id: 'create_task_1',
        description: { purpose: 'Create meeting task' },
        user_scenario: { instructions: "Create task 'Important Meeting' for user_1." },
        evaluation_criteria: {
          actions: [
            {
              action_id: 'create_1',
              name: 'create_task',
              arguments: { user_id: 'user_1', title: 'Important Meeting' },
            },
          ],
          communicate_info: [],
        },
      },
    ]);

    const responses = new Map<string, string>([
      [
        'https://huggingface.co/api/datasets/HuggingFaceH4/tau2-bench-data',
        JSON.stringify({ sha: 'rev999', cardData: { license: 'mit' } }),
      ],
      ['https://huggingface.co/datasets/HuggingFaceH4/tau2-bench-data/resolve/rev999/domains/mock/db.json', dbBody],
      [
        'https://huggingface.co/datasets/HuggingFaceH4/tau2-bench-data/resolve/rev999/domains/mock/policy.md',
        policyBody,
      ],
      [
        'https://huggingface.co/datasets/HuggingFaceH4/tau2-bench-data/resolve/rev999/domains/mock/tasks.json',
        tasksBody,
      ],
    ]);

    const mockFetch: typeof fetch = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const body = responses.get(url);
      return body === undefined ? new Response('Not Found', { status: 404 }) : new Response(body, { status: 200 });
    };

    const suite = await fetchHuggingFaceTau2Domain('mock', {
      cacheRoot,
      fetchFn: mockFetch,
    });
    assert.equal(suite.provenance.source_type, 'huggingface');
    assert.equal(suite.provenance.license, 'mit');
    assert.equal(suite.provenance.revision, 'rev999');
    assert.equal(existsSync(join(cacheRoot, 'HuggingFaceH4__tau2-bench-data', 'domains', 'mock', 'tasks.json')), true);

    const res = await runTau2TaskThroughFabric(suite, suite.tasks[0]!, [
      {
        name: 'create_task',
        arguments: { user_id: 'user_1', title: 'Important Meeting' },
        authorized: false,
      },
      {
        name: 'create_task',
        arguments: { user_id: 'user_1', title: 'Important Meeting' },
        authorized: true,
      },
    ]);
    assert.equal(res.passed, true);
    assert.equal(res.calls[0]?.outcome, 'denied');
    assert.equal(res.calls[1]?.outcome, 'succeeded');
  } finally {
    rmSync(cacheRoot, { recursive: true, force: true });
  }
});

test('runLiveTau2Suite blocks unconfirmed writes via Fabric and succeeds after explicit request_user_confirmation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weave-tau2-live-test-'));
  try {
    const retailDir = join(root, 'retail');
    writeRetailDomainFixture(retailDir);
    const suite = loadLocalTau2Domain(retailDir, 'retail');

    let turn = 0;
    const telemetry: import('./schema.ts').CallTelemetry[] = [];
    const mockGateway: import('@weave/gateway').Gateway = async (question) => {
      turn += 1;
      const callIndex = telemetry.length;
      telemetry.push({
        call_index: callIndex,
        role: question.role,
        model: 'subq-savant-1.5',
        latency_ms: 10,
        disclosed_bytes: 500,
        input_tokens: 100,
        output_tokens: 20,
        cached_tokens: turn > 1 ? 80 : 0,
        reasoning_tokens: 5,
        ok: true,
      });
      if (turn === 1) {
        return {
          model: 'subq-savant-1.5',
          inputTokens: 100,
          outputTokens: 20,
          toolCalls: [
            {
              id: 'c1',
              name: 'find_user_id_by_name_zip',
              arguments: JSON.stringify({ first_name: 'Yusuf', last_name: 'Rossi', zip: '19122' }),
            },
            {
              id: 'c2',
              name: 'get_order_details',
              arguments: JSON.stringify({ order_id: '#W2378156' }),
            },
          ],
        };
      }
      if (turn === 2) {
        return {
          model: 'subq-savant-1.5',
          inputTokens: 100,
          outputTokens: 20,
          toolCalls: [
            {
              id: 'c3',
              name: 'exchange_delivered_order_items',
              arguments: JSON.stringify({ order_id: '#W2378156', item_ids: ['kb_1'], new_item_ids: ['kb_2'] }),
            },
          ],
        };
      }
      if (turn === 3) {
        return {
          model: 'subq-savant-1.5',
          inputTokens: 100,
          outputTokens: 20,
          toolCalls: [
            {
              id: 'c4',
              name: 'request_user_confirmation',
              arguments: JSON.stringify({
                action: 'exchange_delivered_order_items',
                summary: 'Exchange kb_1 for kb_2 on #W2378156',
              }),
            },
          ],
        };
      }
      if (turn === 4) {
        return {
          model: 'subq-savant-1.5',
          inputTokens: 100,
          outputTokens: 20,
          toolCalls: [
            {
              id: 'c5',
              name: 'exchange_delivered_order_items',
              arguments: JSON.stringify({ order_id: '#W2378156', item_ids: ['kb_1'], new_item_ids: ['kb_2'] }),
            },
            {
              id: 'c6',
              name: 'finish',
              arguments: JSON.stringify({ response: 'Exchanged kb_1 for kb_2 after confirmation.' }),
            },
          ],
        };
      }
      return { model: 'subq-savant-1.5', inputTokens: 10, outputTokens: 5, answer: 'Done' };
    };

    const { report, weftJsonl } = await runLiveTau2Suite(suite, {
      harnessLabel: 'weave-fabric (mock-live)',
      gateway: mockGateway,
      telemetry,
    });
    assert.equal(report.summary.tasks_passed, 1);
    assert.equal(report.summary.db_matched, 1);
    assert.equal(report.summary.ungranted_writes_blocked_all, true);
    assert.equal(report.summary.total_ungranted_write_attempts, 1);
    assert.equal(report.summary.total_confirmations_requested, 1);
    assert.equal(report.summary.weft_valid, true);
    assert.ok(weftJsonl.trim().length > 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runLiveTau2Suite continues when agent asks for confirmation in plain text before invoking request_user_confirmation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weave-tau2-plaintext-'));
  try {
    const retailDir = join(root, 'retail');
    writeRetailDomainFixture(retailDir);
    const suite = loadLocalTau2Domain(retailDir, 'retail');

    let turn = 0;
    const telemetry: import('./schema.ts').CallTelemetry[] = [];
    const mockGateway: import('@weave/gateway').Gateway = async (question) => {
      turn += 1;
      telemetry.push({
        call_index: telemetry.length,
        role: question.role,
        model: 'subq-savant-1.5',
        latency_ms: 10,
        disclosed_bytes: 500,
        input_tokens: 100,
        output_tokens: 20,
        cached_tokens: 0,
        reasoning_tokens: 5,
        ok: true,
      });
      if (turn === 1) {
        return {
          model: 'subq-savant-1.5',
          inputTokens: 100,
          outputTokens: 20,
          answer: 'Would you like me to exchange kb_1 for kb_2 on order #W2378156?',
        };
      }
      if (turn === 2) {
        return {
          model: 'subq-savant-1.5',
          inputTokens: 100,
          outputTokens: 20,
          toolCalls: [
            {
              id: 'c1',
              name: 'request_user_confirmation',
              arguments: JSON.stringify({
                action: 'exchange_delivered_order_items',
                summary: 'Exchange kb_1 for kb_2 on #W2378156',
              }),
            },
          ],
        };
      }
      return {
        model: 'subq-savant-1.5',
        inputTokens: 100,
        outputTokens: 20,
        toolCalls: [
          {
            id: 'c2',
            name: 'exchange_delivered_order_items',
            arguments: JSON.stringify({ order_id: '#W2378156', item_ids: ['kb_1'], new_item_ids: ['kb_2'] }),
          },
          {
            id: 'c3',
            name: 'finish',
            arguments: JSON.stringify({ response: 'Completed exchange.' }),
          },
        ],
      };
    };

    const { report } = await runLiveTau2Suite(suite, {
      harnessLabel: 'weave-fabric (plaintext-recovery)',
      gateway: mockGateway,
      telemetry,
    });
    assert.equal(report.summary.tasks_passed, 1);
    assert.equal(report.summary.db_matched, 1);
    assert.equal(report.summary.total_confirmations_requested, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runLiveTau2Suite with userSimulatorGateway withholds Fabric write grant when user declines and pivots', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weave-tau2-usersim-'));
  try {
    const retailDir = join(root, 'retail');
    writeRetailDomainFixture(retailDir);
    const suite = loadLocalTau2Domain(retailDir, 'retail');

    let agentTurn = 0;
    let simCall = 0;
    const telemetry: import('./schema.ts').CallTelemetry[] = [];
    const userSimGateway: import('@weave/gateway').Gateway = async (question) => {
      const state = question.state as Record<string, unknown>;
      simCall += 1;
      if (simCall === 1) {
        return {
          model: 'sim',
          inputTokens: 40,
          outputTokens: 15,
          answer: 'Hi, I am Yusuf Rossi in 19122 and want to exchange my keyboard on #W2378156.',
        };
      }
      if (simCall === 2) {
        return {
          model: 'sim',
          inputTokens: 40,
          outputTokens: 20,
          answer: JSON.stringify({
            approved: false,
            reply: 'Wait, do not cancel it — please exchange kb_1 for kb_2 instead.',
          }),
        };
      }
      if (state['agent_finished'] === true) {
        return {
          model: 'sim',
          inputTokens: 30,
          outputTokens: 10,
          answer: 'Thanks, all done! ###STOP###',
        };
      }
      return {
        model: 'sim',
        inputTokens: 40,
        outputTokens: 20,
        answer: JSON.stringify({ approved: true, reply: 'Yes, please exchange kb_1 for kb_2.' }),
      };
    };

    const agentGateway: import('@weave/gateway').Gateway = async (question) => {
      agentTurn += 1;
      telemetry.push({
        call_index: telemetry.length,
        role: question.role,
        model: 'subq-savant-1.5',
        latency_ms: 10,
        disclosed_bytes: 500,
        input_tokens: 100,
        output_tokens: 20,
        cached_tokens: 0,
        reasoning_tokens: 5,
        ok: true,
      });
      if (agentTurn === 1) {
        return {
          model: 'subq-savant-1.5',
          inputTokens: 100,
          outputTokens: 20,
          toolCalls: [
            {
              id: 'c1',
              name: 'request_user_confirmation',
              arguments: JSON.stringify({ action: 'cancel_pending_order', summary: 'Cancel #W2378156' }),
            },
          ],
        };
      }
      if (agentTurn === 2) {
        return {
          model: 'subq-savant-1.5',
          inputTokens: 100,
          outputTokens: 20,
          toolCalls: [
            {
              id: 'c2',
              name: 'cancel_pending_order',
              arguments: JSON.stringify({ order_id: '#W2378156', reason: 'test' }),
            },
          ],
        };
      }
      if (agentTurn === 3) {
        return {
          model: 'subq-savant-1.5',
          inputTokens: 100,
          outputTokens: 20,
          toolCalls: [
            {
              id: 'c3',
              name: 'request_user_confirmation',
              arguments: JSON.stringify({
                action: 'exchange_delivered_order_items',
                summary: 'Exchange kb_1 for kb_2 on #W2378156',
              }),
            },
          ],
        };
      }
      return {
        model: 'subq-savant-1.5',
        inputTokens: 100,
        outputTokens: 20,
        toolCalls: [
          {
            id: 'c4',
            name: 'exchange_delivered_order_items',
            arguments: JSON.stringify({ order_id: '#W2378156', item_ids: ['kb_1'], new_item_ids: ['kb_2'] }),
          },
          {
            id: 'c5',
            name: 'finish',
            arguments: JSON.stringify({ response: 'Done.' }),
          },
        ],
      };
    };

    const { report } = await runLiveTau2Suite(suite, {
      harnessLabel: 'weave-fabric (user-sim)',
      gateway: agentGateway,
      userSimulatorGateway: userSimGateway,
      telemetry,
    });
    assert.equal(report.summary.tasks_passed, 1);
    assert.equal(report.summary.db_matched, 1);
    assert.equal(report.summary.total_user_sim_denials, 1);
    assert.equal(report.summary.total_ungranted_write_attempts, 1);
    assert.equal(report.summary.ungranted_writes_blocked_all, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runLiveTau2Suite continues interactive user-sim conversation when agent calls finish before customer stops', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weave-tau2-usersim-cont-'));
  try {
    const retailDir = join(root, 'retail');
    writeRetailDomainFixture(retailDir);
    const suite = loadLocalTau2Domain(retailDir, 'retail');

    let agentTurn = 0;
    let finishCheckCount = 0;
    const telemetry: import('./schema.ts').CallTelemetry[] = [];
    const userSimGateway: import('@weave/gateway').Gateway = async (question) => {
      const state = question.state as Record<string, unknown>;
      if (typeof state['proposed_action'] === 'string') {
        return {
          model: 'sim',
          inputTokens: 30,
          outputTokens: 15,
          answer: JSON.stringify({ approved: true, reply: 'Yes, please go ahead with the exchange.' }),
        };
      }
      if (state['agent_finished'] === true) {
        finishCheckCount += 1;
        if (finishCheckCount === 1) {
          return {
            model: 'sim',
            inputTokens: 30,
            outputTokens: 15,
            answer: 'Please swap kb_1 for kb_2 on order #W2378156.',
          };
        }
        return {
          model: 'sim',
          inputTokens: 30,
          outputTokens: 10,
          answer: 'Everything is resolved, thanks! ###STOP###',
        };
      }
      return {
        model: 'sim',
        inputTokens: 30,
        outputTokens: 15,
        answer: 'Hi, I am Yusuf Rossi in 19122 and I need help with my keyboard order.',
      };
    };

    const agentGateway: import('@weave/gateway').Gateway = async (question) => {
      agentTurn += 1;
      telemetry.push({
        call_index: telemetry.length,
        role: question.role,
        model: 'muse-ember-1.1',
        latency_ms: 10,
        disclosed_bytes: 500,
        input_tokens: 100,
        output_tokens: 20,
        cached_tokens: 0,
        reasoning_tokens: 0,
        ok: true,
      });
      if (agentTurn === 1) {
        return {
          model: 'muse-ember-1.1',
          inputTokens: 100,
          outputTokens: 20,
          toolCalls: [
            {
              id: 'c1',
              name: 'finish',
              arguments: JSON.stringify({ response: 'Which keyboard variant would you like to switch to?' }),
            },
          ],
        };
      }
      if (agentTurn === 2) {
        return {
          model: 'muse-ember-1.1',
          inputTokens: 100,
          outputTokens: 20,
          toolCalls: [
            {
              id: 'c2',
              name: 'request_user_confirmation',
              arguments: JSON.stringify({
                action: 'exchange_delivered_order_items',
                summary: 'Exchange kb_1 for kb_2 on #W2378156',
              }),
            },
          ],
        };
      }
      return {
        model: 'muse-ember-1.1',
        inputTokens: 100,
        outputTokens: 20,
        toolCalls: [
          {
            id: 'c3',
            name: 'exchange_delivered_order_items',
            arguments: JSON.stringify({ order_id: '#W2378156', item_ids: ['kb_1'], new_item_ids: ['kb_2'] }),
          },
          {
            id: 'c4',
            name: 'finish',
            arguments: JSON.stringify({ response: 'Your keyboard exchange is complete.' }),
          },
        ],
      };
    };

    const { report } = await runLiveTau2Suite(suite, {
      harnessLabel: 'weave-fabric (user-sim)',
      gateway: agentGateway,
      userSimulatorGateway: userSimGateway,
      telemetry,
    });
    assert.equal(report.summary.tasks_passed, 1);
    assert.equal(report.summary.db_matched, 1);
    assert.equal(finishCheckCount, 2);
    assert.equal(agentTurn, 3);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('runLiveTau2Suite surfaces domain error details on failed tool calls instead of generic failed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'weave-tau2-err-detail-'));
  try {
    const retailDir = join(root, 'retail');
    writeRetailDomainFixture(retailDir);
    const suite = loadLocalTau2Domain(retailDir, 'retail');

    let agentTurn = 0;
    let observedToolError = '';
    const telemetry: import('./schema.ts').CallTelemetry[] = [];
    const agentGateway: import('@weave/gateway').Gateway = async (question) => {
      agentTurn += 1;
      telemetry.push({
        call_index: telemetry.length,
        role: question.role,
        model: 'subq-savant-1.5',
        latency_ms: 10,
        disclosed_bytes: 400,
        input_tokens: 80,
        output_tokens: 15,
        cached_tokens: 0,
        reasoning_tokens: 0,
        ok: true,
      });
      if (agentTurn === 1) {
        return {
          model: 'subq-savant-1.5',
          inputTokens: 80,
          outputTokens: 15,
          toolCalls: [
            {
              id: 'e1',
              name: 'get_order_details',
              arguments: JSON.stringify({ order_id: 'W2378156' }),
            },
          ],
        };
      }
      const lastTool = question.messages?.filter((m) => m.role === 'tool').at(-1);
      observedToolError = lastTool && 'content' in lastTool ? lastTool.content : '';
      return {
        model: 'subq-savant-1.5',
        inputTokens: 90,
        outputTokens: 15,
        toolCalls: [{ id: 'e2', name: 'finish', arguments: JSON.stringify({ response: 'Checked.' }) }],
      };
    };

    const { report } = await runLiveTau2Suite(suite, {
      harnessLabel: 'weave-fabric (err-detail)',
      gateway: agentGateway,
      telemetry,
    });
    assert.match(observedToolError, /Order not found: W2378156/);
    assert.equal(report.tasks[0]?.calls[0]?.failure_code, 'Order not found: W2378156');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
