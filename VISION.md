# Vision

Weave exists to deliver reliable, concurrent delegation through one continuous conversation—optimizing for many active objectives and as little human supervision as safe, trustworthy execution allows. It abstracts away complexity without obscuring failure.

Weave is the composable system. **Loom** is its reference runtime, **Tapestry** its reference presentation layer, and **Fabric** its reference capability subsystem (with AgentSOP as its contract layer). A component can be replaced through a bounded interface without requiring its neighbors to adopt its internals.

Most agent systems force a bad trade-off: one linear chat that blocks on every task, or tab sprawl where the human becomes the scheduler and context-switcher. Weave rejects both. A person should be able to talk naturally in one continuous stream while multiple objectives progress concurrently in the background, knowing that mid-flight corrections will land safely, blocked work will surface clearly, and nothing irreversible will happen without explicit authority.

## Three independent axes

Most agent frameworks conflate difficulty, interruption, and authority—treating a hard problem as a reason to either interrupt the human or hand a model broad autonomy. Weave decouples them and tunes each independently:

| Computational effort      | User attention               | Execution autonomy |
| ------------------------- | ---------------------------- | ------------------ |
| Deterministic code        | Silent / ambient             | Prescribed action  |
| Fast structured inference | Inspectable interpretation   | Bounded choice     |
| Generative inference      | Conversational clarification | Flexible execution |
| Extended reasoning        | Active interruption          | Delegated planning |

Prefer deterministic code first, then fast structured decisions, then single-shot generation, and finally extended reasoning. Escalate based on uncertainty, consequences, and evidence. Model confidence never extends authority.

## The runtime is the agent

No model owns the loop. Models provide judgments, routing, synthesis, or language when asked; their outputs return as typed observations or proposals that deterministic runtime rules validate before any state changes.

Loom separates **durable control** from **intelligence** across a lean 2-tier generative core flanked by optional specialist accelerators:

1. **Deterministic Runtime Committer (single writer).** Owns the durable state log, Outbox, Inbox, deterministic baseline attention policy, per-objective input watermarks and branch/control revisions, unclassified-input fences, policy and grant enforcement, pre-effect gates, explicit deterministic fast-paths (`cancel #N`, `stop`, `status`, revisioned card clicks), and typed responsibility derivation. No model or UI mutates state directly; every actor submits typed proposals validated atomically against expected revisions and watermarks.
2. **Central High-Context Control Plane (unified conversation, routing, and orchestration).** Runs conversation, single-call routing + grounded read-inference Q&A, synthesis, planning, replanning, misbinding correction, and Inbox meaning on one shared, prefix-cached workspace stream. It reads globally across objectives, evidence, and artifacts while committing per-objective and per-branch against explicit revisions and watermarks, so deep reasoning on one objective never blocks unrelated work or UI actions.
3. **Bounded Action Threads (dedicated execution).** Execute bounded assignments (reads, edits, shell verification, tool loops) under explicit grants, budgets, and stopping conditions behind Fabric with no direct user delivery, using fast execution-specialized models or crystallized deterministic capabilities rather than overloading the central reasoning model.
4. **Thin Specialist Accelerators (optional, non-integral, Gauge-justified).** Replaceable, low-cost foundation helpers—decision models (sub-second mid-flight interrupt guards or wake triage), extraction models (structured slot/evidence normalization), embedding models (context retrieval and packing), Universal Concept Encoders (inspectable topic-focus signals and offline prompt clustering), and tabular models (auditable effort, model-tier, and attention routing)—attach around the Committer, Context System, and Gateway only where empirical evaluation proves a win over the unified 2-tier baseline.

This keeps conversation and orchestration coherent on one warm prefix cache while delegating execution to fast bounded Action threads—without dual-writer split-brain, without brittle multi-hop routing chains, and without coupling the architecture to any single model vendor.

## Durable state, races, and honest correction

Concurrent delegation fails when late results overwrite newer user intent, stale UI clicks trigger outdated actions, or crashed effects are silently retried. Loom treats races, staleness, and ambiguous effects as first-class invariants:

- **Immutable inputs, packets, and lineage.** Original user messages, interpreted dispatch packets, and evidence are immutable. Corrections, re-bindings, enrichments, and supersessions append with explicit lineage; conclusions remain revisable.
- **Watermark-gated publication and pre-effect revalidation.** Before publishing a conclusion or executing an irreversible effect, the runtime atomically verifies that the assessed state matches current objective input watermarks and relevant control/branch revisions. Unclassified input holds potentially affected publications and irreversible effects behind an ordered fence with bounded failure degradation, while unrelated work continues uninterrupted once relevance is known.
- **Withdrawal, explicit correction, and uncertain-effect reconciliation.** Queued stale output is withdrawn before delivery. If a material claim was already delivered before a correction arrived, the system corrects it explicitly rather than silently moving on. Interrupted or crashed external effects enter an explicit uncertain state for reconciliation rather than silent retry.
- **Revision-checked interaction.** UI actions and card replies carry expected revisions through the same durable Outbox as chat. A stale tap shows current state without executing; simultaneous replies across devices deduplicate cleanly.

## Explicit responsibility

At every point, Loom derives _who can advance each branch_ purely from typed facts—distinguishing runtime transitions, context retrieval, action execution, orchestration, indispensable user decisions, external dependencies, and terminal states (`completed`, `cancelled`, `suspended`).

- A blocked branch never freezes its siblings, and sibling evidence never livelocks unrelated transitions.
- A fresh user reply invalidates stale waiting states and recomputes ownership before waking anyone.
- Lost wakes, cycles, stalled fences, and repeated non-progressing retries are detected and escalated visibly instead of stalling silently.
- Needing a user decision and interrupting the user are separate judgments governed by deterministic baseline attention rules.

## Deterministic policy bounds probabilistic judgment

Probabilistic decisions operate strictly inside deterministic boundaries. Permissions, spending limits, data boundaries, destructive actions, and required approvals remain executable policy. A model may identify risk, recommend an option, or express uncertainty; it cannot mint a grant or waive a boundary.

Human authority is explicit. Evidence is not authorization, inferred intent is not consent, and deferring or dismissing a prompt never grants permission. When authority or intent is insufficient, asking clearly—with the recommendation, what is blocked, and what continues—is progress.

## Tapestry: one conversation and an attention deck

Tapestry presents shared runtime state through complementary views without forcing modes:

- **Chronological chat** remains the primary conversational surface, enriched quietly with editable objective associations as classification completes. Conversational correction (_"no, use the original repo"_) is always the primary way to steer.
- **The Attention Deck** groups active decisions, ready results, consequential failures, and inspectable automatic choices into revisioned cards—useful immediately after a long absence, on both mobile and desktop.
- **High-leverage actions, inspectable provenance.** Cards support clear, unambiguous acts (approve/deny, choose among options, cancel, undo/redirect an automatic choice). Full dispatch packets, consumed messages, and evidence remain inspectable in plain language as a trust drill-down rather than an editor users are forced to operate.

Core runtime contracts stay modality-agnostic: text is the baseline, while streaming voice, multi-device notification reconciliation, and sandboxed interactive artifacts attach as outer modality adapters over the same durable Outbox/Inbox spine.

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
