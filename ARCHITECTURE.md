# Architecture

This document defines the high-level architecture derived from [VISION.md](./VISION.md), using the terms in [GLOSSARY.md](./GLOSSARY.md). It establishes component boundaries, control-plane invariants, state and race guarantees, and vertical delivery slices.

## 1. Architectural thesis

Concurrent delegation over one continuous conversation creates two core engineering problems:

1. **Responsiveness without split-brain:** keeping conversation instant and routing parallel while a high-context supervisor coordinates complex work—without two components racing to mutate control state.
2. **Concurrency without stale corruption:** letting independent objectives and branches execute in parallel while ensuring mid-flight user corrections, cancellations, and UI actions safely invalidate stale work and never trigger obsolete effects.

The architecture solves both with a **single-writer deterministic Runtime Committer** flanked by **responsive Interaction**, **parallel fast high-context decisioning**, a **central high-context Orchestrator** (global read, objective- and branch-scoped optimistic commits, plus a tight read-inference loop for context-aware Q&A), and **bounded Action threads** behind a capability host port.

## 2. Control-plane topology

```
  Tapestry (Chat + Attention Deck + Modality Adapters)
        │  disclosed read projection        ▲
        ▼  idempotent revisioned Outbox     │  Inbox wakeups / cards
┌─────────────────────────────────────────────────────────────────────┐
│                     Loom (Reference Runtime)                        │
│                                                                     │
│  ┌───────────────────────────────────────────────────────────────┐  │
│  │        Deterministic Runtime Committer (Single Writer)        │  │
│  │  • Durable log, Outbox, Inbox, immutable Packets & lineage    │  │
│  │  • Unclassified-input fence cursor (`classified_through_seq`) │  │
│  │  • Watermarks, branch/control revs, atomic commit & pre-gates │  │
│  │  • Policy / grants / budgets, baseline attention policy       │  │
│  │  • Typed responsibility engine & uncertain-effect tracking    │  │
│  └───────────────▲───────────────────────▲───────────────────────┘  │
│                  │ typed proposals       │ typed proposals          │
│    ┌─────────────┴───────────┐   ┌───────┴─────────────────────┐    │
│    │ Fast High-Context       │   │ Central High-Context        │    │
│    │ Decision Layer          │   │ Orchestrator                │    │
│    │ (bounded active-state   │   │ (full workspace read,       │    │
│    │  projection, parallel)  │   │  scoped optimistic commits) │    │
│    │ • route & bind (0/1/N)  │   │ • tight read-inference Q&A  │    │
│    │ • route read-inference  │   │ • plan, steer, replan       │    │
│    │ • advance watermarks    │   │ • synthesize & verify       │    │
│    │ • wake/escalation triage│   │ • rebind misclassifications │    │
│    │ • contradiction watch   │   │ • judge objective met       │    │
│    │ • topic-focus signals   │   │ • manage Inbox meaning      │    │
│    └─────────────────────────┘   └─────────────────────────────┘    │
│                                                                     │
│  ┌────────────────┐  ┌─────────────────┐  ┌─────────────────────┐   │
│  │ Interaction    │  │ Context System  │  │ Action Threads      │   │
│  │ • fast ack     │  │ • read-only ref │  │ • bounded grants    │   │
│  │ • direct read  │  │   resolution    │  │ • budgets & stops   │   │
│  │   Q&A from view│  │ • shared cache  │  │ • pre-effect gated  │   │
│  │ • render Inbox │  │ • untrusted tag │  │ • no user delivery  │   │
│  └────────────────┘  └────────┬────────┘  └──────────┬──────────┘   │
└───────────────────────────────┼──────────────────────┼──────────────┘
                                │ read-only port       │ capability host port
                                ▼                      ▼
                                Fabric (AgentSOP contracts + host)
```

### Component responsibilities

