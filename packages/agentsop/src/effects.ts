export const EFFECT_VOCABULARY_REVISION = 1;

export const EFFECTS = ['discover', 'read', 'create', 'write', 'append', 'delete'] as const;
export type Effect = (typeof EFFECTS)[number];

export function isEffect(value: unknown): value is Effect {
  return typeof value === 'string' && (EFFECTS as readonly string[]).includes(value);
}

export function effectsConflict(a: Effect, b: Effect): boolean {
  return !(a === 'read' && b === 'read');
}
