# Glossary

This file defines Weave's ubiquitous language. Use these terms consistently across architecture, code, tests, issues, and UI copy. When the domain model changes, update this file before introducing competing names.

## System and subsystems

### Weave

The composable delegation system. Loom, Tapestry, and Fabric are its reference runtime, presentation layer, and capability subsystem. Do not use _Weave_ to mean only the runtime, a model, or an individual capability.

### Loom

The reference goal-directed runtime (`packages/loom`). Owns durable state, the Runtime Committer, Outbox/Inbox, immutable Packets, responsibility derivation, deterministic baseline attention policy, policy enforcement, and coordination across Interaction, Fast High-Context Decisioning, Central Orchestration, Context, and Action threads. A model is not Loom.

### Tapestry

The reference presentation layer (`packages/tapestry`, `packages/tapestry-web`). Presents chronological chat, the Attention Deck, objective detail, artifacts, and plain-language dispatch provenance over shared Loom state via `packages/loom-binding`.

### Fabric

The bounded reference capability subsystem (`packages/agentfabric`) backed by **AgentSOP** (`packages/agentsop`) contracts. Owns capability contracts, execution enforcement, effect controls, and future capability crystallization behind a narrow capability host port. Fabric never imports Loom.

### Inference gateway

The replaceable model-routing package (`packages/gateway`) that fulfills named inference roles (`interaction`, `fast_decision`, `orchestrator`, `action`) without coupling Loom or Fabric to any model vendor.

### Weft and Gauge

**Weft** (`packages/weft`) owns fail-closed trace records (`weft.record@1`), redaction, and local storage. **Gauge** (`packages/gauge`) owns evaluation criteria, comparisons, failure attributions, and recomputed verdicts over Weft traces and decision snapshots.

---

## Core Loom concepts

### Runtime Committer

The single-writer deterministic core of Loom. Validates every proposed state transition atomically against expected objective watermarks, control/branch revisions, grants, budgets, and baseline attention rules. No model or UI mutates state directly.

### Objective

A durable, user-aligned unit of work tracked across one or more conversational turns, revisions, context references, and Action assignments. Multiple objectives progress concurrently, may share messages, and may split or merge with explicit lineage.

### Revision

A monotonically increasing version attached to an objective (`control_rev`), a branch (`branch_rev`), a card, or a derived artifact. Separating objective control revisions from branch revisions lets sibling branches append evidence concurrently without livelocking unrelated Orchestrator commits.

### Input watermark

The latest committed Outbox message sequence number known to affect a given objective. Final publication and irreversible effects always require the assessed watermark to match the objective's current input watermark.

### Unclassified-input fence

An ordered runtime guard tracked via `classified_through_seq` (and the set of pending unclassified Outbox messages). Holds final publications and irreversible effects on potentially affected objectives while earlier messages remain unclassified, without blocking unrelated conversation or read-only work. Degrades with bounded retry, Orchestrator escalation, and fail-closed visibility if classification stalls.

### Outbox

The durable, ordered, idempotent ingress log capturing every committed user message and structured UI action (approve, deny, choose, cancel, undo/redirect, edit objective association) with a monotonic sequence number before acknowledgement.

### Inbox

The runtime-owned delivery queue for user-facing outputs, answers, questions, results, failures, and inspectable automatic choices. Supports reply IDs, objective/revision links, urgency, timing vs. visual prominence, supersession, withdrawal, and explicit correction.

### Packet

An immutable, inspectable record of an interpreted dispatch or decision: source Outbox message spans, interpreted request, assumptions, uncertainties, selected context references, target objective(s), rationale, authority, and provisional completion criteria. Corrections, re-bindings, and enrichments append new Packets with lineage rather than mutating prior ones.

### Interaction

The conversational presentation role that acknowledges Outbox receipt accurately, renders supplied Inbox items and questions, and delivers direct replies. In Loom's default 2-tier unified control plane, Interaction shares the Central Orchestrator's prefix-cached model stream; a separate lightweight Interaction model remains optional behind the gateway.

### Tight read-inference loop

The lightweight read-only path used when a user asks a cross-objective or artifact-aware question. Under unified routing, the Central Orchestrator classifies and answers in one prefix-cached call (verified against `asked`-time objective revisions and watermarks at bind time); if state mutates mid-flight or split routing is configured, Loom dispatches a dedicated read-only Orchestrator call without full planning or Action overhead, honoring active fences and revisions.

### Fast High-Context Decision Layer

An optional, parallel, low-latency structured inference accelerator (e.g., a dedicated decision model) operating over a compact, bounded active-workspace projection for sub-second mid-flight interrupt/contradiction guards, wake triage, or opt-in two-hop message routing. Proposes typed transitions or signals; never owns plans, state mutations, or final publications.

### Thin specialist accelerator

A non-integral, individually toggleable foundation or statistical model attached at a narrow Gateway, Context, or guard port—such as a decision model, extraction model, embedding model, Universal Concept Encoder (UCE), or tabular model—introduced only when Gauge evaluation demonstrates measurable gains over the unified 2-tier baseline.

### Orchestrator

