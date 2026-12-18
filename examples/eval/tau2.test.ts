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
