# Contracts

Weave's subsystem contracts live here at the repository root alongside [VISION.md](./VISION.md), [ARCHITECTURE.md](./ARCHITECTURE.md), [GLOSSARY.md](./GLOSSARY.md), [README.md](./README.md), and [AGENTS.md](./AGENTS.md). Contracts state normative behavioral guarantees; they do not authorize execution or replace deterministic evidence.

## 1. Document inspection (`@weave/weave`, `@weave/gateway`, `@weave/loom-binding`, `@weave/tapestry`)

This contract covers the local inspection vertical slice. [ARCHITECTURE.md](./ARCHITECTURE.md) describes the wider target.

The Runtime Committer exclusively locks one SQLite database. It appends an event before exposing its result. Replay folds stored events without calling the gateway or Fabric. Running Loom resumes unclassified inputs, unfinished read-only assignments, pending read-inference queries, and queued Inbox deliveries. Outstanding inference reservations count as failed attempts at recovery. A completed inspection retains its recorded evidence even when the document subsequently changes. A revisioned recheck appends a Packet and rereads the registered sources without inference. At assignment time the composition root registers a fresh snapshot or reuses a byte-identical one. Missing, oversized, redirected, or invalid UTF-8 files fail their own branches. The document limit is 1 MiB and each manifest is limited to 64 KiB. Retried branches read fresh snapshots while their completed siblings retain the previous evidence.

- **Outbox and revision checks:** The Outbox orders chat and card actions. A repeated key with the same command returns its original receipt. A conflicting payload is rejected. A stale revision or input watermark produces a rejected receipt and the UI refreshes the disclosed state.
- **Unclassified-input fence and controls:** Fast Decision classifies messages out of order across four routes (`inspect`, `redirect`, `read_inference`, `clarify`). Binding advances through contiguous classified inputs. Two failed fast attempts escalate to the Orchestrator; a third failure stalls the input visibly and blocks delivery and new writes until explicitly withdrawn or resolved on a card. Status uses disclosed facts directly; during a fence it immediately identifies the oldest pending message without releasing queued results. A numbered cancellation binds the current target directly or waits in sequence for an earlier message to create it. An unnumbered stop revokes pending authorized effects. Neither control invokes a model or recalls a dispatched effect. A stall also revokes pending authorized effects.
- **Objectives, Packets, and branches:** Fast Decision binds `inspect` (up to four named sources) and `redirect` (one named source across up to four active target reports) into immutable Packets and enters bounded read execution directly without a redundant planning call. Packets record source, objective, Outbox sequence, previous assignment, UTF-16 source label span when present, routing role or card selection, selected reads, read authority, and completion criteria. Document objectives have one branch; Repository objectives read three registered package manifests concurrently (`Fabric`, `Weft`, `Gauge`), each with its own `branch_rev`. Completing one branch advances only that branch until all reads settle. A failed branch prevents a partial save; retry explicitly reissues only failed reads while retaining completed evidence. No model response can save, cancel, or authorize a write.
- **Context and tight read-inference loop:** The read-only Context system verifies manifest text against the Fabric digest and line count; a missing snapshot or mismatch fails the branch and prevents saving. Only known package labels enter dependency evidence. Changes between consecutive delivered inspections of the same source set are computed at delivery (including digest-only changes). Read-only questions (`read_inference`) route directly into the Central High-Context Orchestrator with the full disclosed workspace state (evidence, branch dependencies, and recorded changes) and publish grounded answers through the watermark-gated Inbox. If a scoped objective changes while read-inference is in flight, Loom retries once after the changed objective settles; queued stale answers are withdrawn and already-delivered answers receive linked explicit corrections on redirect.
- **Attention Deck and generic effect lifecycle:** Cards show per-report responsibility, source history, and disclosed evidence. Marking a card seen leaves it unanswered; deferring preserves evidence and blocks saving until reopened. Consequential writes use a generic durable `EffectRecord` (`authorized → dispatched → completed | failed | cancelled_before_effect | uncertain_effect`). Archiving (`report.archive`) requires a separate approved card action, a configured local destination, a single-use scoped grant validated immediately before dispatch, exclusive local creation, and a byte-matched receipt. An interrupted dispatch enters `uncertain_effect` and prevents reissue. Revisioned reconciliation checks the existing file without writing: an exact approved copy settles an uncertain Fabric reservation; confirmed pre-execution stop with no conflicting file returns the report to review (requiring fresh approval to write); missing bytes alone never establish non-commit; conflicting settlement evidence stays uncertain. Replay never calls the archive adapter.
- **Scheduling, projections, gateway, and attention policy:** The scheduler admits at most four routing attempts, two read-inference queries, and six Action assignments in parallel. Both Fast Decision and the Orchestrator receive all projected report summaries without context-window or generation-token caps during MVP. The gateway admits `fast_decision` (`subq-snap-1.3`, structured choices) and `orchestrator` (`subq-savant-1.4`, structured escalation choices and tight read-inference JSON answers), enforces a 64 KiB decoded response limit and a 30-second deadline, and fails closed on invalid UTF-8, malformed JSON, unknown choices, blank answers, or provider errors. With a database-wide call ceiling, the Runtime Committer durably reserves a slot before each gateway attempt and never refunds reservations. At delivery the Committer assesses attention using recorded receipt time, a 30-second initial focus window, prior clarification prompts (at most one per request in chat), repeated same-cause read failure state (`attention-v2`), and the revisioned Quiet mode preference. Replay never reclassifies delivered items.
- **Decision ledger:** Redacted decision snapshots record point-in-time request inputs, policy version, role, options, attempt, and clock reading, excluding chat text, prompts, free-form answers, raw provider errors, and unrecognized model names. Results and later corrections are exported separately alongside validated Weft JSONL traces.

