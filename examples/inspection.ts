import { randomUUID } from 'node:crypto';
import { localArchive } from './archive.ts';
import { openSync, readSync, closeSync, constants, realpathSync, fstatSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGrantAuthority } from '@weave/agentsop';
import { AgentFabricHost } from '@weave/agentfabric';
import { subq, type Gateway } from '@weave/gateway';
import { Loom, documents, manifests } from '@weave/weave';
import { bind } from '@weave/loom-binding';

export const fixture: Gateway = async ({ options, state }) => {
  const text = (state as { text: string }).text;
  let choice = 'clarify';
  if ('most' in options) choice = /fewest|shortest|least|fewer lines/i.test(text) ? 'fewest' : 'most';
  else if ('redirect' in options) {
    if (/most|fewest|longest|shortest|least|(?:more|fewer) lines/i.test(text)) choice = 'compare';
    else if (/instead|actually|replace|switch|use/i.test(text)) choice = 'redirect';
    else if (/\b(inspect|check|report|count)\b/i.test(text)) choice = 'inspect';
  } else choice = 'inspect';
  return { choice, model: 'fixture', inputTokens: 0, outputTokens: 0 };
};

export function liveGateway(key: string) {
  return subq(key, fetch, () => AbortSignal.timeout(30000));
}

// Resolve only the six registered paths. A missing or changed file affects its own branch.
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
  }: { traceId?: string; root?: string; maxCalls?: number } = {},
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
    disclosedModels: ['fixture', 'subq-snap-1.3', 'subq-savant-1.4'],
    reads,
    ...(path === ':memory:' ? {} : { archive: localArchive(host, path + '.reports') }),
    manifestText: (ref) => manifestBodies.get(ref),
    gateway,
    now,
    deadline: () => AbortSignal.timeout(30000),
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
