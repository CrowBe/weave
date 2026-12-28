import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createGrantAuthority } from '@weave/agentsop';
import { AgentFabricHost } from '@weave/agentfabric';
import type { Decision, Gateway } from '@weave/gateway';
import { Loom, documents, manifests, type Ports } from '@weave/loom';
import { bind } from '@weave/loom-binding';
import { sha256Hex, type BenchmarkCase } from './harness.ts';

interface ProjectedObjective {
  id: number;
  source: string;
  status: string;
  selected?: boolean;
  lines?: number;
}

const SYNTHETIC_DOCUMENTS = {
  Vision: Array.from(
    { length: 120 },
    (_, i) => `Vision line ${i + 1}: deterministic delegation invariant ${i % 7}`,
  ).join('\n'),
  Architecture: Array.from(
    { length: 240 },
    (_, i) => `Architecture line ${i + 1}: single-writer committer branch ${i % 11}`,
  ).join('\n'),
  Glossary: Array.from({ length: 180 }, (_, i) => `Glossary line ${i + 1}: ubiquitous domain term ${i % 13}`).join(
    '\n',
  ),
} as const;

const SYNTHETIC_MANIFESTS = {
  Fabric: JSON.stringify(
    {
      name: '@weave/agentfabric',
      version: '0.0.0',
      dependencies: { '@weave/agentsop': '*' },
    },
    null,
    2,
  ),
  Weft: JSON.stringify(
    {
      name: '@weave/weft',
      version: '0.0.0',
      dependencies: {},
    },
    null,
    2,
  ),
  Gauge: JSON.stringify(
    {
      name: '@weave/gauge',
      version: '0.0.0',
      dependencies: { '@weave/weft': '*' },
    },
    null,
    2,
  ),
} as const;

