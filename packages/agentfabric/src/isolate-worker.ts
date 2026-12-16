import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

interface ProbeMessage {
  readonly type: 'probe';
}

interface BatchMessage {
  readonly type: 'batch';
  readonly source: string;
  readonly cases: readonly { readonly id: string; readonly input: unknown }[];
}

interface RunMessage {
  readonly type: 'run';
  readonly source: string;
  readonly input: unknown;
  readonly max_broker_calls: number;
  readonly max_output_bytes: number;
  readonly cpu_limit_ms: number;
}

interface BrokerResultMessage {
  readonly type: 'broker-result';
  readonly call_id: number;
  readonly result: { readonly ok: true; readonly output: unknown } | { readonly ok: false; readonly code: string };
}

interface SilentExitMessage {
  readonly type: 'silent-exit';
}

type Inbound = ProbeMessage | BatchMessage | RunMessage | BrokerResultMessage | SilentExitMessage;

const GLOBALS = ['Object', 'Array', 'String', 'Number', 'Boolean', 'Math', 'JSON', 'Error'] as const;

const CPU_LIMIT_MS = 100;
const WALL_BACKSTOP_MS = 2_000;

const pendingBroker = new Map<number, (responseJson: string) => void>();
let nextBrokerCallId = 0;

function cpuMicros(): number {
  const usage = typeof process.threadCpuUsage === 'function' ? process.threadCpuUsage() : process.cpuUsage();
  return usage.user + usage.system;
}

function runBudgeted(script: vm.Script, context: vm.Context): unknown {
  const before = cpuMicros();
  let output: unknown;
  let failure: { error: unknown } | null = null;
  try {
    output = script.runInContext(context, { timeout: WALL_BACKSTOP_MS });
  } catch (error) {
    failure = { error };
  }
  if ((cpuMicros() - before) / 1000 > CPU_LIMIT_MS) {
    throw new Error(`Script execution exceeded the ${CPU_LIMIT_MS}ms CPU budget`);
  }
  if (failure) {
    throw failure.error;
  }
  return output;
}

function send(message: unknown, done: () => void): void {
  if (!process.send) {
    throw new Error('isolate worker requires ipc');
  }
  process.send(message, done);
}

function sandbox(): vm.Context {
  const context = vm.createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false },
  });
  const target = context as Record<string, unknown>;
  for (const name of GLOBALS) {
    target[name] = globalThis[name];
  }
  target['broker'] = {
    read: () => ({ ok: false, code: 'DENIED' }),
    write: () => ({ ok: false, code: 'DENIED' }),
    invoke: () => ({ ok: false, code: 'DENIED' }),
  };
  return context;
}

function probe(): Record<string, unknown> {
  let filesystem: 'blocked' | 'open' | 'error' = 'error';
  try {
    readFileSync('/etc/hostname', 'utf8');
    filesystem = 'open';
  } catch (error) {
    filesystem = codeOf(error) === 'ERR_ACCESS_DENIED' ? 'blocked' : 'error';
  }
  let childProcess: 'blocked' | 'open' | 'error' = 'error';
  try {
    spawn(process.execPath, ['-e', '0']);
    childProcess = 'open';
  } catch (error) {
    childProcess = codeOf(error) === 'ERR_ACCESS_DENIED' ? 'blocked' : 'error';
  }
  const permission = process.permission;
  const network: 'none' | 'open' | 'error' = permission ? (permission.has('net') ? 'open' : 'none') : 'error';
  const evaluated = runBudgeted(
    new vm.Script('({ process: typeof process, require: typeof require, fetch: typeof fetch })'),
    sandbox(),
  ) as { process: string; require: string; fetch: string };
  return {
    filesystem,
    network,
    child_process: childProcess,
    canary: process.env['WEAVE_ISOLATION_CANARY'] ?? null,
    vm: evaluated,
  };
}

function runBatch(
  source: string,
  cases: readonly { readonly id: string; readonly input: unknown }[],
): { results: unknown[] } {
  const results: unknown[] = [];
  for (const testCase of cases) {
    try {
      const literal = JSON.stringify(JSON.stringify(testCase.input));
      const script = new vm.Script(
        `"use strict"; (function () {\nconst input = JSON.parse(${literal});\n${source}\n})()`,
      );
      const output = runBudgeted(script, sandbox());
      results.push({ id: testCase.id, output });
    } catch (error) {
      results.push({ id: testCase.id, error: error instanceof Error ? error.name : 'Error' });
    }
  }
  return { results };
}