Run `npm run test:slice` for the workspace and race suites.

## 2. Fabric uncertain invocation recovery (`@weave/agentfabric`)

An invocation that may have produced effects is never inferred stopped from a missing result. Start records retain canonical effect scopes before execution. An uncertain result (including a failed result write) attempts a validated, journaled uncertain mutation; if that append fails, the settled in-memory entry remains authoritative for the host and recovery treats the interrupted start as uncertain. Neither case permits repeating the invocation id.

- **Pre-start gate:** Before starting a held inspection, assembly, or admitted implementation, the host checks cancellation, grant validity, contract revision, and selected implementation. Cancellation or lost authority before start settles `stopped` without running. Cancellation after execution starts cannot establish non-commit.
- **Faults and shell interruptions:** When an admitted implementation or shell operation throws, rejects, or returns a malformed outcome, declared writes (`create`, `write`, `append`, `delete`) settle `uncertain` and retain the full reservation until `reconcile()`. Read/discover-only operations release immediately. For shell operations, process spawn establishes that execution started; subsequent `timeout`, `cancelled`, or `killed` interruptions with declared writes settle `uncertain` with that reason and retain the reservation. Pre-spawn cancellations and genuine spawn failures settle `stopped` (`spawn_failed`). Host bookkeeping faults after spawn use `execution_fault`, while an initial before-snapshot fault with declared writes conservatively settles `uncertain`. `shell.run@1` uses contract revision `r2` and the `SHELL_FAILURES` vocabulary while remaining backward-readable for stored `r1` records.
- **Recovery and legacy reservations:** Recovery reconstructs cumulative reservations independently of currently installed contracts. Legacy records without saved reservations resolve effects strictly from matching stored admissions (or block the whole operation until reconciled if evidence is missing or ambiguous).
- **Control-plane reconciliation:** Only the trusted host owner calls `reconcile(id, resolution)` with `{ resolution: 'committed', evidence, output }` or `{ resolution: 'not_committed', evidence }` (nonempty evidence, JSON-persistable output). Validated reconciliation persists before releasing reservations; invalid resolutions, unknown ids, active runs, and repeated reconciliations are refused. Lookup reports `unresolved` for uncertainty; durable publication receipts may reconcile committed automatically.
- **CLI generation recovery and re-run:** `createGrantedCliSpawn` records `cli_generation` (`cwd_ref`, bounded `before_snapshot` up to 64 MiB / 10,000 entries, excluding `.git/objects` and `.git/logs`, `null` for `.git` files or exceeded limits) and immutable `pgid` after spawn. On startup and immediately after in-process uncertain termination, the host reconciles `not_committed` automatically only when the saved process group is confirmed gone (`ESRCH`) and the workspace matches `before_snapshot`; changed, alive, unknown, or snapshot-unavailable workspaces remain held (`workspace_changed`, `process_group_alive`, `process_group_unknown`, `snapshot_unavailable`, `check_failed`) and require trusted operator reconciliation (`listUncertainCliGenerations`, `reconcileCliGeneration`, or `examples/cli-generations.ts`). Pending cancellations before preparation mirror preparation's pre-consumption checks and grant consumption order without spawning or retaining holds; recovery failures win over pending cancellation. Re-running a `stopped` CLI generation with a fresh valid grant and matching binding digest automatically reconciles an unreconciled `stopped` attempt as `not_committed`, moves it to `superseded_invocations`, and starts attempt `N + 1` with attempt-scoped Weft record ids (`<emitter>:selected:<id>:attempt-N`).

