import { serializeRecord } from './serialize.js';
import type { InlinePolicy, Redactor, WeftRecord } from './types.js';
import { assertInlinePolicy } from './validate.js';

export interface WeftSinkOptions {
  readonly redact: Redactor;
  readonly inline?: InlinePolicy;
  readonly write: (line: string) => unknown;
}

export interface WeftSink {
  readonly emit: (record: unknown) => void;
  readonly rejected: number;
}

export function createWeftSink(options: WeftSinkOptions): WeftSink {
  const { redact, inline, write } = options;
  if (typeof redact !== 'function') throw new TypeError('A Weft redactor is required before serialization');
  if (typeof write !== 'function') throw new TypeError('A Weft sink needs a write function');
  if (inline !== undefined) assertInlinePolicy(inline);
  let rejected = 0;
  return {
    emit(record: unknown): void {
      let line: string;
      try {
        line = serializeRecord(record as WeftRecord, redact, inline);
      } catch {
        rejected += 1;
        return;
      }
      void Promise.resolve(write(line)).catch(() => {});
    },
    get rejected(): number {
      return rejected;
    },
  };
}
