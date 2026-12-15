import { effectSetsEqual, type ResourceEffect } from './refs.js';
import type { FailureCode } from './failures.js';

export interface Grant {
  readonly action_id: string;
  readonly operation: string;
  readonly contract_rev: string;
  readonly permissions: readonly ResourceEffect[];
  readonly effects: readonly ResourceEffect[];
  readonly process_effects?: readonly string[];
  readonly issued_at: number;
}

export type GrantMatch =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: FailureCode; readonly reason: string };

export function grantCovers(
  grant: Grant | null | undefined,
  operation: string,
  contract_rev: string,
  requiredPermissions: readonly ResourceEffect[],
  declaredEffects?: readonly ResourceEffect[],
  declaredProcessEffects?: readonly string[],
): GrantMatch {
  if (!grant) {
    return { ok: false, code: 'DENIED', reason: 'no grant' };
  }
  if (grant.operation !== operation) {
    return { ok: false, code: 'DENIED', reason: 'grant names a different operation' };
  }
  if (grant.contract_rev !== contract_rev) {
    return { ok: false, code: 'DENIED', reason: 'grant names a different contract revision' };
  }
  for (const need of requiredPermissions) {
    const covered = grant.permissions.some((p) => p.resource === need.resource && p.mode === need.mode);
    if (!covered) {
      return {
        ok: false,
        code: 'DENIED',
        reason: `grant does not cover ${need.mode}(${need.resource})`,
      };
    }
  }
  if (declaredEffects !== undefined && !effectSetsEqual(grant.effects, declaredEffects)) {
    return { ok: false, code: 'DENIED', reason: 'grant effects do not equal the declared effect set' };
  }
  if (declaredProcessEffects !== undefined && !stringSetsEqual(grant.process_effects ?? [], declaredProcessEffects)) {
    return { ok: false, code: 'DENIED', reason: 'grant process effects do not match' };
  }
  return { ok: true };
}

function stringSetsEqual(granted: readonly string[], declared: readonly string[]): boolean {
  if (granted.length !== declared.length) {
    return false;
  }
  const left = new Set(granted);
  if (left.size !== granted.length) {
    return false;
  }
  for (const token of declared) {
    if (!left.delete(token)) {
      return false;
    }
  }
  return left.size === 0;
}

export interface GrantAuthority {
  issue(fields: Grant): Grant;
  isIssued(grant: Grant | null | undefined): boolean;
  isValid(grant: Grant | null | undefined): boolean;
  markInvoked(grant: Grant): boolean;
  revoke(grant: Grant): void;
}

export function createGrantAuthority(): GrantAuthority {
  const issued = new WeakSet<object>();
  const invoked = new WeakSet<object>();
  const revoked = new WeakSet<object>();
  return {
    issue(fields) {
      const grant: Grant = {
        action_id: fields.action_id,
        operation: fields.operation,
        contract_rev: fields.contract_rev,
        permissions: fields.permissions,
        effects: fields.effects,
        issued_at: fields.issued_at,
        ...(fields.process_effects === undefined ? {} : { process_effects: [...fields.process_effects] }),
      };
      issued.add(grant);
      return grant;
    },
    isIssued(grant) {
      return !!grant && issued.has(grant);
    },
    isValid(grant) {
      return !!grant && issued.has(grant) && !revoked.has(grant);
    },
    markInvoked(grant) {
      if (!issued.has(grant) || revoked.has(grant) || invoked.has(grant)) {
        return false;
      }
      invoked.add(grant);
      return true;
    },
    revoke(grant) {
      revoked.add(grant);
    },
  };
}