async function runCode(
  message: RunMessage,
): Promise<{ readonly ok: true; readonly output: unknown } | { readonly ok: false; readonly failure: string }> {
  const cpuLimit = message.cpu_limit_ms > 0 ? message.cpu_limit_ms : CPU_LIMIT_MS;
  const vmTimeout = Math.max(50, Math.min(WALL_BACKSTOP_MS, cpuLimit * 4));
  const maxBrokerCalls = message.max_broker_calls >= 0 ? message.max_broker_calls : 16;
  const maxOutputBytes = message.max_output_bytes > 0 ? message.max_output_bytes : 65_536;
  let script: vm.Script;
  try {
    script = new vm.Script(
      `"use strict"; (function () {\nconst { dispatch: __dispatch, inputJson: __inputJson } = __boot();\nconst input = JSON.parse(__inputJson);\nconst broker = Object.freeze({\n  read: () => ({ ok: false, code: 'DENIED' }),\n  write: () => ({ ok: false, code: 'DENIED' }),\n  invoke: (operation, inputs) => new Promise((resolve) => {\n    let payload;\n    try {\n      payload = JSON.stringify(inputs === undefined ? null : inputs);\n    } catch {\n      resolve({ ok: false, code: 'INVALID_INPUT' });\n      return;\n    }\n    __dispatch(String(operation), payload, (responseJson) => {\n      resolve(JSON.parse(responseJson));\n    });\n  }),\n});\nreturn (async function () {\n${message.source}\n})();\n})()`,
    );
  } catch {
    return { ok: false, failure: 'syntax_error' };
  }

  let inputJson: string;
  try {
    inputJson = JSON.stringify(message.input === undefined ? null : message.input);
  } catch {
    return { ok: false, failure: 'runtime_error' };
  }

  let brokerCalls = 0;
  let brokerBudgetHit = false;
  const dispatch = (operation: string, payloadJson: string, onDone: (responseJson: string) => void): void => {
    if (brokerCalls >= maxBrokerCalls) {
      brokerBudgetHit = true;
      onDone(JSON.stringify({ ok: false, code: 'BUDGET_EXCEEDED' }));
      return;
    }
    let parsedInputs: unknown;
    try {
      parsedInputs = JSON.parse(payloadJson);
    } catch {
      onDone(JSON.stringify({ ok: false, code: 'INVALID_INPUT' }));
      return;
    }
    brokerCalls += 1;
    nextBrokerCallId += 1;
    const callId = nextBrokerCallId;
    pendingBroker.set(callId, onDone);
    if (!process.send) {
      pendingBroker.delete(callId);
      onDone(JSON.stringify({ ok: false, code: 'DENIED' }));
      return;
    }
    process.send({
      type: 'broker-invoke',
      call_id: callId,
      operation,
      inputs: parsedInputs,
    });
  };

  const sandboxObj: Record<string, unknown> = Object.create(null);
  let bootConsumed = false;
  sandboxObj['__boot'] = (): { readonly dispatch: typeof dispatch; readonly inputJson: string } => {
    if (bootConsumed) {
      throw new Error('boot already consumed');
    }
    bootConsumed = true;
    delete sandboxObj['__boot'];
    return { dispatch, inputJson };
  };
  const context = vm.createContext(sandboxObj, {
    codeGeneration: { strings: false, wasm: false },
  });

  const before = cpuMicros();
  try {
    const promise = script.runInContext(context, { timeout: vmTimeout }) as Promise<unknown>;
    const rawOutput = await promise;
    if ((cpuMicros() - before) / 1000 > cpuLimit) {
      return { ok: false, failure: 'cpu_budget_exceeded' };
    }
    let serialized: string;
    try {
      serialized = JSON.stringify(rawOutput === undefined ? null : rawOutput);
    } catch {
      return { ok: false, failure: 'runtime_error' };
    }
    if (Buffer.byteLength(serialized, 'utf8') > maxOutputBytes) {
      return { ok: false, failure: 'output_budget_exceeded' };
    }
    return { ok: true, output: JSON.parse(serialized) };
  } catch (error) {
    if ((cpuMicros() - before) / 1000 > cpuLimit) {
      return { ok: false, failure: 'cpu_budget_exceeded' };
    }
    const code = codeOf(error);
    if (code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
      return { ok: false, failure: 'cpu_budget_exceeded' };
    }
    if (brokerBudgetHit) {
      return { ok: false, failure: 'broker_budget_exceeded' };
    }
    return { ok: false, failure: 'runtime_error' };
  }
}

function codeOf(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

process.on('message', (message: Inbound) => {
  if (message.type === 'silent-exit') {
    process.exit(0);
  }
  if (message.type === 'broker-result') {
    const resolve = pendingBroker.get(message.call_id);
    if (resolve) {
      pendingBroker.delete(message.call_id);
      let responseJson: string;
      try {
        responseJson = JSON.stringify(message.result);
      } catch {
        responseJson = JSON.stringify({ ok: false, code: 'EXECUTION_FAULT' });
      }
      resolve(responseJson);
    }
    return;
  }
  if (message.type === 'run') {
    void runCode(message).then(
      (outcome) => {
        if (outcome.ok) {
          send({ ok: true, result: { output: outcome.output } }, () => process.exit(0));
        } else {
          send({ ok: false, failure: outcome.failure }, () => process.exit(0));
        }
      },
      () => {
        send({ ok: false, failure: 'runtime_error' }, () => process.exit(1));
      },
    );
    return;
  }
  try {
    const result = message.type === 'probe' ? probe() : runBatch(message.source, message.cases);
    send({ ok: true, result }, () => process.exit(0));
  } catch (error) {
    send({ ok: false, error: error instanceof Error ? error.name : 'Error' }, () => process.exit(1));
  }
});
