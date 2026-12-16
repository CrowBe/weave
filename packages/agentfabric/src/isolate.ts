import { spawn, type Serializable } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { IsolationReport } from '@weave/agentsop';
import { digest } from './digest.js';
import type { ShellClock, ShellTimer } from './shell.js';

export type IsolationMode = 'enforcing' | 'unsupported';

export interface IsolatedCase {
  readonly id: string;
  readonly input: unknown;
}

export interface IsolatedResult {
  readonly id: string;
  readonly output?: unknown;
  readonly error?: string;
}

export const CODE_RUN_FAILURES = [
  'syntax_error',
  'runtime_error',
  'cpu_budget_exceeded',
  'output_budget_exceeded',
  'broker_budget_exceeded',
  'timeout',
  'cancelled',
  'denied',
  'isolation_unsupported',
] as const;

export type CodeRunFailure = (typeof CODE_RUN_FAILURES)[number];

export interface CodeBrokerRequest {
  readonly call_id: number;
  readonly operation: string;
  readonly inputs: unknown;
}

export type CodeBrokerResponse =
  | { readonly ok: true; readonly output: unknown }
  | { readonly ok: false; readonly code: string };

export type CodeBrokerHandler = (request: CodeBrokerRequest) => Promise<CodeBrokerResponse> | CodeBrokerResponse;

export interface CodeBrokerCall {
  readonly call_id: number;
  readonly operation: string;
  readonly input_digest: string;
  readonly ok: boolean;
  readonly code: string | null;
  readonly output_digest: string | null;
  readonly latency_ms: number;
}

export interface CodeRunOptions {
  readonly source: string;
  readonly input: unknown;
  readonly broker?: CodeBrokerHandler;
  readonly max_broker_calls?: number;
  readonly max_output_bytes?: number;
  readonly cpu_limit_ms?: number;
  readonly max_wall_ms?: number;
  readonly clock?: ShellClock;
  readonly timer?: ShellTimer;
  readonly signal?: AbortSignal;
}

export type CodeRunResult =
  | {
      readonly ok: true;
      readonly output: unknown;
      readonly source_digest: string;
      readonly input_digest: string;
      readonly output_digest: string;
      readonly broker_calls: readonly CodeBrokerCall[];
      readonly latency_ms: number;
    }
  | {
      readonly ok: false;
      readonly failure: CodeRunFailure;
      readonly source_digest: string;
      readonly input_digest: string;
      readonly broker_calls: readonly CodeBrokerCall[];
      readonly latency_ms: number;
    };

interface WorkerSuccess {
  readonly ok: true;
  readonly result: unknown;
}

interface WorkerBrokerInvoke {
  readonly type: 'broker-invoke';
  readonly call_id: number;
  readonly operation: string;
  readonly inputs: unknown;
}

interface WorkerFailure {
  readonly ok: false;
  readonly failure?: string;
}

const DEFAULT_MAX_BROKER_CALLS = 16;
const DEFAULT_MAX_OUTPUT_BYTES = 65_536;
const DEFAULT_CPU_LIMIT_MS = 100;
const DEFAULT_MAX_WALL_MS = 5_000;

const WORKER = fileURLToPath(new URL('./isolate-worker.js', import.meta.url));

export class IsolateRunner {
  probeRuns = 0;
  executeRuns = 0;
  private report: IsolationReport | null = null;
  dispatchedCaseKeys: string[] = [];

  currentReport(): IsolationReport | null {
    return this.report;
  }

  constructor(private readonly mode: IsolationMode) {}