## 3. Weft record contract (`@weave/weft`)

`@weave/weft` imports nothing in-repo (`checks/import-direction.mjs`) and defines fail-closed trace records (`weft.record@1`), legacy `weave.trace@1` validation/import, redaction, optional SQLite storage (`@weave/weft/sqlite`), and optional OTLP/JSON export/intake (`@weave/weft/otel`, `@weave/weft/intake`). A Weft trace is a non-authoritative projection for inspection, attribution, debugging, and evaluation; replay, recovery, state transitions, grants, and approvals never depend on it, and emission is strictly one-way.

### Envelope and value types

A `weft.record@1` object carries exact keys in order: `schema` (`"weft.record@1"`), `trace_id` (`id`), `record_id` (`id`, unique per trace), `emitter` (`{ kind: "loom" | "gateway" | "fabric" | "external", id }`), `sequence` (strictly increasing `count` per `(trace_id, emitter.id)`), `kind` (`code`), `thread_id` (`id | null`), `parent_id` (`id | null`), `links` (≤ 32 unique `{ rel, record_id }`, no self-links, `rel` in `caused_by | joins | supersedes | cancels | handoff | retry_of`), `evidence` (≤ 64 unique `{ source, ref }`, `source` in `observation | inference_request | invocation | check | external`; `loom` emitters must cite at least one `observation`), and `fields` (closed per kind). Maximum serialized size is 16 KiB. Records carry no wall-clock timestamp; ordering comes from `sequence`, `parent_id`, and `links`.

Value types: `id` (`^[A-Za-z0-9_.:@-]{1,128}$`, screened for credentials), `code` (`^[a-z][a-z0-9_.@:-]{0,63}$`), `count` (non-negative safe integer), `metric` (finite ≥ 0), `ratio` (finite in `[0, 1]`), `flag` (boolean), `digest` (`^sha256:[0-9a-f]{64}$`), and `content` (`{ content_class, digest, ref?, text? }`, where `content_class` is `public | non_sensitive | sensitive | private` and `text` is permitted only under a trace- and class-scoped inline content policy matching its SHA-256 digest and passing the credential screen).

### Record kinds

Closed v1 kinds: `goal.intent` (`thread_id: null`), `thread.transition` (non-null `thread_id`; `joined` requires `joins` link, `superseded` requires `supersedes` link), `cycle.weighed` (bounded ≤ 256 candidates with strict eligibility/disposition/weight rules), `judgment`, `dispatch.decided` (`decision_ref`, `decided_by`, `choice`, `status`, optional `tier`/`dispatch_ref`, `judgments` ≤ 64, `facts` ≤ 64, `rule`, `band`), `route.selected`, `inference.attempt`, `capability.invoked`, `capability.lifecycle`, `action.transition`, `context.assembled`, `budget`, `outcome`, and `error` (codes only, never raw messages/stacks/provider bodies).

### Disclosure, validation, and adapters