| Component                             | Owns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Must not own                                                                                                          |
| ------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| **Runtime Committer**                 | Durable log, Outbox, Inbox delivery state, immutable `Packet` records and lineage, `classified_through_seq` fence cursor, per-objective `input_watermark` and branch/control revisions, atomic commit validation, pre-effect gates, uncertain-effect tracking, grants/policy/budgets, deterministic baseline attention policy, typed responsibility derivation                                                                                                                                            | Model calls, semantic planning, or subjective wording                                                                 |
| **Interaction**                       | Responsive conversational stream, accurate receipt acknowledgement, rendering supplied Inbox items and questions, direct read-only answers already present in the disclosed workspace projection (and simple social turns)                                                                                                                                                                                                                                                                                | Deep cross-objective reasoning, retrieval, execution, or claiming success from intent                                 |
| **Fast High-Context Decision Layer**  | Parallel structured assessment over a **compact, bounded, cache-friendly active-workspace projection** (active objective summaries, open cards/questions, recent turns): message binding (`0/1/N` objectives, `social_noop`, `new_objective`), routing read-only questions that need deeper reasoning onto the tight read-inference path, immediate watermark advancement proposals, wake/escalation triage, contradiction watch, topic-focus signals, narrow disambiguation proposals                    | Reading raw full artifacts on every turn, mutating state directly, owning plans, or publishing final objective claims |
| **Central High-Context Orchestrator** | Full cross-objective read visibility (objectives, evidence, artifacts). Runs two distinct paths: (1) a **tight read-inference loop** answering context-aware read-only questions directly without planning/Action overhead, and (2) full supervision—planning, steering, redirecting, context enrichment requests, model escalation, correcting misbound messages, combining partial results, judging objective satisfaction vs. assignment completion, and managing Inbox meaning & explicit corrections | Bypassing the Committer, mutating grants/policy, or blocking unrelated objectives                                     |
| **Context System**                    | Read-only user-space reference resolution (memory, files, repositories, messages, prior artifacts) over permitted stores and read-only Fabric capabilities; provenance, freshness, relevance, shared read cache, progressive enrichment; tagging and isolating untrusted content                                                                                                                                                                                                                          | Mutating external state, granting authority, or treating untrusted retrieved content as instructions                  |
| **Action Threads**                    | Executing bounded assignments within explicit capabilities, permissions, budgets, and stopping conditions; bounded read-only discovery within grant; returning structured results, evidence, observations, limitations, and blockers                                                                                                                                                                                                                                                                      | Direct user delivery, self-broadening scope, bypassing pre-effect gates, or bypassing supervision                     |
| **Inbox & Attention Policy**          | Runtime-owned delivery state, reply IDs, objective/revision links, urgency, supersession, withdrawal, explicit correction tracking, and deterministic baseline attention rules (delivery timing vs. visual prominence) executed by the Committer                                                                                                                                                                                                                                                          | Granting authority on dismiss/defer or bypassing revision checks                                                      |

## 3. Single-writer commits, concurrency, and race closure

Every durable state mutation flows through the **Runtime Committer** as a typed transition checked atomically against expected watermarks and scoped revisions:

```
commit(
  expectedWatermarks: ObjectiveWatermark[],
  expectedRevs: ScopedRev[],          // objective control_rev and/or branch_rev
  transition: TypedTransition
) → Committed | StaleConflict(currentState)
```

### Separating watermarks from branch revisions

To prevent parallel branches inside one objective from livelocking the Central Orchestrator:

- **`input_watermark` (per objective, strict):** Advances whenever a committed user message or UI action binds (or re-binds) to the objective. Final Inbox publication and irreversible effects **always** require `assessed_watermark == current_input_watermark`.
- **`control_rev` (per objective) and `branch_rev` (per branch):** Track structural/plan/authority changes separately from branch-local progress. Non-conflicting sibling updates (such as Branch B appending Action evidence or Context results) advance `branch_rev(B)` without invalidating an in-flight Orchestrator transition scoped to Branch A or an unrelated control decision—unless the transition explicitly depends on Branch B's state or is a final objective publication.

### How the pipeline closes races

1. **Durable Outbox capture:** Every committed user message or UI action (approve, deny, choose, cancel, redirect, edit objective association) is recorded once logically with a monotonic sequence number `seq`, an idempotency key, and ordering links before Interaction acknowledges receipt.
2. **Ordered unclassified-input fence with bounded degradation:** The Committer tracks pending unclassified Outbox messages via a cursor (`classified_through_seq`, plus per-message pending set). While any Outbox message `seq > classified_through_seq` remains unclassified, final publications and irreversible effects on potentially affected objectives wait—and classifying a later message (`seq=11`) never lifts the fence while an earlier message (`seq=10`) is still unclassified. Unrelated conversation and in-flight read-only work continue uninterrupted. If `fast_decision` times out or fails, the Committer applies a bounded retry, escalates classification to the Central Orchestrator, and—if still unresolved—fails closed on irreversible effects while surfacing the stall visibly rather than deadlocking silently.
3. **Fast watermark advancement, provisional objectives, and revisable bindings:** As soon as Fast Decision binds a message (`0/1/N` objectives, `social_noop`, `new_objective`, or `read_inference`), the Committer atomically records an immutable binding fact, advances `input_watermark` on _only_ the affected objectives, mints a provisional Objective immediately for `new_objective` (later splits or merges append explicit lineage), and advances `classified_through_seq` once contiguous earlier messages are classified. Unrelated objectives unblock immediately. Bindings are append-only and revisable via the Committer (by Orchestrator correction or User edit); re-binding advances the newly-affected objective's `input_watermark` and triggers withdrawal or explicit correction of any stale output.
4. **Immutable dispatch packets:** When Loom interprets user input into work or dispatches an assignment/decision, the Committer records an immutable **Packet** capturing source Outbox message spans, interpreted request, assumptions, uncertainties, selected context references, target objective(s), authority, and provisional completion criteria. Corrections and enrichments append new Packets linked by lineage rather than mutating prior ones.
5. **Tight read-inference loop:** When a read-only question cannot be answered directly from Interaction's disclosed workspace projection, Fast Decision routes it onto a tight read-only path into the Central High-Context Orchestrator. The Orchestrator reads full objective state, evidence, and artifacts and returns a grounded answer directly to Inbox/Interaction without creating planning or Action overhead—still respecting the unclassified-input fence if it references an active objective with pending input.
6. **Pre-effect revalidation & uncertain-effect durability:** Before executing any consequential or irreversible Fabric capability, the Committer atomically verifies `assessed_watermark == current_input_watermark`, matching control/branch revision, active grant, and absence of cancellation. For multi-step Action threads, either (a) multi-step grants are restricted to read/reversible operations and irreversible effects are emitted back to Loom as single gated transitions, or (b) every consequential Fabric invocation must clear a Committer pre-effect gate right before execution. Every external effect carries a deterministic idempotency key and transitions through an explicit durable lifecycle:
   `planned → authorized → dispatched → completed | failed | cancelled_before_effect | uncertain_effect`.
   On crash or mid-flight abort after dispatch, effects enter `uncertain_effect` for explicit settlement reconciliation rather than silent retry.
