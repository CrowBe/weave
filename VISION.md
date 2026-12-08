# Vision

Weave exists to deliver reliable, concurrent delegation through one continuous conversation—optimising for many active objectives and as little human supervision as safe, trustworthy execution allows. It abstracts away complexity without obscuring failure.

Weave is the composable system. **Loom** is its reference runtime, **Tapestry** its reference presentation layer, and **Fabric** its reference capability subsystem (with AgentSOP as its contract layer). A component can be replaced through a bounded interface without requiring its neighbours to adopt its internals.

Most agent systems force a bad trade-off: one linear chat that blocks on every task, or tab sprawl where the human becomes the scheduler and context-switcher. Weave rejects both. A person should be able to talk naturally in one continuous stream while multiple objectives progress concurrently in the background, knowing that mid-flight corrections will land safely, blocked work will surface clearly, and nothing irreversible will happen without explicit authority.

## Three independent axes

Most agent frameworks conflate difficulty, interruption, and authority—treating a hard problem as a reason to either interrupt the human or hand a model broad autonomy. Weave decouples them and tunes each independently:

| Computational effort | User attention | Execution autonomy |
|---|---|---|
| Deterministic code | Silent / ambient | Prescribed action |
| Fast structured inference | Inspectable interpretation | Bounded choice |
| Generative inference | Conversational clarification | Flexible execution |
| Extended reasoning | Active interruption | Delegated planning |

Prefer deterministic code first, then fast structured decisions, then single-shot generation, and finally extended reasoning. Escalate based on uncertainty, consequences, and evidence. Model confidence never extends authority.

## The runtime is the agent

No model owns the loop. Models provide judgments, routing, synthesis, or language when asked; their outputs return as typed observations or proposals that deterministic runtime rules validate before any state changes.

Loom separates **durable control** from **intelligence** across three collaborating layers:

1. **Deterministic Runtime Committer (single writer).** Owns the durable state log, Outbox, Inbox, per-objective revisions and input watermarks, policy and grant enforcement, and typed responsibility derivation. No model or UI mutates state directly; every actor submits typed proposals validated atomically against expected revisions.
2. **Fast High-Context Decision Layer (parallel, structured).** Runs concurrently with conversation and deep orchestration over the active workspace context—routing incoming messages to zero, one, or many objectives, advancing affected watermarks immediately, triaging wakes and escalations, watching for contradictions, and gating attention levels.
3. **Central High-Context Orchestrator (deep reasoning, global read, scoped commit).** Holds the full cross-objective picture for synthesis, replanning, resolving ambiguity, and judging evolving success criteria against original intent and later revisions. It reads globally but commits per-objective against explicit revisions and watermarks, so deep reasoning on one objective never blocks unrelated work or conversation.

This keeps conversation immediately responsive while enabling parallel, context-aware routing and coherent central supervision—without dual-writer split-brain and without coupling the architecture to any single model vendor.

## Durable state, races, and honest correction

Concurrent delegation fails when late results overwrite newer user intent or stale UI clicks trigger outdated actions. Loom treats races and staleness as first-class invariants:

- **Immutable inputs and lineage.** Original user messages, dispatches, and evidence are immutable. Corrections, enrichments, and supersessions append with explicit lineage; conclusions remain revisable.
- **Watermark-gated publication.** Before publishing a conclusion or executing a consequential effect, the runtime atomically verifies that the assessed state matches current objective revisions and input watermarks. Unclassified input holds potentially affected conclusions without freezing unrelated work once relevance is known.
- **Withdrawal and explicit correction.** Queued stale output is withdrawn before delivery. If a material claim was already delivered before a correction arrived, the system corrects it explicitly rather than silently moving on.
- **Revision-checked interaction.** UI actions and card replies carry expected revisions through the same durable Outbox as chat. A stale tap shows current state without executing; simultaneous replies across devices deduplicate cleanly.

## Explicit responsibility

