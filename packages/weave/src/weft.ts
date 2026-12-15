import type { Event, RequestRecord, State } from './state.js';

export interface WeftRecordShape {
  readonly schema: 'weft.record@1';
  readonly trace_id: string;
  readonly record_id: string;
  readonly emitter: { readonly kind: 'loom' | 'gateway' | 'fabric' | 'external'; readonly id: string };
  readonly sequence: number;
  readonly kind: string;
  readonly thread_id: string | null;
  readonly parent_id: string | null;
  readonly links: readonly { readonly rel: string; readonly record_id: string }[];
  readonly evidence: readonly { readonly source: string; readonly ref: string }[];
  readonly fields: Readonly<Record<string, unknown>>;
}

export interface WeftPort {
  readonly trace_id: string;
  readonly emitter_id: string;
  emit(record: WeftRecordShape): unknown;
}

interface RouteTracker {
  readonly request: number;
  readonly id: string;
  readonly unit: string;
  readonly request_ref: string;
}

function attemptNumber(requests: readonly RequestRecord[], group: string, upto: number): number {
  let count = 0;
  for (let i = 0; i <= upto; i++) {
    const r = requests[i]!;
    if (r.task.kind + '-' + r.task.seq === group) count++;
  }
  return count;
}

export class LoomWeft {
  private enabled = false;
  private sequence = 0;
  private readonly routesByTask = new Map<string, RouteTracker>();
  private readonly archiveKeys = new Map<number, string>();

  constructor(
    private readonly port: WeftPort,
    private readonly disclosedModels: readonly string[] = [],
  ) {}

  enable(): void {
    this.enabled = true;
  }

  private send(
    record_id: string,
    kind: string,
    parent_id: string | null,
    links: readonly { readonly rel: string; readonly record_id: string }[],
    evidence: readonly { readonly source: string; readonly ref: string }[],
    fields: Readonly<Record<string, unknown>>,
  ): void {
    if (!this.enabled) return;
    const sequence = this.sequence++;
    deliver(this.port, {
      schema: 'weft.record@1',
      trace_id: this.port.trace_id,
      record_id,
      emitter: { kind: 'loom', id: this.port.emitter_id },
      sequence,
      kind,
      thread_id: null,
      parent_id,
      links,
      evidence,
      fields,
    });
  }

