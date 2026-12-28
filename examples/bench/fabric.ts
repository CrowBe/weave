import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bindProcessEffects,
  bindSelectors,
  createGrantAuthority,
  grantCovers,
  validateCatalogue,
  type CapabilityContract,
} from '@weave/agentsop';
import {
  AgentFabricHost,
  FIXTURE_CONTRACTS,
  FabricStore,
  REPORT_ASSEMBLE,
  REPORT_PUBLISH,
  REPO_BUILD,
  REPO_LINT,
  REPO_TEST,
  SHELL_RUN,
  SOURCE_INSPECT,
} from '@weave/agentfabric';
import { sha256Hex, type BenchmarkCase } from './harness.ts';

const BENCH_BODY = Array.from(
  { length: 400 },
  (_, i) => `section=${i} status=verified digest_payload=weave_fabric_benchmark_row_${i}`,
).join('\n');

function createAgentSopBench(): BenchmarkCase {
  const iterations = 1000;
  const catalogue: readonly CapabilityContract[] = [...FIXTURE_CONTRACTS, SHELL_RUN, REPO_BUILD, REPO_LINT, REPO_TEST];
  return {
    id: 'fabric.agentsop.contracts_and_grants',
    suite: 'fabric',
    description:
      '1,000 cycles of catalogue validation, selector & process-effect binding, grant issuance, and grantCovers checks',
    workUnits: iterations,
    unitLabel: 'checks',
    defaultWarmup: 3,
    defaultIterations: 15,
    run() {
      const authority = createGrantAuthority();
      let passed = 0;
      for (let i = 0; i < iterations; i += 1) {
        const cat = validateCatalogue(catalogue);
        if (!cat.ok) throw new Error(cat.reason);
        const bound = bindSelectors(REPORT_PUBLISH.effects, {
          sources: ['ref_src_a', 'ref_src_b', 'ref_src_c'],
          destination: 'ref_dest_1',
        });
        if (!bound.ok) throw new Error(bound.reason);
        const proc = bindProcessEffects(SHELL_RUN.process_effects ?? [], {
          cwd_ref: 'ref_ws_1',
          argv: ['node', '-v'],
        });
        if (!proc.ok) throw new Error(proc.reason);
        const grant = authority.issue({
          action_id: `act-${i}`,
          operation: REPORT_PUBLISH.id,
          contract_rev: REPORT_PUBLISH.revision,
          permissions: bound.bound,
          effects: bound.bound,
          issued_at: i + 1,
        });
        const match = grantCovers(grant, REPORT_PUBLISH.id, REPORT_PUBLISH.revision, bound.bound, bound.bound, []);
        if (!match.ok) throw new Error(match.reason);
        if (authority.markInvoked(grant)) passed += 1;
      }
      return sha256Hex(`agentsop:${passed}:${catalogue.length}`);
    },
  };
}

