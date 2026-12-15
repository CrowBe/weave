import {
  branchMove,
  cardActions,
  nextMove,
  objectiveStatus,
  sources,
  type Command,
  type DecisionLedger,
  type Loom,
} from '@weave/weave';
import type { Workspace } from '@weave/tapestry';

export function bind(loom: Loom) {
  let cachedVersion = -1;
  let cachedWorkspace: Workspace | undefined;
  return {
    decisions: (): DecisionLedger => loom.decisions(),
    write: (command: Command) => loom.submit(command),
    read(): Workspace {
      const version = loom.stateVersion();
      if (cachedWorkspace && cachedVersion === version) return structuredClone(cachedWorkspace);
      const {
        budget,
        attention,
        messages,
        packets,
        deliveredEvidence,
        outbox,
        classifiedThrough,
        objectives,
        archiveEnabled,
      } = loom.snapshot();
      let pending = 0;
      const stalled: number[] = [];
      for (const i of outbox) {
        if (!i.bound) pending++;
        if (i.stalled) stalled.push(i.seq);
      }
      const evidenceByReportPacket = new Map<string, (typeof deliveredEvidence)[number]>();
      for (const e of deliveredEvidence) {
        const key = e.report + ':' + e.packet;
        if (!evidenceByReportPacket.has(key)) evidenceByReportPacket.set(key, e);
      }
      const packetsBySeq = new Map<number, number[]>();
      const packetsByObjective = new Map<number, (typeof packets)[number][]>();
      for (const p of packets) {
        let byObj = packetsByObjective.get(p.id);
        if (!byObj) {
          byObj = [];
          packetsByObjective.set(p.id, byObj);
        }
        byObj.push(p);
        let byWatermark = packetsBySeq.get(p.watermark);
        if (!byWatermark) {
          byWatermark = [];
          packetsBySeq.set(p.watermark, byWatermark);
        }
        byWatermark.push(p.id);
        const resolves = p.basis?.resolves;
        if (resolves !== undefined && resolves !== p.watermark) {
          let byResolves = packetsBySeq.get(resolves);
          if (!byResolves) {
            byResolves = [];
            packetsBySeq.set(resolves, byResolves);
          }
          byResolves.push(p.id);
        }
      }
      const visible = (m: (typeof messages)[number]) => m.state === 'delivered' && m.attention?.level !== 'surface';
      const corrections = new Map<number, number>();
      const noticeBySeqAndObj = new Map<string, (typeof messages)[number]>();
      for (const [index, m] of messages.entries()) {
        if (m.corrects !== undefined && visible(m) && visible(messages[m.corrects]!))
          corrections.set(m.corrects, index + 1);
        if (m.attention) {
          for (const s of m.scope) noticeBySeqAndObj.set(m.seq + ':' + s.id, m);
        }
      }
      const workspace: Workspace = {
        ...(budget ? { budget } : {}),
        attention,
        pending,
        stalled,
        chat: messages.flatMap((m, index) =>
          !visible(m)
            ? []
            : [
                {
                  id: index + 1,
                  from: m.from,
                  text: m.text,
                  seq: m.seq,
                  reports: m.from === 'user' ? [...(packetsBySeq.get(m.seq) ?? [])] : m.scope.map((s) => s.id),
                  ...(m.corrects !== undefined ? { corrects: messages[m.corrects]!.seq } : {}),
                  ...(m.corrects !== undefined && corrections.has(m.corrects) ? { correctsReply: m.corrects + 1 } : {}),
                  ...(corrections.has(index) ? { supersededBy: corrections.get(index)! } : {}),
                },
              ],
        ),
        cards: objectives.map((o): Workspace['cards'][number] => {
          const status = objectiveStatus(o);
          const { responsible_party, reason } = nextMove(o);
          const actions = cardActions(o, classifiedThrough < outbox.length, archiveEnabled, outbox[classifiedThrough]);
          const history = (packetsByObjective.get(o.id) ?? []).map((p) => {
            const proof = evidenceByReportPacket.get(p.id + ':' + p.watermark);
            return {
              source: p.source,
              seq: p.watermark,
              ...(p.basis ? { basis: p.basis } : {}),
              ...(proof ? { digest: proof.evidence.digest } : {}),
            };
          });
          let previous: string | undefined;
          for (let i = history.length - 1; i >= 0; i--) {
            if (history[i]!.source !== o.source) {
              previous = history[i]!.source;
              break;
            }
          }
          const notice = noticeBySeqAndObj.get(o.watermark + ':' + o.id);
          return {
            attention: notice?.attention?.level ?? (status === 'uncertain_effect' ? 'surface' : 'ambient'),
            id: o.id,
            rev: o.rev,
            watermark: o.watermark,
            source: o.source,
            branches: o.branches.map((b) => ({
              source: b.source,
              status: status === 'cancelled' && b.status === 'pending' ? 'cancelled' : b.status,
              ...branchMove(o, b),
              ...(b.evidence && (o.evidence || status === 'failed') && status !== 'queued' && status !== 'cancelled'
                ? { evidence: b.evidence }
                : {}),
            })),
            status,
            responsible_party,
            reason: o.failure ?? reason,
            ...(o.evidence && status !== 'queued' && status !== 'cancelled' ? { evidence: o.evidence } : {}),
            history,
            ...(o.changes && status !== 'cancelled' ? { changes: o.changes } : {}),
            ...actions,
            seen: !!o.seen,
            deferred: !!o.deferred,
            redirects: actions.canRedirect ? sources.filter((source) => source !== o.source) : [],
            ...(actions.canRedirect && previous && previous !== o.source ? { undoSource: previous } : {}),
          };
        }),
      };
      cachedVersion = version;
      cachedWorkspace = workspace;
      return structuredClone(workspace);
    },
  };
}
