import { nextMove, branchMove, cardActions, sources, type Loom, type Command, type DecisionLedger } from '@weave/weave';
import type { Workspace } from '@weave/tapestry';

export function bind(loom: Loom) {
  return {
    decisions: (): DecisionLedger => loom.decisions(),
    write: (command: Command) => loom.submit(command),
    read(): Workspace {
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
      const pending = outbox.filter((i) => !i.bound).length;
      // Outbox sequence identifies the request. Several replies may share it.
      // Use append-only message positions so late delivery cannot renumber a link.
      const visible = (m: (typeof messages)[number]) => m.state === 'delivered' && m.attention?.level !== 'surface';
      const moves = new Map<number, number>();
      for (const p of packets) if (p.basis?.rebinds) moves.set(p.basis.rebinds, p.id);
      const corrections = new Map<number, number>();
      for (const [index, m] of messages.entries()) {
        if (m.corrects !== undefined && visible(m) && visible(messages[m.corrects]!))
          corrections.set(m.corrects, index + 1);
      }
      return {
        ...(budget ? { budget } : {}),
        attention,
        pending,
        stalled: outbox.filter((i) => i.stalled).map((i) => i.seq),
        chat: messages.flatMap((m, index) =>
          !visible(m)
            ? []
            : [
                {
                  id: index + 1,
                  ...(m.from === 'user' && moves.has(m.seq) ? { movedTo: moves.get(m.seq)! } : {}),
                  from: m.from,
                  text: m.text,
                  seq: m.seq,
                  reports:
                    m.from === 'user'
                      ? packets.filter((p) => p.watermark === m.seq || p.basis?.resolves === m.seq).map((p) => p.id)
                      : m.scope.map((s) => s.id),
                  ...(m.corrects !== undefined ? { corrects: messages[m.corrects]!.seq } : {}),
                  ...(m.corrects !== undefined && corrections.has(m.corrects) ? { correctsReply: m.corrects + 1 } : {}),
                  ...(corrections.has(index) ? { supersededBy: corrections.get(index)! } : {}),
                },
              ],
        ),
        cards: objectives.map((o): Workspace['cards'][number] => {
          const { responsible_party, reason } = nextMove(o);
          const actions = cardActions(o, classifiedThrough < outbox.length, archiveEnabled, outbox[classifiedThrough]);
          const history = packets
            .filter((p) => p.id === o.id)
            .map((p) => {
              const proof = deliveredEvidence.find((e) => e.report === p.id && e.packet === p.watermark);
              return {
                source: p.source,
                seq: p.watermark,
                ...(p.basis ? { basis: p.basis } : {}),
                ...(proof ? { digest: proof.evidence.digest } : {}),
              };
            });
          const previous = history.filter((p) => p.source !== o.source).at(-1)?.source;
          const notice = messages
            .filter((m) => m.attention && m.seq === o.watermark && m.scope.some((s) => s.id === o.id))
            .at(-1);
          return {
            attention: notice?.attention?.level ?? (o.phase === 'uncertain_effect' ? 'surface' : 'ambient'),
            id: o.id,
            rev: o.rev,
            watermark: o.watermark,
            source: o.source,
            branches: o.branches.map((b) => ({
              source: b.source,
              status: o.phase === 'cancelled' && b.status === 'pending' ? 'cancelled' : b.status,
              ...branchMove(o, b),
              ...(b.evidence && (o.evidence || o.phase === 'failed') && o.phase !== 'queued' && o.phase !== 'cancelled'
                ? { evidence: b.evidence }
                : {}),
            })),
            status: o.phase,
            responsible_party,
            reason: o.failure ?? reason,
            ...(o.evidence && o.phase !== 'queued' && o.phase !== 'cancelled' ? { evidence: o.evidence } : {}),
            history,
            ...(o.changes && o.phase !== 'cancelled' ? { changes: o.changes } : {}),
            ...actions,
            seen: !!o.seen,
            deferred: !!o.deferred,
            redirects: actions.canRedirect ? sources.filter((source) => source !== o.source) : [],
            ...(actions.canRedirect && previous && previous !== o.source ? { undoSource: previous } : {}),
          };
        }),
      };
    },
  };
}