- **Disclosure and redaction:** Field classes (`metric`, `reference`, `content`) are given by `FIELD_DISCLOSURE`. `serializeRecord(record, redact, inline?)` runs the mandatory composition-root redactor once, validates the result fail-closed under the same policy, screens for credential markers (`sk-`, `sk_`, `Bearer `, `eyJ`, `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`, `AKIA`, `AIza`, `xoxa-`, `xoxb-`, `xoxp-`, PEM headers), and emits one canonical JSONL line. `validateRecord` rejects in strict priority order: `envelope`, `id`, `sequence`, `kind`, `link`, `evidence`, `content`, `field`.
- **Legacy `weave.trace@1`:** Supported alongside `weft.record@1` via `validateTrace`, `serializeTrace`, and `importTraceLines` without lossy conversion.
- **Emission:** Subsystems emit through an injected `WeftPort` (`{ trace_id, emitter_id, emit }`) with no ambient sink; `createWeftSink` serializes and counts rejections without failing callers. Replay suppresses emission; recovery resumes after loading without re-emitting historical records.
- **SQLite (`@weave/weft/sqlite`) and OTLP (`@weave/weft/otel`, `@weave/weft/intake`):** `openTraceStore` persists version-1 SQLite schema tables (`runs`, `threads`, `spans`, `decisions`, `model_calls`, `tool_calls`, `errors`, `budget_events`) with atomic `BEGIN IMMEDIATE` batches, conflict rejection on differing content, and torn-line handling on `importJsonl`. `exportOtlp` and `createOtlpExporter` map `weft.record@1` batches to deterministic OTLP/JSON spans (using injected `baseTimeUnixNano` and `timer`, never an ambient clock). `mapOtlp`, `intakeOtlp`, and `createOtlpListener` (loopback-only with strict `Host`/`Origin` checks, POST `/v1/traces`, default 1 MiB body limit) ingest OTLP/JSON fail-closed.

## 4. Gauge evaluation contract (`@weave/gauge`)

`@weave/gauge` imports `@weave/weft` and nothing else in-repo (`checks/import-direction.mjs`). Gauge produces versioned, bound, recomputable evaluation evidence (`validate`, `evaluate`, `evaluateInfo`, `compare`, `track`, `costed`); it never promotes, admits, rolls back, or routes.

### Schemas, governance, and recomputation

Value types inherit Weft's `id`, `code`, `count`, `metric`, `ratio`, `flag`, and `digest`, plus `rev` (`^[A-Za-z0-9_.:-]{1,120}@[0-9]{1,9}$`), finite `number`, `interval` (`[lo, hi]`, `lo ≤ hi`), and `governance` (`{ kind: "policy" | "approval", ref }`).

- **`gauge.criteria@1` / `gauge.criteria@2`:** Criteria sets bind a workload, governor, and 1–32 unique measures. `@1` defines deterministic interval `method` (`wilson@1` for rate-only sets or `bootstrap@1` with 2,000 mulberry32-seeded resamples), `aggregates` (`rate | mean | sum | p95`), `better`, `min_effect`, and 0–32 `quality_bar`/`protected` constraints. `@2` defines info-only measures (`rate`, `mean`, `sum`, `p95`, `p50_floor`, `p90_floor`, `ece10`, `auc`) with explicit `empty` values and no method or constraints; nothing may gate, compare, track, cost, attribute, or route on `@2`.
- **`gauge.caseset@1` and `gauge.revision@1`:** Case sets name `tune` and/or `holdout` splits by digest only (holdout digest must differ from tune digest). A criteria set or case set is usable only when recorded by a valid `gauge.revision@1` chain back to `@1` using canonical `recordDigest`, issued by its governor (with evidence on superseding revisions), and respecting single-use `approval` grants (reused approvals fail all conflicting revisions with `approval_reused`).
- **`gauge.result@1` / `gauge.result@2`:** Bind a subject (`implementation | routed_unit | policy | operating_strategy`) to recorded criteria/caseset/split/digest and mode (`replay | trial | live`). Policy subjects cannot be evaluated under criteria or casesets they govern. Holdout results may cite only `held_out_report` evidence. Replay results require `n = 0` on outcome/action/invocation measures. Constraints and verdicts (`meets_bar | misses_bar | insufficient_evidence`, or `info_only` for `@2`) are always recomputed.
- **`gauge.comparison@1`, `gauge.cost@1`, `gauge.preference@1`:** Comparisons bind two distinct results on the same question, recompute MOVER/Newcombe delta intervals (1e-9 tolerance), and derive verdicts in strict order (`insufficient_evidence`, `bar_missed`, `candidate_worse`, `candidate_better`, `no_difference`; zero-width intervals are insufficient). Costs record `trial`, `evaluation`, `review`, and `total` lines (`measured | estimated | unknown`) with `trials - failed_trials` matching the bound result's max `n`; `costed` rejects unknown totals with `cost_unknown`. Preference sets publish `meets_bar` accept-rate intervals for external consumers without granting promotion authority.
- **Rejection order:** `validate` checks and returns the first applicable reason in order: `envelope`, `ref`, `info_only`, `binding`, `governance`, `approval_reused`, `holdout`, `mode`, `measure`, `constraint`, `verdict`, `attribution`, `cost`, `trial_count` (plus `cost_unknown` in `costed`).

