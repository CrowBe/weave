import type { Question } from '@weave/gateway';
import { reportNumbers } from './context.js';
import { active, namedSources, manifests, type Input, type Packet, type State } from './state.js';

export function recordBasis(
  packet: Packet,
  chat?:
    | { text: string; role: Question['role'] }
    | (({ restores: number } | { rebinds: number }) & { span: [number, number] }),
): Packet {
  const { source } = packet;
  const basis: NonNullable<Packet['basis']> = {
    origin: chat ? 'chat' : 'card',
    interpretation: packet.previous === null ? 'inspect' : 'redirect',
    authority: 'read',
    operation: 'source.inspect',
    reads: source === 'Repository' ? [...manifests] : [source],
    criteria: source === 'Repository' ? 'verified_manifest_dependencies' : 'lines_and_digest',
  };
  if (chat && 'span' in chat) {
    if ('restores' in chat) basis.restores = chat.restores;
    else basis.rebinds = chat.rebinds;
    basis.span = chat.span;
    basis.role = 'interaction';
  } else if (chat) {
    // Source is one of the closed labels above. Offsets use the original Outbox string's UTF-16 units.
    const match = new RegExp('\\b' + source + '\\b', 'i').exec(chat.text);
    if (!match) throw Error('Missing source span');
    basis.span = [match.index, match.index + source.length];
    basis.role = chat.role;
  }
  return { ...packet, basis };
}

export function sourceControl(text: string) {
  const move =
    /^\s*(?:please\s+)?apply (message ([1-9]\d{0,14})) to (?:report )?#([1-9]\d{0,14}) instead[.!]?\s*$/i.exec(text);
  if (move) {
    const start = text.indexOf(move[1]!);
    return {
      kind: 'rebind' as const,
      seq: Number(move[2]),
      id: Number(move[3]),
      span: [start, start + move[1]!.length] as [number, number],
    };
  }
  const match =
    /^\s*(?:please\s+)?use\s+(?:the\s+)?((previous|original) source)\s+for\s+(?:report\s+)?#([1-9]\d{0,14})(?:\s+instead)?[.!]?\s*$/i.exec(
      text,
    );
  if (!match) return;
  const start = text.indexOf(match[1]!);
  return {
    kind: 'restore' as const,
    id: Number(match[3]),
    original: match[2]!.toLowerCase() === 'original',
    span: [start, start + match[1]!.length] as [number, number],
  };
}

// Reassign one specific chat correction only while it is still the current
// assignment. The previous report gets its original source back in the same event.
function rebind(state: State, watermark: number, seq: number, id: number, span: [number, number]): Packet[] | null {
  const matching = state.packets.filter((p) => p.watermark === seq);
  const edit = matching[0];
  if (
    matching.length !== 1 ||
    !edit ||
    edit.previous === null ||
    edit.id === id ||
    edit.basis?.origin !== 'chat' ||
    edit.basis.role === 'interaction' ||
    state.latestPacket(edit.id) !== edit
  )
    return null;
  const from = state.objectives[edit.id - 1]!;
  const to = state.objectives[id - 1];
  if (
    !to ||
    !active(from) ||
    !active(to) ||
    from.watermark >= watermark ||
    to.watermark >= watermark ||
    to.source === edit.source
  )
    return null;
  const prior = state.packets.find((p) => p.id === from.id && p.watermark === edit.previous);
  if (!prior || prior.source === edit.source) return null;
  return [
    recordBasis(
      { id: from.id, source: prior.source, watermark, rev: from.rev + 1, previous: seq },
      { span, restores: prior.watermark },
    ),
    recordBasis(
      { id, source: edit.source, watermark, rev: to.rev + 1, previous: state.latestPacket(id).watermark },
      { span, rebinds: seq },
    ),
  ];
}

export function packetsFor(state: State, input: Input): Packet[] | null {
  if (input.command.kind !== 'chat') return [];
  const text = input.command.text;
  if (input.route === 'restore' || input.route === 'rebind') {
    // Resolve only after earlier steering has bound. A recheck of the same source
    // cannot become the target of an undo.
    const target = sourceControl(text);
    if (!target || target.kind !== input.route) return null;
    if (target.kind === 'rebind') return rebind(state, input.seq, target.seq, target.id, target.span);
    const { id, original, span } = target;
    const o = state.objectives[id - 1];
    if (!o || !active(o) || o.watermark >= input.seq) return null;
    const history = state.packets.filter((p) => p.id === id);
    const prior = original ? history[0] : history.filter((p) => p.source !== o.source).at(-1);
    if (!prior || prior.source === o.source) return null;
    const packet = recordBasis(
      {
        id,
        source: prior.source,
        watermark: input.seq,
        rev: o.rev + 1,
        previous: history.at(-1)!.watermark,
      },
      { span, restores: prior.watermark },
    );
    return [packet];
  }
  const unique = namedSources(text);
  const targets = reportNumbers(text);
  if (input.route === 'redirect' && unique.length === 1 && targets.length) {
    // Never silently drop an unparseable target or treat alternatives as a list.
    if (/#(?![1-9]\d{0,14}\b)/.test(text)) return null;
    if (targets.length > 1 || /#\d+\s*(?:,|\b(?:and|or)\b)/i.test(text)) {
      const group =
        /^(?:please\s+)?use\s+\w+\s+for\s+(?:reports?\s+)?#[1-9]\d*(?:(?:\s*,\s*(?:and\s+)?|\s+and\s+)#[1-9]\d*){1,3}(?:\s+instead)?[.!]?$/i;
      if (!group.test(text.trim()) || new Set(targets).size !== targets.length) return null;
    }
    const packets: Packet[] = [];
    for (const id of targets) {
      const o = state.objectives[id - 1];
      if (!o || !active(o) || o.watermark >= input.seq) return null;
      packets.push({
        id,
        source: unique[0]!,
        watermark: input.seq,
        rev: o.rev + 1,
        previous: state.latestPacket(id).watermark,
      });
    }
    return packets;
  }
  // Ambiguous redirects must not release a previous result for approval.
  if (
    input.route === 'redirect' ||
    /\b(instead|actually|replace|switch)\b/i.test(text) ||
    (targets.length && /\b(use|change)\b/i.test(text))
  )
    return null;
  if (input.route !== 'inspect' || targets.length) return [];
  return unique.map((source, i) => ({
    id: state.objectives.length + i + 1,
    source,
    watermark: input.seq,
    rev: 1,
    previous: null,
  }));
}
