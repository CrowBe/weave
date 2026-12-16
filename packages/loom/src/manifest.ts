import { createHash } from 'node:crypto';

const names = {
  Fabric: '@weave/agentfabric',
  AgentSOP: '@weave/agentsop',
  Weft: '@weave/weft',
  Gauge: '@weave/gauge',
} as const;
type PackageName = keyof typeof names;
const labels = Object.keys(names) as PackageName[];

export function dependencies(source: string, body: string, digest: string): PackageName[] {
  if (Buffer.byteLength(body) > 65536 || createHash('sha256').update(body).digest('hex').slice(0, 16) !== digest)
    throw new Error('Manifest snapshot mismatch');
  const data: unknown = JSON.parse(body);
  const expected = labels.find((label) => label === source);
  if (!expected || !data || typeof data !== 'object' || !('name' in data) || data.name !== names[expected])
    throw new Error('Wrong package');
  const deps = 'dependencies' in data ? data.dependencies : {};
  if (
    !deps ||
    typeof deps !== 'object' ||
    Array.isArray(deps) ||
    Object.values(deps).some((v) => typeof v !== 'string')
  )
    throw new Error('Invalid dependencies');
  return labels.filter((label) => Object.hasOwn(deps, names[label]));
}