const deterministicGateway: Gateway = async ({ options, state }) => {
  const { text, objectives = [] } = state as { text: string; objectives?: ProjectedObjective[] };
  if (!options) {
    const pool = objectives.filter((o) => o.selected !== false && o.lines !== undefined && o.status !== 'cancelled');
    const best = pool.reduce((acc, o) => Math.max(acc, o.lines ?? 0), 0);
    return {
      answer: `Max lines across ${pool.length} reports is ${best}.`,
      model: 'bench-fixture',
      inputTokens: 120,
      outputTokens: 16,
    };
  }
  let choice = 'clarify';
  if (/which|most|fewest|lines|depend|changed/i.test(text)) choice = 'read_inference';
  else if (/instead|use .* for #/i.test(text)) choice = 'redirect';
  else if (/inspect/i.test(text)) choice = 'inspect';
  return {
    choice,
    model: 'bench-fixture',
    inputTokens: 96,
    outputTokens: 8,
    confidence: 0.98,
  };
};

function makeRuntime(path: string, overrides: Partial<Ports> = {}) {
  const authority = createGrantAuthority();
  const host = new AgentFabricHost({ authority });
  const manifestBodies = new Map<string, string>();
  const reads: Record<string, string> = {};
  for (const name of documents) {
    reads[name] = host.registerSource(`${name.toUpperCase()}.md`, SYNTHETIC_DOCUMENTS[name]);
  }
  for (const name of manifests) {
    const body = SYNTHETIC_MANIFESTS[name];
    const ref = host.registerSource(`packages/${name.toLowerCase()}/package.json`, body);
    reads[name] = ref;
    manifestBodies.set(ref, body);
  }
  let tick = 1_000;
  const loom = new Loom(path, {
    authority,
    traceId: 'bench-loom',
    disclosedModels: ['bench-fixture'],
    reads,
    manifestText: (ref) => manifestBodies.get(ref),
    gateway: deterministicGateway,
    now: () => (tick += 10),
    elapsedNow: () => tick,
    deadline: () => new AbortController().signal,
    host: {
      invoke(...args) {
        const handle = host.invoke(...args);
        if (handle.kind === 'handle' && host.openActionIds().includes(handle.action_id)) {
          host.release(handle.action_id);
        }
        return handle;
      },
    },
    ...overrides,
  });
  return { loom, host, port: bind(loom) };
}

async function runWorkflowRounds(loom: Loom, rounds: number): Promise<string> {
  let keyId = 0;
  const nextKey = () => `k-${++keyId}`;
  for (let r = 0; r < rounds; r += 1) {
    loom.submit({ kind: 'chat', key: nextKey(), text: 'Inspect Vision and Architecture' });
    loom.submit({ kind: 'chat', key: nextKey(), text: 'Inspect repository' });
    await loom.run();
    const targetId = r * 3 + 2;
    loom.submit({ kind: 'chat', key: nextKey(), text: `Use Glossary for #${targetId} instead` });
    loom.submit({ kind: 'chat', key: nextKey(), text: 'Which report has the most lines?' });
    await loom.run();
    const snap = loom.snapshot();
    const first = snap.objectives[r * 3]!;
    loom.submit({
      kind: 'save',
      key: nextKey(),
      id: first.id,
      rev: first.rev,
      watermark: first.watermark,
    });
    await loom.run();
  }
  const finalSnap = loom.snapshot();
  return sha256Hex(
    JSON.stringify({
      version: loom.stateVersion(),
      objectives: finalSnap.objectives.length,
      messages: finalSnap.messages.length,
      packets: finalSnap.packets.length,
      classifiedThrough: finalSnap.classifiedThrough,
      lastDigest: finalSnap.objectives.at(-1)?.evidence?.digest,
    }),
  );
}

function createPipelineMemoryBench(): BenchmarkCase {
  const rounds = 10;
  return {
    id: 'loom.pipeline.memory',
    suite: 'loom',
    description:
      '10 rounds (50 commands, 30 objectives, 50 Fabric branches, redirects, read_inference, saves) on :memory: SQLite',
    workUnits: rounds * 5,
    unitLabel: 'cmds',
    defaultWarmup: 2,
    defaultIterations: 10,
    async run() {
      const { loom } = makeRuntime(':memory:');
      try {
        return await runWorkflowRounds(loom, rounds);
      } finally {
        loom.close();
      }
    },
  };
}

function createPipelineFileBench(): BenchmarkCase {
  const rounds = 10;
  let dir = '';
  let runIndex = 0;
  return {
    id: 'loom.pipeline.sqlite_file',
    suite: 'loom',
    description:
      '10 rounds (50 commands, 30 objectives, 50 Fabric branches) on file-backed SQLite (PRAGMA synchronous=FULL)',
    workUnits: rounds * 5,
    unitLabel: 'cmds',
    defaultWarmup: 2,
    defaultIterations: 8,
    setup() {
      dir = mkdtempSync(join(tmpdir(), 'weave-bench-loom-file-'));
      runIndex = 0;
    },
    teardown() {
      rmSync(dir, { recursive: true, force: true });
    },
    async run() {
      const dbPath = join(dir, `run-${++runIndex}.sqlite`);
      const { loom } = makeRuntime(dbPath);
      try {
        return await runWorkflowRounds(loom, rounds);
      } finally {
        loom.close();
      }
    },
  };
}

function createReplayBench(): BenchmarkCase {
  let dir = '';
  let dbPath = '';
  let eventCount = 1;
  return {
    id: 'loom.replay.events',
    suite: 'loom',
    description:
      'Cold event-sourced Replay of 40 rounds (1,161 SQLite events) into Loom State without inference or Fabric calls',
    workUnits: 1161,
    unitLabel: 'events',
    defaultWarmup: 2,
    defaultIterations: 12,
    async setup() {
      dir = mkdtempSync(join(tmpdir(), 'weave-bench-loom-replay-'));
      dbPath = join(dir, 'replay.sqlite');
      const { loom } = makeRuntime(dbPath);
      await runWorkflowRounds(loom, 40);
      eventCount = loom.stateVersion();
      loom.close();
    },
    teardown() {
      rmSync(dir, { recursive: true, force: true });
    },
    run() {
      const { loom } = makeRuntime(dbPath);
      try {
        const snap = loom.snapshot();
        return sha256Hex(
          JSON.stringify({
            events: eventCount,
            version: loom.stateVersion(),
            objectives: snap.objectives.length,
            packets: snap.packets.length,
            delivered: snap.deliveredEvidence.length,
          }),
        );
      } finally {
        loom.close();
      }
    },
  };
}

function createBindingProjectionBench(cacheHit: boolean): BenchmarkCase {
  let loom: Loom | undefined;
  let port: ReturnType<typeof bind> | undefined;
  const iterationsPerRun = cacheHit ? 150 : 25;
  return {
    id: cacheHit ? 'loom.binding.projection_hit' : 'loom.binding.projection_miss',
    suite: 'loom',
    description: cacheHit
      ? '150 cached loom-binding read() calls (structuredClone cost) over 90 objectives'
      : '25 uncached loom-binding read() projections (nextMove, cardActions, packet/correction indexing) over 90 objectives',
    workUnits: iterationsPerRun,
    unitLabel: 'reads',
    defaultWarmup: 2,
    defaultIterations: 10,
    async setup() {
      const created = makeRuntime(':memory:');
      loom = created.loom;
      port = created.port;
      await runWorkflowRounds(loom, 30);
      if (cacheHit) port.read();
    },
    teardown() {
      loom?.close();
    },
    run() {
      let cards = 0;
      let chat = 0;
      for (let i = 0; i < iterationsPerRun; i += 1) {
        const reader = cacheHit ? port! : bind(loom!);
        const workspace = reader.read();
        cards += workspace.cards.length;
        chat += workspace.chat.length;
      }
      return sha256Hex(`${cards}:${chat}:${loom!.stateVersion()}`);
    },
  };
}

function createPrefixCompactionBench(): BenchmarkCase {
  let seq = 0;
  const seededObjectives = 120;
  const routedMessages = 15;
  return {
    id: 'loom.projection.prefix_compact',
    suite: 'loom',
    description: 'Seed 120 objectives and run 15 compacted fast_decision routes under 16 KiB fastContextBytes ceiling',
    workUnits: routedMessages,
    unitLabel: 'routes',
    defaultWarmup: 2,
    defaultIterations: 8,
    async run() {
      let totalOmitted = 0;
      let maxBytes = 0;
      const compactedLoom = new Loom(':memory:', {
        authority: createGrantAuthority(),
        disclosedModels: ['bench-fixture'],
        fastContextBytes: 16_384,
        reads: {
          Vision: 'ref-v',
          Architecture: 'ref-a',
          Glossary: 'ref-g',
          Fabric: 'ref-f',
          Weft: 'ref-w',
          Gauge: 'ref-u',
        },
        gateway: async (q) => {
          const state = q.state as { omitted?: number; objectives?: unknown[] };
          totalOmitted += state.omitted ?? 0;
          maxBytes = Math.max(maxBytes, Buffer.byteLength(JSON.stringify(q.state)));
          return deterministicGateway(q);
        },
        now: () => ++seq,
        deadline: () => new AbortController().signal,
        host: {
          invoke(_grant, _op, inputs) {
            const source = (inputs as { source: string }).source;
            return {
              kind: 'handle',
              action_id: `a-${source}`,
              invocation_id: `inv-${source}`,
              implementation_id: 'bench',
              requestCancel: () => {},
              result: Promise.resolve({
                outcome: 'succeeded',
                output: { source, line_count: 42, digest: '0123456789abcdef' },
              }),
            };
          },
        },
      });
      try {
        const batchCount = seededObjectives / 3;
        for (let i = 0; i < batchCount; i += 1) {
          compactedLoom.submit({ kind: 'chat', key: `seed-${i}`, text: 'Inspect Vision, Architecture and Glossary' });
        }
        await compactedLoom.run();
        totalOmitted = 0;
        maxBytes = 0;
        for (let i = 0; i < routedMessages; i += 1) {
          compactedLoom.submit({
            kind: 'chat',
            key: `compact-${i}`,
            text: i % 2 === 0 ? 'Which report has the most lines?' : 'Inspect Vision',
          });
          await compactedLoom.run();
        }
        return sha256Hex(`${totalOmitted}:${maxBytes}:${compactedLoom.snapshot().objectives.length}`);
      } finally {
        compactedLoom.close();
      }
    },
  };
}

function createRaceFenceBench(): BenchmarkCase {
  const waves = 12;
  return {
    id: 'loom.race.fence_and_redirect',
    suite: 'loom',
    description:
      '12 waves of out-of-order fenced classification, mid-flight redirects, withdrawals, explicit corrections, and stale-rev rejections',
    workUnits: waves * 4,
    unitLabel: 'events',
    defaultWarmup: 2,
    defaultIterations: 12,
    async run() {
      const pendingRoutes = new Map<string, (decision: Decision) => void>();
      let tick = 100;
      const authority = createGrantAuthority();
      const host = new AgentFabricHost({ authority });
      const reads = {
        Vision: host.registerSource('VISION.md', SYNTHETIC_DOCUMENTS.Vision),
        Architecture: host.registerSource('ARCHITECTURE.md', SYNTHETIC_DOCUMENTS.Architecture),
        Glossary: host.registerSource('GLOSSARY.md', SYNTHETIC_DOCUMENTS.Glossary),
      };
      const loom = new Loom(':memory:', {
        authority,
        reads,
        gateway: async (q) => {
          const text = (q.state as { text: string }).text;
          if (q.options && text.startsWith('HOLD ')) {
            return await new Promise<Decision>((resolve) => {
              pendingRoutes.set(text, resolve);
            });
          }
          return deterministicGateway(q);
        },
        now: () => (tick += 5),
        deadline: () => new AbortController().signal,
        host: {
          invoke(...args) {
            const handle = host.invoke(...args);
            if (handle.kind === 'handle' && host.openActionIds().includes(handle.action_id)) {
              host.release(handle.action_id);
            }
            return handle;
          },
        },
      });
      let rejectedStale = 0;
      try {
        for (let w = 0; w < waves; w += 1) {
          const holdText = `HOLD Inspect Vision wave ${w}`;
          loom.submit({ kind: 'chat', key: `w${w}-a`, text: holdText });
          const running = loom.run(false);
          loom.submit({ kind: 'chat', key: `w${w}-b`, text: 'Inspect Architecture' });
          while (!pendingRoutes.has(holdText)) {
            await new Promise((r) => setImmediate(r));
          }
          pendingRoutes.get(holdText)!({
            choice: 'inspect',
            model: 'bench-fixture',
            inputTokens: 50,
            outputTokens: 5,
            confidence: 0.99,
          });
          pendingRoutes.delete(holdText);
          await running;
          const targetId = w * 2 + 1;
          const before = loom.snapshot().objectives[targetId - 1]!;
          loom.submit({ kind: 'chat', key: `w${w}-redir`, text: `Use Glossary for #${targetId} instead` });
          await loom.run();
          const stale = loom.submit({
            kind: 'save',
            key: `w${w}-stale`,
            id: before.id,
            rev: before.rev,
            watermark: before.watermark,
          });
          if (!stale.accepted) rejectedStale += 1;
        }
        const snap = loom.snapshot();
        const withdrawn = snap.messages.filter((m) => m.state === 'withdrawn').length;
        const corrections = snap.messages.filter((m) => m.corrects !== undefined).length;
        return sha256Hex(
          `${rejectedStale}:${withdrawn}:${corrections}:${snap.classifiedThrough}:${snap.objectives.length}`,
        );
      } finally {
        loom.close();
      }
    },
  };
}

export function loomBenchmarks(): readonly BenchmarkCase[] {
  return [
    createPipelineMemoryBench(),
    createPipelineFileBench(),
    createReplayBench(),
    createBindingProjectionBench(false),
    createBindingProjectionBench(true),
    createPrefixCompactionBench(),
    createRaceFenceBench(),
  ];
}