  async prove(): Promise<IsolationReport> {
    if (this.report) {
      return this.report;
    }
    if (this.mode === 'unsupported') {
      this.report = unsupported();
      return this.report;
    }
    this.probeRuns += 1;
    const response = await this.spawnWorker({ type: 'probe' });
    const result = response as {
      filesystem?: string;
      network?: string;
      child_process?: string;
      canary?: unknown;
      vm?: { process?: string; require?: string; fetch?: string };
    };
    const filesystem = result.filesystem === 'blocked' ? 'blocked' : 'open';
    const network = result.network === 'none' ? 'none' : 'open';
    const child_process = result.child_process === 'blocked' ? 'blocked' : 'open';
    const credentials = result.canary == null ? 'absent' : 'visible';
    const evaluated_process = result.vm?.process === 'undefined' ? 'undefined' : 'defined';
    const evaluated_require = result.vm?.require === 'undefined' ? 'undefined' : 'defined';
    const evaluated_fetch = result.vm?.fetch === 'undefined' ? 'undefined' : 'defined';
    const supported =
      filesystem === 'blocked' &&
      network === 'none' &&
      child_process === 'blocked' &&
      credentials === 'absent' &&
      evaluated_process === 'undefined' &&
      evaluated_require === 'undefined' &&
      evaluated_fetch === 'undefined';
    const body: Omit<IsolationReport, 'report_id'> = {
      supported,
      tier: 'untrusted',
      filesystem,
      network,
      child_process,
      credentials,
      evaluated_process,
      evaluated_require,
      evaluated_fetch,
      held_out_mounted: false,
      host_process: evaluated_process === 'undefined' ? 'unreachable' : 'unprobed',
      broker: 'resolver-context',
      limits: { memory_bytes: 32 * 1024 * 1024, cpu_ms: 100 },
    };
    const report: IsolationReport = { ...body, report_id: digest(body) };
    this.report = report;
    return report;
  }

  async runCases(source: string, cases: readonly IsolatedCase[]): Promise<IsolatedResult[]> {
    const report = await this.prove();
    if (!report.supported) {
      throw new Error('isolation unsupported');
    }
    for (const testCase of cases) {
      if (testCase && typeof testCase === 'object' && 'expected' in testCase) {
        throw new Error('held-out expectation must not cross the isolation boundary');
      }
    }
    this.dispatchedCaseKeys = ['id', 'input'];
    this.executeRuns += 1;
    const response = (await this.spawnWorker({
      type: 'batch',
      source,
      cases: cases.map((testCase) => ({ id: testCase.id, input: testCase.input })),
    })) as { results?: IsolatedResult[] };
    return response.results ?? [];
  }

  async endedWithoutResult(): Promise<{ readonly ok: false; readonly failure: string }> {
    try {
      await this.spawnWorker({ type: 'silent-exit' });
      return { ok: false, failure: 'no result' };
    } catch (error) {
      return { ok: false, failure: error instanceof Error ? error.message : 'no result' };
    }
  }