The central, high-context control-plane supervisor (unified with conversation and single-call routing by default). Reads globally across active objectives, evidence, and artifacts over a shared radix-tree prefix cache to converse, route, answer read-inference queries, plan, steer, redirect, correct misbound messages, synthesize partial results, manage Inbox meaning, and judge objective satisfaction vs. assignment completion. Submits objective- and branch-scoped optimistic commits to the Runtime Committer so deep reasoning on one objective never blocks unrelated work, while delegating bounded execution to dedicated Action threads.

### Context system

The separately tunable read-only subsystem that resolves permitted user-space references (memory, files, repositories, messages, prior artifacts) over permitted stores and read-only Fabric capabilities, tracks provenance, freshness, and relevance, maintains a shared cache, supports progressive enrichment, and tags/isolates untrusted content so retrieved text is never treated as authority.

### Action thread

A bounded execution unit running an **assignment** with explicit capabilities, permissions, budget, and stopping conditions. May perform bounded read-only discovery within its grant. Irreversible effects require a Committer pre-effect gate (either emitted as single gated transitions or checked directly before Fabric execution). Returns structured results, evidence, observations, limitations, and blockers; never delivers directly to the user.

---

## Responsibility, effects, and races

### Next move

A deterministically derived, typed record of _who can advance_ a branch of an objective right now: `branch`, `responsible_party`, `reason`, `blocker`, `wake_condition`, `last_progress`, and `next_review`. Recomputed from typed facts after every relevant event.

### Responsible party

One of seven closed values on a next move: `runtime`, `context`, `action`, `orchestrator`, `user`, `external`, or `nobody` (completed, cancelled, or explicitly suspended).

### Uncertain effect

An explicit durable state (`uncertain_effect`) entered when an already-dispatched external effect is interrupted by a crash, timeout, or mid-flight cancel before settlement is confirmed. Requires explicit reconciliation rather than silent retry.

### Withdrawal and explicit correction

**Withdrawal** removes a queued Inbox item before delivery when newer input or re-binding invalidates it. **Explicit correction** emits a linked follow-up whenever a material claim was already delivered before the invalidating input arrived.

### Replay and Recovery

**Replay** reconstructs state deterministically from durable logs without executing capabilities or external effects. **Recovery** resumes unfinished work after a crash or restart, reconciling `uncertain_effect` states and preserving budgets/grants without renewing expired authority.

---

## Attention and Tapestry

### Attention level

Visual prominence in Tapestry, separated from delivery timing: `silent`, `ambient`, `surface`, `converse`, or `interrupt`. Governed by deterministic baseline rules in the Runtime Committer.

### Attention Deck

Tapestry's scannable view (single-card on mobile, panel/list on desktop) of active decisions, ready results, consequential failures, and inspectable automatic choices—designed to be immediately useful after an absence.

### Card

A stable, revisioned Inbox item rendered in the Attention Deck with objective and evidence links. Supports contextual replies, `defer`, `resolve`, `supersede`, `withdraw`, and `reopen`. `seen` is distinct from `answered`; deferring or dismissing never grants authority.

### Automatic choice

A consequential decision taken automatically within delegated authority. Recorded with the selected option, evidence, uncertainty, applicable grant, and outcome so the user can inspect or reverse it even when no alert was warranted.

### Runtime binding

The narrow package (`packages/loom-binding`) connecting Tapestry to Loom via two ports: a **Disclosed Read Port** (projected views, no internal handles or locators) and an **Idempotent Outbox Write Port** (revision-checked user inputs, association edits, and card actions).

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

### Attribution evidence bundle

In Gauge, the closed, pre-judgment collection of typed facts (Weft trace facts, check facts, observations, search/route/schedule inventories, and deterministic signals) hashed into an `evidence_bundle_digest` before any failure-attribution classification (such as `capability_gap`) is judged.

### Attribution abstention

A first-class Gauge outcome when deterministic signals and bounded judgment evidence are insufficient to assign a failure attribution category with confidence, rather than guessing.

### Judgment request digest

The digest of the exact attribution judgment request inputs (or explicit `null` when attribution resolves purely by deterministic signals), combined with `evidence_bundle_digest` and revisions to form a deterministic attribution ID.

---

## Language constraints

- Say **Weave** for the system, **Loom** for the runtime, **Tapestry** for the presentation layer, and **Fabric** for the capability subsystem.
- Say **objective** for a tracked unit of user work; say **assignment** for a bounded unit of work dispatched to an Action thread.
- Say **Runtime Committer** for the single-writer state machine; never let models or UI mutate state directly.
- Say **Packet** for an immutable, inspectable dispatch or decision record with lineage.
- Say **next move** and **responsible party** when describing who can advance a branch.
- Distinguish **assignment completion** (a worker finished its bounded task) from **objective satisfaction** (the user's evolving intent and criteria are met).
- Distinguish **seen** from **answered** on cards; **defer** or **dismiss** never grants authority.
- Say **capability** (not _tool_) for a contract-governed operation in Fabric, and **grant** for explicit execution authority.
- Say **decision snapshot** for decision-time facts; never contaminate replay inputs with later corrections.
