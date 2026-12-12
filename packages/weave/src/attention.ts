import type { State, Message } from './state.js';

export type Mode = 'normal' | 'quiet';
export interface AttentionFacts {
  mode: Mode;
  topic: 'result' | 'clarification' | 'blocker';
  elapsed_ms: number | null;
  focused: boolean;
  prompted: boolean;
  repeated_read_failure?: boolean;
}

export function attentionLevel(facts: AttentionFacts): 'surface' | 'interrupt' | 'converse' {
  if (facts.mode === 'quiet') return 'surface';
  if (facts.topic === 'blocker') return facts.repeated_read_failure ? 'surface' : 'interrupt';
  if (!facts.focused || facts.elapsed_ms === null || facts.elapsed_ms < 0 || facts.elapsed_ms >= 30000)
    return 'surface';
  if (facts.topic === 'clarification' && facts.prompted) return 'surface';
  return 'converse';
}

// A retry can finish before its predecessor is delivered. Only a disclosed
// failure counts, and every still-failing branch must have the same cause.
function repeatedFailure(state: State, message: Message) {
  const scope = message.scope[0];
  if (message.topic !== 'blocker' || !scope) return false;
  const report = state.current(scope);
  if (report?.phase !== 'failed') return false;
  const failed = report.branches.filter((b) => b.status === 'failed');
  if (!failed.length || failed.some((b) => (b.problem?.count ?? 0) < 2)) return false;
  const prior = state.messages
    .filter((m) => m.topic === 'blocker' && m.seq < message.seq && m.scope[0]?.id === scope.id)
    .at(-1);
  return prior?.state === 'delivered';
}

export function assessAttention(state: State, message: Message, now: number) {
  if (!message.topic) return;
  const input = state.outbox[message.seq - 1]!;
  const facts: AttentionFacts = {
    mode: state.attention.mode,
    topic: message.topic,
    repeated_read_failure: repeatedFailure(state, message),
    elapsed_ms: input.at === undefined ? null : now - input.at,
    focused: !state.outbox
      .slice(message.seq)
      .some((i) => i.accepted && i.command.kind === 'chat' && i.route !== 'status'),
    prompted: state.messages.some(
      (m) => m.seq === message.seq && m.topic === 'clarification' && m.attention?.level === 'converse',
    ),
  };
  return { policy: 'attention-v2', facts, level: attentionLevel(facts) };
}
export type Attention = NonNullable<ReturnType<typeof assessAttention>>;
