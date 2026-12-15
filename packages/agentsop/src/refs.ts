import type { Effect } from './effects.js';

export type ResourceRef = string;

export function isWellFormedRef(value: unknown): value is ResourceRef {
  if (typeof value !== 'string' || value.length === 0) {
    return false;
  }
  if (value.includes('/') || value.includes('\\') || value.includes('://')) {
    return false;
  }
  return true;
}

export interface ResourceEffect {
  readonly resource: ResourceRef;
  readonly mode: Effect;
}

export interface EffectSelector {
  readonly input: string;
  readonly mode: Effect;
}

export function resourceEffectKey(effect: ResourceEffect): string {
  return `${effect.mode}\0${effect.resource}`;
}

export function effectSetsEqual(a: readonly ResourceEffect[], b: readonly ResourceEffect[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  const left = new Set(a.map(resourceEffectKey));
  if (left.size !== a.length) {
    return false;
  }
  for (const effect of b) {
    if (!left.delete(resourceEffectKey(effect))) {
      return false;
    }
  }
  return left.size === 0;
}

export function selectorsEqual(a: readonly EffectSelector[], b: readonly EffectSelector[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  const key = (s: EffectSelector) => `${s.mode}\0${s.input}`;
  const left = new Set(a.map(key));
  if (left.size !== a.length) {
    return false;
  }
  for (const selector of b) {
    if (!left.delete(key(selector))) {
      return false;
    }
  }
  return left.size === 0;
}