function createHostInvokeBench(): BenchmarkCase {
  const invocations = 400;
  return {
    id: 'fabric.host.invoke_pipeline',
    suite: 'fabric',
    description:
      '400 AgentFabricHost source.inspect + report.assemble capability invocations with fresh grants and SHA-256 digesting',
    workUnits: invocations,
    unitLabel: 'invocations',
    defaultWarmup: 2,
    defaultIterations: 12,
    async run() {
      const authority = createGrantAuthority();
      const host = new AgentFabricHost({ authority });
      const sources = Array.from({ length: 8 }, (_, idx) =>
        host.registerSource(`mem:doc-${idx}.md`, `${BENCH_BODY}\nvariant=${idx}`),
      );
      let lineTotal = 0;
      let lastDigest = '';
      for (let i = 0; i < invocations; i += 1) {
        const source = sources[i % sources.length]!;
        const grant = authority.issue({
          action_id: `inspect-${i}`,
          operation: SOURCE_INSPECT.id,
          contract_rev: SOURCE_INSPECT.revision,
          permissions: [{ resource: source, mode: 'read' }],
          effects: [{ resource: source, mode: 'read' }],
          issued_at: i + 1,
        });
        const handle = host.invoke(grant, SOURCE_INSPECT.id, { source });
        if (handle.kind !== 'handle') throw new Error(`Rejected: ${handle.code}`);
        if (host.openActionIds().includes(handle.action_id)) host.release(handle.action_id);
        const outcome = await handle.result;
        if (outcome.outcome !== 'succeeded') throw new Error(`Unexpected outcome: ${outcome.outcome}`);
        const out = outcome.output as { line_count: number; digest: string };
        lineTotal += out.line_count;
        lastDigest = out.digest;
        if (i % 4 === 3) {
          const assembleGrant = authority.issue({
            action_id: `assemble-${i}`,
            operation: REPORT_ASSEMBLE.id,
            contract_rev: REPORT_ASSEMBLE.revision,
            permissions: [],
            effects: [],
            issued_at: i + 1,
          });
          const assembled = host.invoke(assembleGrant, REPORT_ASSEMBLE.id, {
            inspections: [{ source, revision: 1, line_count: out.line_count, digest: out.digest }],
          });
          if (assembled.kind !== 'handle') throw new Error(`Assemble rejected: ${assembled.code}`);
          if (host.openActionIds().includes(assembled.action_id)) host.release(assembled.action_id);
          const assembledOut = await assembled.result;
          if (assembledOut.outcome !== 'succeeded') throw new Error('Assemble failed');
        }
      }
      return sha256Hex(`${lineTotal}:${lastDigest}:${invocations}`);
    },
  };
}

function createDurableStoreBench(): BenchmarkCase {
  const writes = 80;
  let dir = '';
  let runIndex = 0;
  return {
    id: 'fabric.store.durable_journal',
    suite: 'fabric',
    description:
      '80 journaled FabricStore invocations (start -> settle -> reload from disk) with lock protocol and recovery',
    workUnits: writes,
    unitLabel: 'txns',
    defaultWarmup: 1,
    defaultIterations: 6,
    setup() {
      dir = mkdtempSync(join(tmpdir(), 'weave-bench-fabric-store-'));
      runIndex = 0;
    },
    teardown() {
      rmSync(dir, { recursive: true, force: true });
    },
    async run() {
      const storePath = join(dir, `fabric-${++runIndex}.json`);
      const store = FabricStore.open(storePath);
      const authority = createGrantAuthority();
      let committed = 0;
      try {
        const host = new AgentFabricHost({ authority, store });
        const source = host.registerSource('mem:durable.md', BENCH_BODY);
        for (let i = 0; i < writes; i += 1) {
          const grant = authority.issue({
            action_id: `dur-${i}`,
            operation: SOURCE_INSPECT.id,
            contract_rev: SOURCE_INSPECT.revision,
            permissions: [{ resource: source, mode: 'read' }],
            effects: [{ resource: source, mode: 'read' }],
            issued_at: i + 1,
          });
          const handle = host.invoke(grant, SOURCE_INSPECT.id, { source }, { invocation_id: `inv-dur-${i}` });
          if (handle.kind !== 'handle') throw new Error(`Rejected: ${handle.code}`);
          if (host.openActionIds().includes(handle.action_id)) host.release(handle.action_id);
          const outcome = await handle.result;
          if (outcome.outcome === 'succeeded') committed += 1;
        }
      } finally {
        store.close();
      }
      const reopened = FabricStore.open(storePath);
      try {
        const recovered = reopened.invocationRecords().length;
        return sha256Hex(`${committed}:${recovered}`);
      } finally {
        reopened.close();
      }
    },
  };
}

export function fabricBenchmarks(): readonly BenchmarkCase[] {
  return [createAgentSopBench(), createHostInvokeBench(), createDurableStoreBench()];
}