7. **Withdrawal & explicit correction:** Queued stale Inbox items are withdrawn before delivery. If a material claim was already delivered before a superseding input or re-binding arrived, the Orchestrator emits an explicit correction linked to the superseded delivery.
8. **Deterministic fast-path UI actions:** Explicit, revision-tagged UI actions (e.g., clicking _Cancel_ or _Approve_ on a card at `rev=5`) are validated and committed directly by the Runtime Committer against current revision and permissions; stale taps are rejected safely with fresh state, and multi-device duplicates deduplicate by idempotency key.

## 4. Typed responsibility model

After every relevant event, the Runtime Committer deterministically derives the set of active **next moves** per objective from typed facts. Each next move records: `branch`, `responsible_party`, `reason`, `blocker`, `wake_condition`, `last_progress`, and `next_review`.

| Responsible party | Meaning                                                                                   |
| ----------------- | ----------------------------------------------------------------------------------------- |
| `runtime`         | Apply a known deterministic transition or bounded retry                                   |
| `context`         | Retrieve or refresh missing evidence                                                      |
| `action`          | Execute an in-flight bounded assignment                                                   |
| `orchestrator`    | Resolve conflicting evidence, replan, synthesize, verify, or answer read inference        |
| `user`            | Supply an indispensable decision or explicit permission                                   |
| `external`        | Wait for a named external event or settlement reconciliation with a defined recovery path |
| `nobody`          | Terminal or explicitly paused (`completed`, `cancelled`, `suspended`)                     |

Invariants:

- Multiple branches on one objective may have different concurrent owners; a blocked branch never freezes its siblings.
- A fresh user reply invalidates stale waiting states and recomputes ownership before waking any actor.
- Missing wakeups, circular dependencies, stalled fences, and repeated non-progressing retries are detected deterministically and escalated to the Orchestrator without spamming the user.
- Needing a `user` decision is a responsibility fact; _whether and how to interrupt_ is a separate deterministic attention decision.

## 5. Attention policy

The Inbox separates **delivery timing** (immediate interrupt, next conversational turn, task end, deck-only) from **visual prominence** across five levels:

| Level       | Default behavior                                                  |
| ----------- | ----------------------------------------------------------------- |
| `silent`    | Record for inspection and lineage only                            |
| `ambient`   | Update a quiet status indicator or association                    |
| `surface`   | Place prominently in the Attention Deck without interrupting chat |
| `converse`  | Raise at a natural conversational opening                         |
| `interrupt` | Request immediate user attention                                  |

