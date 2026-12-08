# Glossary

This file defines Weave's ubiquitous language. Use these terms consistently across architecture, code, tests, issues, and UI copy. When the domain model changes, update this file before introducing competing names.

## System and subsystems

### Weave
The composable delegation system. Loom, Tapestry, and Fabric are its reference runtime, presentation layer, and capability subsystem. Do not use *Weave* to mean only the runtime, a model, or an individual capability.

### Loom
The reference goal-directed runtime (`packages/weave`). Owns durable state, the Runtime Committer, Outbox/Inbox, responsibility derivation, policy enforcement, and coordination across Interaction, Fast High-Context Decisioning, Central Orchestration, Context, and Action threads. A model is not Loom.

### Tapestry
The reference presentation layer (`packages/tapestry`, `packages/tapestry-web`). Presents chronological chat, the Attention Deck, objective detail, artefacts, and plain-language dispatch provenance over shared Loom state via `packages/loom-binding`.

### Fabric
The bounded reference capability subsystem (`packages/agentfabric`) backed by **AgentSOP** (`packages/agentsop`) contracts. Owns capability contracts, execution enforcement, effect controls, and future capability crystallization behind a narrow capability host port. Fabric never imports Loom.

### Inference gateway
The replaceable model-routing package (`packages/gateway`) that fulfills named inference roles (`interaction`, `fast_decision`, `orchestrator`, `action`) without coupling Loom or Fabric to any model vendor.

### Weft and Gauge
**Weft** (`packages/weft`) owns fail-closed trace records (`weft.record@1`), redaction, and local storage. **Gauge** (`packages/gauge`) owns evaluation criteria, comparisons, and recomputed verdicts over Weft traces and decision snapshots.

---

## Core Loom concepts

### Runtime Committer
The single-writer deterministic core of Loom. Validates every proposed state transition atomically against expected objective revisions, input watermarks, grants, and budgets. No model or UI mutates state directly.

### Objective
A durable, user-aligned unit of work tracked across one or more conversational turns, revisions, context references, and Action assignments. Multiple objectives progress concurrently and may share messages.

### Revision
A monotonically increasing version attached to an objective, card, or derived artefact. Used for optimistic concurrency checks at publication, delivery, UI acceptance, and consequential execution.

### Input watermark
The latest committed Outbox message sequence number known to affect a given objective. Publication and consequential effects require the assessed watermark to match the objective's current watermark.

### Unclassified-input fence
A transient runtime guard active while a newly committed Outbox message is still being classified. Holds final publications and irreversible effects on potentially affected objectives without blocking unrelated conversation or read-only work.

### Outbox
The durable, ordered, idempotent ingress log capturing every committed user message and structured UI action (approve, deny, choose, cancel, undo/redirect) before acknowledgement.

### Inbox
The runtime-owned delivery queue for user-facing outputs, questions, results, failures, and inspectable automatic choices. Supports reply IDs, objective/revision links, urgency, timing vs. visual prominence, supersession, withdrawal, and explicit correction.

### Packet
An immutable, inspectable record of an interpreted dispatch or decision: source message spans, interpreted request, assumptions, uncertainties, selected context references, target objective(s), rationale, authority, and provisional completion criteria. Corrections and enrichments append with lineage rather than mutating the original packet.

### Interaction
The low-latency conversational role that acknowledges Outbox receipt accurately, renders supplied Inbox items and questions, and keeps heavy reasoning, retrieval, and execution off the conversational path.

### Fast High-Context Decision Layer
The parallel, low-latency, structured inference role operating over active workspace context. Handles message routing/binding (`0/1/N` objectives), immediate watermark advancement, wake/escalation triage, contradiction detection, attention-level gating, and narrow disambiguation proposals. Proposes typed transitions; never owns plans or final publications.

### Orchestrator
The central, high-context deep-reasoning supervisor. Reads globally across active objectives to plan, steer, redirect, synthesize partial results, escalate models, manage Inbox meaning, and judge objective satisfaction vs. assignment completion. Submits objective-scoped optimistic commits to the Runtime Committer so deep reasoning on one objective never blocks unrelated work.