  onEvent(event: Event, state: State): void {
    switch (event.kind) {
      case 'received': {
        const { input } = event;
        if (input.accepted && input.command.kind === 'archive' && input.effect) {
          this.archiveKeys.set(input.command.id, input.effect.key);
        }
        break;
      }
      case 'asked': {
        if (!this.enabled) return;
        const request = state.requests.length - 1;
        const req = state.requests[request]!;
        const evidence = [{ source: 'observation', ref: 'ask-' + request }] as const;
        this.send('ctx-' + request, 'context.assembled', null, [], evidence, {
          assembly_ref: 'asm-' + request,
          consumer: req.role,
          source_revision: req.task.seq,
          omissions: req.omitted ?? 0,
          ...(req.disclosedBytes !== undefined ? { disclosed_bytes: req.disclosedBytes } : {}),
        });
        if (req.remaining !== undefined) {
          const reserved = state.requests.length;
          const limit = req.remaining + reserved;
          this.send('budget-ask-' + request, 'budget', 'ctx-' + request, [], evidence, {
            line: 'judgments',
            limit,
            reserved,
            spent: reserved,
          });
        }
        break;
      }
      case 'limited': {
        if (!this.enabled) return;
        const limitIndex = state.limits.length - 1;
        this.send(
          'budget-limit-' + limitIndex,
          'budget',
          null,
          [],
          [{ source: 'observation', ref: 'limit-' + event.task.seq }],
          {
            line: 'judgments',
            limit: event.limit,
            reserved: event.limit,
            spent: event.limit,
          },
        );
        break;
      }
      case 'decided': {
        const request = event.request;
        const req = state.requests[request]!;
        const result = state.results[state.results.length - 1]!;
        const group = req.task.kind + '-' + req.task.seq;
        const prior = this.routesByTask.get(group);
        const previous = prior?.request ?? null;
        const request_ref = prior?.request_ref ?? 'request-' + request;
        const model =
          event.decision && this.disclosedModels.includes(event.decision.model) ? event.decision.model : null;
        const routed_unit = model ?? req.role;
        const evidence = [
          { source: 'observation', ref: 'result-' + request },
          { source: 'inference_request', ref: request_ref },
        ] as const;
        let route = prior;
        if (!prior || prior.unit !== routed_unit) {
          const routeId = 'route-' + request;
          route = { request, id: routeId, unit: routed_unit, request_ref };
          this.send(
            routeId,
            'route.selected',
            null,
            prior
              ? [
                  { rel: 'supersedes', record_id: prior.id },
                  { rel: 'caused_by', record_id: 'attempt-' + previous },
                ]
              : [],
            evidence,
            {
              request_ref,
              routed_unit,
              ...((event.decision?.cachedTokens ?? 0) > 0 ? { prefix_cache: 'hit' } : {}),
            },
          );
        } else {
          route = { ...prior, request };
        }
        this.routesByTask.set(group, route);
        if (!this.enabled) return;

        const attemptNo = req.attempt ?? attemptNumber(state.requests, group, request);
        const disposition = event.interrupted
          ? 'uncertain'
          : !event.decision
            ? 'failed'
            : result.obsolete
              ? 'unaccepted'
              : 'accepted';

        if (event.decision?.confidence !== undefined) {
          this.send('judge-' + request, 'judgment', route.id, [], evidence, {
            site: req.role,
            request_ref,
            accepted: !event.lowConfidence,
            confidence: event.decision.confidence,
            routed_unit,
          });
        }

        const attemptId = 'attempt-' + request;
        this.send(
          attemptId,
          'inference.attempt',
          route.id,
          previous === null ? [] : [{ rel: 'retry_of', record_id: 'attempt-' + previous }],
          evidence,
          {
            request_ref,
            routed_unit,
            attempt_no: attemptNo,
            disposition,
            ...(event.interrupted ? {} : { latency_ms: event.elapsed }),
            ...(event.decision
              ? { input_tokens: event.decision.inputTokens, output_tokens: event.decision.outputTokens }
              : {}),
          },
        );

        if (disposition === 'failed') {
          this.send('error-' + request, 'error', attemptId, [], evidence, {
            code: 'decision_unavailable',
            retryable: req.task.kind === 'route' ? attemptNo < 3 : attemptNo < 2,
          });
        }
        break;
      }
      case 'inspected': {
        if (!this.enabled) return;
        const s = event.scope;
        const action_ref =
          'source' in s ? 'read-' + s.id + '-' + s.watermark + '-' + s.source : 'read-' + s.id + '-' + s.watermark;
        this.send(
          'act-' + this.sequence,
          'action.transition',
          null,
          [],
          [{ source: 'observation', ref: 'obj-' + s.id + '-' + s.rev }],
          {
            action_ref,
            operation: 'source.inspect',
            state: event.evidence ? 'succeeded' : 'failed',
            contract_rev: 'r1',
          },
        );
        break;
      }
      case 'dispatched': {
        if (!this.enabled) return;
        const s = event.scope;
        const action_ref =
          state.objectives[s.id - 1]?.effect?.key ??
          this.archiveKeys.get(s.id) ??
          'archive-' + s.id + '-' + s.watermark;
        this.send(
          'act-' + this.sequence,
          'action.transition',
          null,
          [],
          [{ source: 'observation', ref: 'obj-' + s.id + '-' + s.rev }],
          {
            action_ref,
            operation: 'report.archive',
            state: 'running',
            contract_rev: 'r1',
          },
        );
        break;
      }
      case 'settled': {
        if (!this.enabled) return;
        const s = event.scope;
        const action_ref =
          this.archiveKeys.get(s.id) ??
          state.objectives[s.id - 1]?.effect?.key ??
          'archive-' + s.id + '-' + s.watermark;
        const mappedState =
          event.outcome === 'completed'
            ? 'succeeded'
            : event.outcome === 'cancelled_before_effect'
              ? 'cancelled'
              : event.outcome === 'uncertain_effect'
                ? 'uncertain'
                : 'failed';
        this.send(
          'act-' + this.sequence,
          'action.transition',
          null,
          [],
          [{ source: 'observation', ref: 'obj-' + s.id + '-' + s.rev }],
          {
            action_ref,
            operation: 'report.archive',
            state: mappedState,
            contract_rev: 'r1',
          },
        );
        break;
      }
    }
  }
}

function deliver(port: WeftPort, record: WeftRecordShape): void {
  try {
    const result: unknown = port.emit(record);
    if (result !== null && (typeof result === 'object' || typeof result === 'function')) {
      const then = (result as { then?: unknown }).then;
      if (typeof then === 'function') {
        (then as (resolved: undefined, rejected: () => void) => unknown).call(result, undefined, ignore);
      }
    }
  } catch {}
}

function ignore(): void {}