The **Runtime Committer** enforces **three deterministic baseline rules** from typed facts (irreversibility, hard blocker, Fast Decision's topic-focus signal, user interruption mode, and prior-prompt dedupe state) rather than an opaque heuristic soup:

1. **Irreversibility & hard blockage:** Irreversible effects requiring authority or consequential failures always surface clearly; silent relaxation of permissions or evidence standards is forbidden.
2. **Active conversational focus:** Immediately after a request, clarify consequential ambiguity cheaply while the topic is warm; after topic shift or elapsed time, spend bounded computation on retrieval/verification first and batch residual questions.
3. **User interruption mode & budget:** Respect explicit user interruption preferences and avoid repeated prompts for the same unresolved state.

Additional attention tuning must earn its place through measured evaluation against an immediate-clarification baseline.

## 6. Tapestry and the runtime binding

Tapestry is a thin presentation layer over shared Loom state, connected through a narrow binding with two explicit ports:

- **Disclosed Read Port:** Provides chronological conversation, active objectives, typed next-moves/responsibility, Attention Deck cards, artifacts, and plain-language dispatch Packet provenance (never raw internal runtime handles or host locators).
- **Idempotent Outbox Write Port:** Submits user messages, objective association edits, card replies, approvals/denials, cancellations, and automatic-choice reversals with expected revisions through the exact same durable Outbox as chat.

UX priorities:

- **Chronological chat** stays primary; editable objective associations appear quietly as classification finishes without breaking scroll position.
- **Attention Deck** groups current decisions, ready results, consequential failures, and inspectable automatic choices into stable, revisioned cards (`seen` ≠ `answered`; `defer`/`dismiss` never grants authority).
- **Conversational correction first:** Users steer naturally in chat. Cards offer crisp, high-leverage actions (Approve/Deny, Pick A/B, Cancel, Undo/Redirect automatic choice). Full dispatch Packets, consumed message spans, and evidence remain inspectable as a read-only trust drill-down rather than a mandatory form editor.
- **Modality adapters at the edge:** Streaming voice, multi-device notification/speech reconciliation, and sandboxed interactive HTML artifacts plug into the same Outbox/Inbox contracts without leaking modality complexity into Loom's durability core.

## 7. Package boundaries and subsystem reuse

Keep package ownership and repository hygiene strict and enforced by static checks (import direction, no ambient clock, no ambient entropy, no ambient env, no swallowed failures, no code comments, root docs only, and contract alignment):

### Preserved foundation packages

- **`packages/agentsop` & `packages/agentfabric` (Fabric):** Capability contract layer and enforcing capability host, decoupled from Loom and Gateway. Loom reaches Fabric only through the capability host port; Fabric never imports Loom. Future Action-layer crystallization lives here behind the capability boundary.
- **`packages/weft` & `packages/gauge`:** Fail-closed trace capture (`weft.record@1`), decision-ledger export (decision-time inputs strictly separated from later corrections/outcomes, redacted and local by default), and empirical evaluation with recomputed verdicts.
- **`packages/auth-chatgpt`:** Standalone local credential management utility for provider adapters.

### Core runtime and presentation packages (vertical slices)

- **`packages/gateway`:** Replaceable, provider-independent inference gateway serving the named inference roles (`interaction`, `fast_decision`, `orchestrator`, `action`) with deterministic routing, budgets, and privacy filters.
- **`packages/weave` (Loom):** Single-writer Runtime Committer, Outbox/Inbox, immutable Packets, responsibility engine, baseline attention policy, Orchestrator/Decision/Interaction/Context/Action coordination, and replayable decision ledger.
- **`packages/loom-binding`:** Disclosed read projections (chat, objectives, responsibility, deck, provenance) and the idempotent revisioned Outbox write port.
- **`packages/tapestry` & `packages/tapestry-web`:** Presentation model and web UI (chronological chat, mobile/desktop Attention Deck, objective detail, provenance drill-down, accessibility).

## 8. Vertical delivery slices

Build and prove the architecture in tested vertical slices using deterministic fixtures and a controllable clock:

1. **Slice 1 — Core durable pipeline, gateway & responsibility:** Fresh inference gateway (`interaction`, `fast_decision`, `orchestrator`, `action`), Outbox, Interaction (ack + direct read-only Q&A), Fast Decision binding + ordered fence + watermark advancement, immutable Packets, Central Orchestrator (tight read-inference loop + scoped commits), bounded parallel Action execution over at least one real Fabric capability, typed responsibility tracking, and Inbox delivery.
2. **Slice 2 — Race closure, Attention Deck & recovery:** Mid-flight correction races (delayed classification, pipelined messages, fence timeout degradation, re-binding, publication-time and pre-effect invalidation, explicit correction of delivered claims), Tapestry + `loom-binding` Attention Deck cards with atomic revision checks and multi-device deduplication, automatic-choice inspection/reversal, crash recovery with `uncertain_effect` reconciliation, and lost-wake/cycle escalation.
3. **Slice 3 — Adaptive context, escalation, attention policy & evals:** Progressive Context enrichment with untrusted-content isolation, model escalation, ongoing verification, deterministic attention-policy timing windows, replayable decision-ledger export into Weft/Gauge, and comparison against an immediate-clarification baseline.
4. **Slice 4 — Outer modalities, polish & cutover:** Streaming voice adapter, multi-device speech/notification reconciliation, sandboxed interactive artifacts, full accessibility, migration/rollback path, and cutover.