At every point, Loom derives *who can advance each branch* purely from typed facts—distinguishing runtime transitions, context retrieval, action execution, orchestration, indispensable user decisions, external dependencies, and terminal states (`completed`, `cancelled`, `suspended`).

- A blocked branch never freezes its siblings.
- A fresh user reply invalidates stale waiting states and recomputes ownership before waking anyone.
- Lost wakes, cycles, and repeated non-progressing retries are detected and escalated visibly instead of stalling silently.
- Needing a user decision and interrupting the user are separate judgements.

## Deterministic policy bounds probabilistic judgment

Probabilistic decisions operate strictly inside deterministic boundaries. Permissions, spending limits, data boundaries, destructive actions, and required approvals remain executable policy. A model may identify risk, recommend an option, or express uncertainty; it cannot mint a grant or waive a boundary.

Human authority is explicit. Evidence is not authorization, inferred intent is not consent, and deferring or dismissing a prompt never grants permission. When authority or intent is insufficient, asking clearly—with the recommendation, what is blocked, and what continues—is progress.

## Tapestry: one conversation and an attention deck

Tapestry presents shared runtime state through complementary views without forcing modes:

- **Chronological chat** remains the primary conversational surface, enriched quietly with editable objective associations as classification completes. Conversational correction (*"no, use the original repo"*) is always the primary way to steer.
- **The Attention Deck** groups active decisions, ready results, consequential failures, and inspectable automatic choices into revisioned cards—useful immediately after a long absence, on both mobile and desktop.
- **High-leverage actions, inspectable provenance.** Cards support clear, unambiguous acts (approve/deny, choose among options, cancel, undo/redirect an automatic choice). Full dispatch provenance, consumed messages, and evidence remain inspectable in plain language as a trust drill-down rather than an editor users are forced to operate.

Core runtime contracts stay modality-agnostic: text is the baseline, while streaming voice, multi-device notification reconciliation, and sandboxed interactive artefacts attach as outer modality adapters over the same durable Outbox/Inbox spine.

## Evolving the Action layer and crystallization

Action threads execute bounded assignments under explicit grants, budgets, and stopping conditions, with no direct user delivery. How an Action thread fulfills an assignment—generative exploration today, a deterministic capability tomorrow—is an implementation concern behind the Action and capability-host boundary.

Loom records replayable decision snapshots (decision-time facts kept strictly separate from later user corrections and judged outcomes) alongside traces (Weft) and evaluations (Gauge). That real-usage signal drives empirical routing, attention-policy tuning, and—over time—**crystallization**: turning proven, recurring Action patterns into versioned, contract-tested Fabric capabilities through red-green validation, with capability creation, admission, and execution authority kept as separate gates.

## Inference is routed by evidence

Weave requests an inference role, not a specific vendor or model. A replaceable gateway routes among available models using deterministic policy, latency, cost, context needs, privacy, and evaluation evidence. Models and providers change without changing Loom or Tapestry.

## Scope

Weave is a goal-directed delegation system built around a single-writer runtime (Loom), an attention-aware interface (Tapestry), and a bounded capability host (Fabric).

- It is **not** a chatbot loop where a single generative model owns control flow and conversation history is the only state.
- It is **not** a tab-per-task workspace that forces the human to manage concurrency manually.
- It is **not** permissionless self-modifying software; policy, grants, and capability admission remain deterministic and separately governed.
- It is **not** coupled to any single model, provider, broker, database, or tool protocol.

A change aligns with Weave when it preserves single-writer revisioned state; closes races between user input and background work; makes responsibility and failure legible; keeps interruption calm and justified; protects deterministic authority boundaries; or improves Action reliability and routing through real-usage evidence.

A change should be resisted when it introduces dual writers to control state; lets a model bypass runtime policy or publish directly to the user; serializes unrelated work behind slow reasoning; hides uncertainty or stale claims; forces users into complex manual packet editing for routine steering; or couples core contracts to a specific model vendor or outer modality.