  async runCode(options: CodeRunOptions): Promise<CodeRunResult> {
    const now = (): number => (options.clock ? options.clock.now() : 0);
    const started = now();
    const source_digest = digest(options.source);
    const input_digest = digest(options.input === undefined ? null : options.input);
    const brokerCalls: CodeBrokerCall[] = [];
    const elapsed = (): number => Math.max(0, Math.round(now() - started));

    if (options.signal?.aborted) {
      return {
        ok: false,
        failure: 'cancelled',
        source_digest,
        input_digest,
        broker_calls: brokerCalls,
        latency_ms: elapsed(),
      };
    }

    const report = await this.prove();
    if (!report.supported) {
      return {
        ok: false,
        failure: 'isolation_unsupported',
        source_digest,
        input_digest,
        broker_calls: brokerCalls,
        latency_ms: elapsed(),
      };
    }

    const maxBrokerCalls =
      options.max_broker_calls !== undefined &&
      Number.isSafeInteger(options.max_broker_calls) &&
      options.max_broker_calls >= 0
        ? options.max_broker_calls
        : DEFAULT_MAX_BROKER_CALLS;
    const maxOutputBytes =
      options.max_output_bytes !== undefined &&
      Number.isSafeInteger(options.max_output_bytes) &&
      options.max_output_bytes > 0
        ? options.max_output_bytes
        : DEFAULT_MAX_OUTPUT_BYTES;
    const cpuLimitMs =
      options.cpu_limit_ms !== undefined && Number.isSafeInteger(options.cpu_limit_ms) && options.cpu_limit_ms > 0
        ? options.cpu_limit_ms
        : DEFAULT_CPU_LIMIT_MS;
    const maxWallMs =
      options.max_wall_ms !== undefined && Number.isSafeInteger(options.max_wall_ms) && options.max_wall_ms > 0
        ? options.max_wall_ms
        : DEFAULT_MAX_WALL_MS;

    this.executeRuns += 1;

    return new Promise<CodeRunResult>((resolve) => {
      const child = spawn(
        process.execPath,
        ['--permission', `--allow-fs-read=${WORKER}`, '--max-old-space-size=32', WORKER],
        {
          stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
          env: {},
        },
      );
      const stopTimer = new AbortController();
      let settled = false;
      let parentBrokerCount = 0;

      const finish = (outcome: CodeRunResult): void => {
        if (settled) {
          return;
        }
        settled = true;
        stopTimer.abort();
        options.signal?.removeEventListener('abort', onAbort);
        resolve(outcome);
      };

      const terminate = (failure: CodeRunFailure): void => {
        try {
          child.kill('SIGKILL');
        } catch {}
        finish({
          ok: false,
          failure,
          source_digest,
          input_digest,
          broker_calls: brokerCalls,
          latency_ms: elapsed(),
        });
      };

      const onAbort = (): void => {
        terminate('cancelled');
      };

      if (options.signal) {
        if (options.signal.aborted) {
          terminate('cancelled');
          return;
        }
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      if (options.timer) {
        void options.timer.sleep(maxWallMs, stopTimer.signal).then(
          () => {
            if (!settled) {
              terminate('timeout');
            }
          },
          () => undefined,
        );
      }

      const handleBroker = async (msg: WorkerBrokerInvoke): Promise<void> => {
        const callStart = now();
        const callInputDigest = digest(msg.inputs === undefined ? null : msg.inputs);
        let response: CodeBrokerResponse;
        if (parentBrokerCount >= maxBrokerCalls) {
          response = { ok: false, code: 'BUDGET_EXCEEDED' };
        } else {
          parentBrokerCount += 1;
          if (!options.broker) {
            response = { ok: false, code: 'DENIED' };
          } else {
            try {
              response = await options.broker({
                call_id: msg.call_id,
                operation: msg.operation,
                inputs: msg.inputs,
              });
            } catch {
              response = { ok: false, code: 'EXECUTION_FAULT' };
            }
          }
        }
        const callLatency = Math.max(0, Math.round(now() - callStart));
        brokerCalls.push({
          call_id: msg.call_id,
          operation: msg.operation,
          input_digest: callInputDigest,
          ok: response.ok,
          code: response.ok ? null : response.code,
          output_digest: response.ok ? digest(response.output === undefined ? null : response.output) : null,
          latency_ms: callLatency,
        });
        if (!settled && child.connected) {
          try {
            child.send({
              type: 'broker-result',
              call_id: msg.call_id,
              result: response,
            });
          } catch {}
        }
      };

      child.on('message', (payload: WorkerBrokerInvoke | WorkerSuccess | WorkerFailure) => {
        if (settled || !payload || typeof payload !== 'object') {
          return;
        }
        if ('type' in payload && payload.type === 'broker-invoke') {
          void handleBroker(payload);
          return;
        }
        if ('ok' in payload && payload.ok === true) {
          const resultObj = payload.result as { output?: unknown } | undefined;
          const output = resultObj?.output === undefined ? null : resultObj.output;
          let serialized: string;
          try {
            serialized = JSON.stringify(output);
          } catch {
            finish({
              ok: false,
              failure: 'runtime_error',
              source_digest,
              input_digest,
              broker_calls: brokerCalls,
              latency_ms: elapsed(),
            });
            return;
          }
          if (Buffer.byteLength(serialized, 'utf8') > maxOutputBytes) {
            finish({
              ok: false,
              failure: 'output_budget_exceeded',
              source_digest,
              input_digest,
              broker_calls: brokerCalls,
              latency_ms: elapsed(),
            });
            return;
          }
          finish({
            ok: true,
            output,
            source_digest,
            input_digest,
            output_digest: digest(output),
            broker_calls: brokerCalls,
            latency_ms: elapsed(),
          });
          return;
        }
        const failure = normalizeCodeRunFailure('failure' in payload ? payload.failure : undefined);
        finish({
          ok: false,
          failure,
          source_digest,
          input_digest,
          broker_calls: brokerCalls,
          latency_ms: elapsed(),
        });
      });

      child.once('error', () => {
        finish({
          ok: false,
          failure: 'runtime_error',
          source_digest,
          input_digest,
          broker_calls: brokerCalls,
          latency_ms: elapsed(),
        });
      });

      child.once('exit', () => {
        if (!settled) {
          finish({
            ok: false,
            failure: 'runtime_error',
            source_digest,
            input_digest,
            broker_calls: brokerCalls,
            latency_ms: elapsed(),
          });
        }
      });

      child.send({
        type: 'run',
        source: options.source,
        input: options.input === undefined ? null : options.input,
        max_broker_calls: maxBrokerCalls,
        max_output_bytes: maxOutputBytes,
        cpu_limit_ms: cpuLimitMs,
      });
    });
  }

  private spawnWorker(message: Serializable): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        ['--permission', `--allow-fs-read=${WORKER}`, '--max-old-space-size=32', WORKER],
        {
          stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
          env: {},
        },
      );
      let settled = false;
      const finish = (error: Error | null, value?: unknown): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (error) {
          reject(error);
        } else {
          resolve(value);
        }
      };
      let stderr = '';
      child.stderr?.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.once('message', (payload: WorkerSuccess) => {
        if (!payload || payload.ok !== true) {
          finish(new Error('isolate worker rejected the run'));
          return;
        }
        finish(null, payload.result);
      });
      child.once('error', (error) => finish(error));
      child.once('exit', (code) => {
        if (!settled) {
          finish(new Error(stderr.trim() || `isolate worker exited ${code ?? 'unknown'}`));
        }
      });
      child.send(message);
    });
  }
}

