import type { CapabilityContract, InferenceRole } from './contracts.js';
import type { FailureCode } from './failures.js';
import type { Grant } from './grants.js';
import type { ResourceRef } from './refs.js';

export type ResolutionStatus = 'resolved' | 'unresolved' | 'unavailable' | 'blocked';

export type InvocationOutcome =
  | { readonly outcome: 'succeeded'; readonly output: unknown }
  | { readonly outcome: 'failed'; readonly failure: string }
  | { readonly outcome: 'uncertain'; readonly reason: string };

export interface InvokeOptions {
  readonly invocation_id?: string;
  readonly reject_existing?: boolean;
}

export interface InvocationHandle {
  readonly kind: 'handle';
  readonly action_id: string;
  readonly invocation_id: string;
  readonly implementation_id: string;
  readonly result: Promise<InvocationOutcome>;
  requestCancel(): void;
}

export interface InvocationRejected {
  readonly kind: 'rejected';
  readonly code: FailureCode;
  readonly reason: string;
}

export type DescribeResult =
  | { readonly kind: 'contract'; readonly contract: CapabilityContract }
  | { readonly kind: 'unknown_operation' };

export type OutcomeLookup =
  | { readonly status: 'committed'; readonly outcome: InvocationOutcome }
  | { readonly status: 'stopped'; readonly outcome: InvocationOutcome }
  | { readonly status: 'unresolved'; readonly reason: string };

export type LookupResult = OutcomeLookup | InvocationRejected;

export interface CapabilityHost {
  operations(): readonly string[];
  describe(operation: string): DescribeResult;
  invoke(
    grant: Grant | null,
    operation: string,
    inputs: unknown,
    options?: InvokeOptions,
  ): InvocationHandle | InvocationRejected;
  canonicalResource(ref: ResourceRef): ResourceRef;
  lookup(invocation_id: string, grant: Grant | null): LookupResult;
  requestCancel(invocation_id: string): { readonly acknowledged: true };
  implementationAdmitted?(operation: string, implementationId: string): boolean;
  conclusionsSince?(cursor: number): readonly unknown[];
}

export interface InferCall {
  readonly kind: string;
  readonly role: InferenceRole;
  readonly input: unknown;
  readonly terms: {
    readonly cost_ceiling: number;
    readonly destinations: readonly string[];
    readonly max_attempts: number;
    readonly deadline: number;
  };
}

export type InferResult =
  | {
      readonly status: 'uncertain';
      readonly invocation_id: string;
      readonly reason: string;
      readonly attempts: readonly unknown[];
      readonly spent: number;
    }
  | {
      readonly status: 'accepted';
      readonly output: unknown;
      readonly attempts: readonly unknown[];
      readonly spent: number;
    }
  | {
      readonly status: 'unaccepted';
      readonly reason: string;
      readonly attempts: readonly unknown[];
      readonly spent: number;
    }
  | {
      readonly status: 'blocked';
      readonly reason: string;
      readonly attempts: readonly unknown[];
      readonly spent: number;
    }
  | { readonly status: 'refused'; readonly code: FailureCode; readonly reason: string };

export interface ResolverContext {
  read(ref: ResourceRef): { readonly revision: number; readonly content: string };
  write(ref: ResourceRef, expected_revision: number, content: string): { readonly revision: number };
  invoke(capability: string, input: unknown): InvocationOutcome;
  infer?(call: InferCall): Promise<InferResult>;
}