### Context system
The separately tunable read subsystem that resolves permitted user-space references (memory, files, repositories, messages, prior artefacts), tracks provenance, freshness, and relevance, maintains a shared cache, and supports progressive enrichment. Untrusted content is never treated as authority.

### Action thread
A bounded execution unit running an **assignment** with explicit capabilities, permissions, budget, and stopping conditions. May perform bounded read-only discovery within its grant. Returns structured results, evidence, observations, limitations, and blockers; never delivers directly to the user.

---

## Responsibility and races

### Next move
A deterministically derived, typed record of *who can advance* a branch of an objective right now: `branch`, `responsible_party`, `reason`, `blocker`, `wake_condition`, `last_progress`, and `next_review`. Recomputed from typed facts after every relevant event.

### Responsible party
One of seven closed values on a next move: `runtime`, `context`, `action`, `orchestrator`, `user`, `external`, or `nobody` (completed, cancelled, or explicitly suspended).

### Withdrawal and explicit correction
**Withdrawal** removes a queued Inbox item before delivery when newer input or state invalidates it. **Explicit correction** emits a linked follow-up whenever a material claim was already delivered before the invalidating input arrived.

### Replay and Recovery
**Replay** reconstructs state deterministically from durable logs without executing capabilities or external effects. **Recovery** resumes unfinished work after a crash or restart, reconciling ambiguous external effects and preserving budgets/grants without renewing expired authority.

---

## Attention and Tapestry

### Attention level
Visual prominence in Tapestry, separated from delivery timing: `silent`, `ambient`, `surface`, `converse`, or `interrupt`.

### Attention Deck
Tapestry's scannable view (single-card on mobile, panel/list on desktop) of active decisions, ready results, consequential failures, and inspectable automatic choices—designed to be immediately useful after an absence.

### Card
A stable, revisioned Inbox item rendered in the Attention Deck with objective and evidence links. Supports contextual replies, `defer`, `resolve`, `supersede`, `withdraw`, and `reopen`. `seen` is distinct from `answered`; deferring or dismissing never grants authority.

### Automatic choice
A consequential decision taken automatically within delegated authority. Recorded with the selected option, evidence, uncertainty, applicable grant, and outcome so the user can inspect or reverse it even when no alert was warranted.

### Runtime binding
The narrow package (`packages/loom-binding`) connecting Tapestry to Loom via two ports: a **Disclosed Read Port** (projected views, no internal handles or locators) and an **Idempotent Outbox Write Port** (revision-checked user inputs and card actions).

---

## Capabilities, evidence, and evolution

### Capability and implementation
A **capability** is a typed, versioned operation defined by an AgentSOP contract (inputs, outputs, effects, permissions, failures). An **implementation** is replaceable executable code satisfying that contract.

### Grant
Explicit, scoped authorization to execute effects or spend resources. Model output, inferred intent, evidence, or dismissing a prompt never mints a grant.

### Decision snapshot
A replayable record of the exact facts available at decision time—kept strictly separate from later user corrections and judged outcomes (which are stored as evaluation labels). Redacted and local by default.

### Crystallization
An implementation-layer workflow behind the Action/Fabric boundary that turns recurring, proven Action patterns into contract-tested, versioned Fabric capabilities via red-green validation. Capability creation, admission, and authority to execute remain separate gates.

---

## Language constraints

- Say **Weave** for the system, **Loom** for the runtime, **Tapestry** for the presentation layer, and **Fabric** for the capability subsystem.
- Say **objective** for a tracked unit of user work; say **assignment** for a bounded unit of work dispatched to an Action thread.
- Say **Runtime Committer** for the single-writer state machine; never let models or UI mutate state directly.
- Say **next move** and **responsible party** when describing who can advance a branch.
- Distinguish **assignment completion** (a worker finished its bounded task) from **objective satisfaction** (the user's evolving intent and criteria are met).
- Distinguish **seen** from **answered** on cards; **defer** or **dismiss** never grants authority.
- Say **capability** (not *tool*) for a contract-governed operation in Fabric, and **grant** for explicit execution authority.
- Say **decision snapshot** for decision-time facts; never contaminate replay inputs with later corrections.