function unsupported(): IsolationReport {
  const body = {
    supported: false,
    tier: 'untrusted' as const,
    filesystem: 'unprobed' as const,
    network: 'unprobed' as const,
    child_process: 'unprobed' as const,
    credentials: 'unprobed' as const,
    evaluated_process: 'unprobed' as const,
    evaluated_require: 'unprobed' as const,
    evaluated_fetch: 'unprobed' as const,
    held_out_mounted: false as const,
    host_process: 'unprobed' as const,
    broker: 'resolver-context' as const,
    limits: { memory_bytes: 32 * 1024 * 1024, cpu_ms: 100 },
  };
  return { ...body, report_id: digest(body) };
}

function normalizeCodeRunFailure(raw: unknown): CodeRunFailure {
  if (typeof raw === 'string' && (CODE_RUN_FAILURES as readonly string[]).includes(raw)) {
    return raw as CodeRunFailure;
  }
  return 'runtime_error';
}

export async function isolatedCall(
  runner: IsolateRunner,
  source: string,
  input: unknown,
): Promise<{ readonly ok: true; readonly output: unknown } | { readonly ok: false; readonly failure: string }> {
  let results: IsolatedResult[];
  try {
    results = await runner.runCases(source, [{ id: 'call', input }]);
  } catch (error) {
    return { ok: false, failure: error instanceof Error ? error.message : 'isolation failed' };
  }
  const result = results[0];
  if (!result || result.error) {
    return { ok: false, failure: result?.error ?? 'isolate error' };
  }
  return { ok: true, output: result.output };
}
