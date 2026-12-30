import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGrantAuthority } from '@weave/agentsop';
import { AgentFabricHost } from '@weave/agentfabric';
import { subq, type Gateway } from '@weave/gateway';
import { bind } from '@weave/loom-binding';
import { Loom, documents, manifests, type WeftPort } from '@weave/loom';
import { localArchive } from './archive.ts';

interface ProjectedObjective {
  id: number;
  source: string;
  status: string;
  selected?: boolean;
  lines?: number;
  changes?: { since: number; details: string[] };
  branches?: { source: string; dependencies?: string[] }[];
}

function answerFromState(text: string, objectives: ProjectedObjective[]) {
  const pool = objectives.filter((o) => o.selected !== false);
  const finished = pool.filter((o) => o.lines !== undefined && o.status !== 'cancelled');
  if (/changed/i.test(text)) {
    const target = pool.find((o) => o.changes);
    if (!target?.changes) return 'No recorded changes yet. Recheck a ready report to compare snapshots.';
    return target.changes.details.length
      ? 'Report #' + target.id + ' · ' + target.changes.details.join('; ')
      : 'Report #' + target.id + ' · No changes detected.';
  }
  const dep = /(?:depend(?:s)? on|dependencies of)\s+(fabric|agentsop|weft|gauge)/i.exec(text);
  if (dep) {
    const name = ['Fabric', 'AgentSOP', 'Weft', 'Gauge'].find((n) => n.toLowerCase() === dep[1]!.toLowerCase())!;
    const repo = [...pool].reverse().find((o) => o.source === 'Repository' && o.branches?.every((b) => b.dependencies));
    if (!repo) return 'No finished Repository report is available yet.';
    const reverse = /depend(?:s)? on/i.test(text);
    const list = reverse
      ? repo.branches!.filter((b) => b.dependencies!.includes(name)).map((b) => b.source)
      : (repo.branches!.find((b) => b.source === name)?.dependencies ?? []);
    return (
      (reverse ? 'Packages that depend on ' : 'Dependencies of ') +
      name +
      ' in report #' +
      repo.id +
      ' · ' +
      (list.join(', ') || 'none') +
      '.'
    );
  }
  if (!finished.length) return 'No inspections finished yet.';
  const fewest = /fewest|shortest|least|fewer lines/i.test(text);
  const best = finished.reduce(
    (acc, o) => (fewest ? Math.min(acc, o.lines!) : Math.max(acc, o.lines!)),
    finished[0]!.lines!,
  );
  const winners = finished.filter((o) => o.lines === best).map((o) => '#' + o.id + ' ' + o.source);
  return winners.join(' and ') + ' had the ' + (fewest ? 'fewest' : 'most') + ' lines (' + best + ').';
}

export const fixture: Gateway = async ({ options, state }) => {
  const { text, objectives = [] } = state as { text: string; objectives?: ProjectedObjective[] };
  if (!options) {
    return { answer: answerFromState(text, objectives), model: 'fixture', inputTokens: 0, outputTokens: 0 };
  }
  let choice = 'clarify';
  if (/most|fewest|longest|shortest|least|(?:more|fewer) lines|depend|changed|how many lines/i.test(text))
    choice = 'read_inference';
  else if (/instead|actually|replace|switch|use/i.test(text)) choice = 'redirect';
  else if (/\b(inspect|check|report|count)\b/i.test(text)) choice = 'inspect';
  return { choice, model: 'fixture', inputTokens: 0, outputTokens: 0 };
};

export function unrefTimeout(ms: number): AbortSignal {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')),
    ms,
  );
  timer.unref();
  return controller.signal;
}

export function adaptiveDeadline(disclosedBytes = 0): AbortSignal {
  const ms = Math.min(300_000, Math.max(30_000, 15_000 + Math.ceil(disclosedBytes / 100_000) * 1_200));
  return unrefTimeout(ms);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export function liveGateway(key: string, sessionId?: string) {
  return subq(key, fetch, (q) => adaptiveDeadline(Buffer.byteLength(JSON.stringify(q.state))), {
    ...(sessionId ? { sessionId } : {}),
    sleep,
  });
}

function snapshot(root: string, file: string) {
  const path = resolve(root, file);
  if (realpathSync(path) !== path) throw Error('Unexpected source path');
  const limit = file.endsWith('.json') ? 65536 : 1048576;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > limit) throw Error('Invalid source');
    const buffer = Buffer.alloc(before.size + 1);
    const size = readSync(fd, buffer, 0, buffer.length, 0);
    const after = fstatSync(fd);
    if (size !== before.size || after.size !== before.size || before.ctimeMs !== after.ctimeMs)
      throw Error('Source changed during read');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, size));
  } finally {
    closeSync(fd);
  }
}

export function workspace(
  path: string,
  gateway: Gateway = fixture,
  now = () => Date.now(),
  {
    traceId = randomUUID(),
    root = fileURLToPath(new URL('../', import.meta.url)),
    maxCalls,
    weft,
    fastContextBytes,
    minFastConfidence,
    unifiedRouting,
    onImplement,
  }: {
    traceId?: string;
    root?: string;
    maxCalls?: number;
    weft?: WeftPort;
    fastContextBytes?: number;
    minFastConfidence?: number;
    unifiedRouting?: boolean;
    onImplement?: (text: string, seq: number) => string;
  } = {},
) {
  const authority = createGrantAuthority();
  const host = new AgentFabricHost({ authority });
  const packages = { Fabric: 'agentfabric', Weft: 'weft', Gauge: 'gauge' };
  const manifestBodies = new Map<string, string>();
  const reads = Object.fromEntries(
    [...documents, ...manifests].map((name) => {
      const file =
        name === 'Fabric' || name === 'Gauge' || name === 'Weft'
          ? 'packages/' + packages[name] + '/package.json'
          : name.toUpperCase() + '.md';
      let cached: { text: string; ref: string } | undefined;
      return [
        name,
        () => {
          const text = snapshot(root, file);
          if (cached?.text === text) return cached.ref;
          const ref = host.registerSource(file, text);
          if (file.endsWith('package.json')) manifestBodies.set(ref, text);
          cached = { text, ref };
          return ref;
        },
      ];
    }),
  );
  const loom = new Loom(path, {
    authority,
    traceId,
    ...(maxCalls === undefined ? {} : { maxCalls }),
    ...(weft ? { weft } : {}),
    ...(fastContextBytes === undefined ? {} : { fastContextBytes }),
    ...(minFastConfidence === undefined ? {} : { minFastConfidence }),
    ...(unifiedRouting ? { unifiedRouting: true } : {}),
    ...(onImplement ? { onImplement } : {}),
    disclosedModels: ['fixture', 'subq-snap-1.3', 'subq-savant-1.5'],
    reads,
    ...(path === ':memory:' ? {} : { archive: localArchive(host, path + '.reports') }),
    manifestText: (ref) => manifestBodies.get(ref),
    gateway,
    now,
    deadline: (_kind, bytes) => adaptiveDeadline(bytes),
    host: {
      invoke(...args) {
        const handle = host.invoke(...args);
        if (handle.kind === 'handle' && host.openActionIds().includes(handle.action_id)) host.release(handle.action_id);
        return handle;
      },
    },
  });
  return { loom, port: bind(loom), host };
}
