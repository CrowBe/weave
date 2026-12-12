import { createHash } from 'node:crypto';
import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CapabilityContract } from '@weave/agentsop';
import type { AgentFabricHost, InvocationRecord } from '@weave/agentfabric';
import type { ArchivePort } from '@weave/weave';

const contract: CapabilityContract = {
  id: 'report.archive',
  revision: 'r1',
  purpose: 'Create one immutable local report copy',
  input: { destination: 'ResourceRef', key: 'string', body: 'string' },
  output: { receipt: 'string' },
  effects: [{ input: 'destination', mode: 'write' }],
  permissions: [{ input: 'destination', mode: 'write' }],
  failures: ['invalid_report', 'already_exists'],
  depends_on: [],
};

// The only write destination is chosen at startup. Neither chat nor the model supplies a path.
export function localArchive(host: AgentFabricHost, directory: string): ArchivePort {
  const destination = host.registerDestination('local:report-archive');
  function path(key: string) {
    if (!/^report-[1-9]\d*-[1-9]\d*-[a-f0-9]{64}$/.test(key)) throw new Error('Invalid report identity');
    if (!lstatSync(directory).isDirectory()) throw new Error('Invalid archive directory');
    return join(directory, key + '.json');
  }
  host.installAdmitted(
    contract,
    (inputs) => {
      const value = inputs as { destination: string; key: string; body: string };
      if (
        value.destination !== destination ||
        typeof value.body !== 'string' ||
        Buffer.byteLength(value.body) > 16384 ||
        typeof value.key !== 'string' ||
        !value.key.endsWith('-' + createHash('sha256').update(value.body).digest('hex'))
      )
        return { outcome: 'failed', failure: 'invalid_report' };
      try {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        writeFileSync(path(value.key), value.body, { flag: 'wx', mode: 0o600, flush: true });
        return { outcome: 'succeeded', output: { receipt: value.key } };
      } catch {
        return { outcome: 'uncertain', reason: 'Check the local report copy' };
      }
    },
    'local-archive-r1',
  );
  function matches(record: InvocationRecord, key: string, body: string) {
    const inputs = record.inputs as { destination: string; key: string; body: string };
    return (
      record.invocation_id === key &&
      record.action_id === key &&
      record.operation === contract.id &&
      record.implementation_id === 'local-archive-r1' &&
      inputs?.destination === destination &&
      inputs.key === key &&
      inputs.body === body
    );
  }
  function confirmedStop(key: string, body: string) {
    const record = host.store.getInvocation(key);
    return (
      !!record &&
      matches(record, key, body) &&
      record.status === 'stopped' &&
      record.outcome?.outcome === 'failed' &&
      ['cancelled', 'denied'].includes(record.outcome.failure)
    );
  }
  return {
    destination,
    confirmedStop,
    check(key, body, stoppedBeforeWrite = false) {
      const record = host.store.getInvocation(key);
      if (record && (!matches(record, key, body) || record.status === 'running')) return 'unknown';
      const stopped = record ? confirmedStop(key, body) : stoppedBeforeWrite;
      if (stoppedBeforeWrite && !stopped) return 'unknown';
      let fd: number;
      try {
        fd = openSync(path(key), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      } catch (error) {
        // Missing bytes alone never establish that execution stopped.
        return stopped && (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'not_committed' : 'unknown';
      }
      try {
        const stat = fstatSync(fd);
        if (stopped || record?.status === 'stopped' || !stat.isFile() || stat.size !== Buffer.byteLength(body))
          return 'unknown';
        const bytes = Buffer.alloc(stat.size + 1);
        if (
          readSync(fd, bytes, 0, bytes.length, 0) !== stat.size ||
          !bytes.subarray(0, stat.size).equals(Buffer.from(body))
        )
          return 'unknown';
        if (record?.status === 'uncertain') {
          // Release Fabric's reservation only after confirming the exact approved copy.
          host.reconcile(key, {
            resolution: 'committed',
            output: { receipt: key },
            evidence: 'Verified the byte-matched local report copy',
          });
        }
        return 'completed';
      } catch {
        return 'unknown';
      } finally {
        closeSync(fd);
      }
    },
  };
}
