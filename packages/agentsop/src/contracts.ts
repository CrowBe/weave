import { isWellFormedRef, type EffectSelector, type ResourceEffect } from './refs.js';
import type { FailureCode } from './failures.js';
import type { ProcessEffectSelector } from './process-effects.js';

export const INFERENCE_ROLES = ['framing', 'working', 'extension'] as const;
export type InferenceRole = (typeof INFERENCE_ROLES)[number];

export interface InferenceLimits {
  readonly kind: string;
  readonly role: InferenceRole;
  readonly max_cost: number;
  readonly destinations: readonly string[];
  readonly max_attempts: number;
}

export interface CapabilityContract {
  readonly id: string;
  readonly revision: string;
  readonly purpose: string;
  readonly input: Readonly<Record<string, string>>;
  readonly output: Readonly<Record<string, string>>;
  readonly effects: readonly EffectSelector[];
  readonly permissions: readonly EffectSelector[];
  readonly failures: readonly string[];
  readonly process_effects?: readonly ProcessEffectSelector[];
  readonly depends_on: readonly string[];
  readonly inference?: InferenceLimits;
}

export type BindResult =
  | { readonly ok: true; readonly bound: ResourceEffect[] }
  | { readonly ok: false; readonly code: FailureCode; readonly reason: string };

export function bindSelectors(selectors: readonly EffectSelector[], inputs: unknown): BindResult {
  if (typeof inputs !== 'object' || inputs === null) {
    return { ok: false, code: 'INVALID_INPUT', reason: 'inputs must be a record' };
  }
  const record = inputs as Record<string, unknown>;
  const bound: ResourceEffect[] = [];
  for (const selector of selectors) {
    const value = record[selector.input];
    if (typeof value === 'string') {
      if (!isWellFormedRef(value)) {
        return {
          ok: false,
          code: 'INVALID_REF',
          reason: `input '${selector.input}' is not a well-formed resource reference`,
        };
      }
      bound.push({ resource: value, mode: selector.mode });
      continue;
    }
    if (Array.isArray(value)) {
      if (value.length === 0) {
        return {
          ok: false,
          code: 'INVALID_INPUT',
          reason: `input '${selector.input}' must carry at least one resource reference`,
        };
      }
      for (const item of value) {
        if (typeof item !== 'string') {
          return {
            ok: false,
            code: 'INVALID_INPUT',
            reason: `input '${selector.input}' must carry resource references`,
          };
        }
        if (!isWellFormedRef(item)) {
          return {
            ok: false,
            code: 'INVALID_REF',
            reason: `input '${selector.input}' contains a malformed resource reference`,
          };
        }
        bound.push({ resource: item, mode: selector.mode });
      }
      continue;
    }
    return {
      ok: false,
      code: 'INVALID_INPUT',
      reason: `input '${selector.input}' must carry a resource reference`,
    };
  }
  return { ok: true, bound };
}