### `gauge.attribution@1` and Attribution facts and decision inputs

`gauge.attribution@1` records why one tune-split case failed (`category`: `capability_gap | implementation | routing | orchestration | unattributed`; `basis`: `deterministic | judgment | none`; closed category-specific `signal` for `deterministic`, finite `confidence` for `judgment`, `unattributed` with `basis: none` for abstention). Holdout attributions are forbidden.

## Attribution facts and decision inputs

The failure-attribution types are exported by `@weave/gauge` from `src/types.ts`. An evidence resolver outside Gauge translates serialized host receipts into these normalized facts; Gauge receives immutable validated Weft records and bounded check/search/route/schedule facts, never host objects.

The terms **attribution evidence bundle**, **attribution abstention**, and **judgment request digest** are defined in [GLOSSARY.md](./GLOSSARY.md).

### Facts

`AttributionEvidenceBundle` is the frozen deterministic evidence for one failed case; its `recordDigest` is the identity's `evidence_bundle_digest`. It holds:

- `WeftEvidenceFact`: a `source: weft_trace` citation resolved to an exact `(trace_id, record_id)` and content digest in an immutable snapshot, with its kind, parent, and links.
- `CheckEvidenceFact`: a `source: check` receipt bound to the case, contract and implementation revisions, invocation, check revision, and producing attempt.
- `ObservationEvidenceFact`: a `source: observation` search, route, policy, schedule, or judgment observation with its source revision and digest. A model-authored assertion of an effect violation is not a deterministic check.
- `SearchInventoryFact`: a revision-bound search over the authorized catalogue and compositions; only a complete search can establish a capability gap.
- `RouteInventoryFact`: recorded selection, route table, preferences, terms, policy revisions, candidate eligibility, and comparative check evidence.
- `ScheduleInventoryFact`: scheduler disposition, dependency results, terminal outcome, budget, and supersession state.

`AttributionRevisions` carries injected `classifier_revision`, `rule_revision`, `prompt_revision`, and `model_revision` digests. Classifier and rule revisions always require digests; prompt and model revisions are explicit null only when no judgment is requested.

`AttributionJudgmentRequest` is the exact permitted request sent only after inconclusive deterministic analysis, carrying the permitted evidence view and category definitions (never labels). `AttributionDecisionInput` combines result, case, split, bundle, revisions, and optional frozen request with no ambient clock, entropy, filesystem, network, or provider access.

### Decision output

`AttributionDecision` is one of:

- a deterministic claim: category-specific closed signal, `basis: deterministic`, null confidence, and cited evidence;
- a judgment claim: `basis: judgment`, null signal, finite confidence, and cited evidence;
- an attribution abstention: `category: unattributed`, `basis: none`, null signal, null confidence, and retained diagnostic evidence.

The conceptual category set is `capability | implementation | routing | orchestration | unattributed`. Conceptual `capability` maps to the wire value `capability_gap`; every other value maps identically.

### Pre-judgment identity

Derive `attribution` as `g7:` followed by all 64 lowercase hexadecimal characters of the SHA-256 digest of the UTF-8 canonical JSON object:

```json
{
  "domain": "gauge.attribution-id@1",
  "result": "<result id>",
  "case": "<case id>",
  "evidence_bundle_digest": "<recordDigest of the frozen evidence bundle>",
  "classifier_revision": "<digest>",
  "rule_revision": "<digest>",
  "prompt_revision": "<digest or null>",
  "model_revision": "<digest or null>",
  "judgment_request_digest": "<digest or null>"
}
```

The identity uses only pre-judgment inputs, exactly the fields of `AttributionIdInputs`. The judgment receipt is cited evidence only, excluded from this bundle digest and the identity, including its answer, rationale, latency, and provider ids.

- `evidence_bundle_digest` is `recordDigest` of the frozen, normalized deterministic evidence bundle.
- `judgment_request_digest` is `recordDigest` of the exact permitted judgment request, frozen before dispatch. It is explicit null when no judgment is requested.
- Revision digests are checked with Weft `isDigest`: `sha256:` plus 64 lowercase hex. Classifier and rule revisions always require digests; prompt and model revisions may be explicit null only when no judgment is requested.
- Strip only the `sha256:` prefix from the final `recordDigest` when forming `g7:`. The resulting 67-character id uses only `g7:` and `[0-9a-f]`.
