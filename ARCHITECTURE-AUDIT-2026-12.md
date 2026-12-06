# Agent-Yard architecture and reliability audit — December 2026

## Current architecture

Agent-Yard is a dependency-free Node HTTP service with a browser UI, JSON state,
direct Ollama `/api/tags` and `/api/chat` access, three concurrent role calls,
one coordinator call, bounded follow-up rounds, and approval-gated mission
workspaces. This is a good small-system baseline: the trust boundary is visible,
commands are allowlisted without a shell, paths reject traversal and symlinks,
and writes are atomic.

## Changes implemented

- Transient model failures now retry at most twice after the first attempt.
  Retry is restricted to HTTP 408, 429, 5xx, and network `TypeError`; ordinary
  model/client failures do not loop.
- Retry backoff is cancellation-aware and remains inside the existing per-call
  timeout.
- Identical active mission submissions now return the existing run instead of
  starting duplicate role/coordinator work.
- Runs found active after restart are marked `interrupted` and that state is
  written back to disk, so every restart does not rediscover stale `running`
  state.
- Execution now matches discovery: an endpoint discovered through `/v1/models`
  can run through `/v1/chat/completions` when `/api/chat` returns 404/405.
- Model discovery now gives each dialect probe its own timeout inside a total
  budget, so a hung `/api/tags` route cannot consume the entire budget and hide
  a healthy `/v1/models` endpoint.
- Autonomous development now stops after two consecutive cycles produce the
  same files, test result/output, and reviewer verdict instead of burning every
  configured cycle on duplicate work.
- Role/coordinator results now retain API dialect, attempt count, prompt/output
  tokens, and Ollama total/load/evaluation durations when the endpoint returns
  them. The UI aggregates visible token counts per run.
- Individual model answers are capped at 64,000 UTF-8 bytes before persistence
  or coordinator reuse. Oversized successful responses are permanent safety
  failures and are not retried, preventing fourfold amplification.
- Malformed builder or reviewer JSON fails closed without writing files or
  reporting a false completion. Harmless code fences and surrounding prose are
  tolerated; a reviewer `pass` still cannot turn failing tests into a complete
  run.
- Interrupted missions now expose `POST /api/runs/:id/resume`: only roles that
  did not complete are re-run, completed answers are preserved, and a completed
  or already-running mission is rejected. The UI shows the control only while
  the mission is interrupted.
- Rounds now execute through a bounded in-process worker pool
  (`MAX_CONCURRENT_ROUNDS`, default 3). Excess launches return `queued` without
  making model calls, queued missions can be cancelled before starting, and an
  identical submission queued behind the pool reuses the existing mission.
- A per-endpoint circuit breaker opens after consecutive transport/5xx/timeout
  failures (`CIRCUIT_FAILURES`, `CIRCUIT_COOLDOWN_MS`) and fails calls fast while
  open, so a dead endpoint is not hammered once per role. One success closes it.
- Each mission has a token budget (`MISSION_TOKEN_BUDGET`) and wall-clock budget
  (`MISSION_MAX_SECONDS`). In-flight calls are reserved against the token budget,
  so three parallel roles cannot all slip past the check before their usage is
  recorded. The reason is stored as `budgetStopped`.
- Failure-injection coverage grew to 23 passing tests: transient 503 recovery,
  duplicate active submission, durable restart interruption, and bounded-queue
  admission/cancellation.

## Findings by mission area

### Ollama connectivity and discovery

- Discovery tries `/api/tags`, then `/v1/models`; execution now falls back from
  `/api/chat` to `/v1/chat/completions` on 404/405. Persisting the discovered
  dialect would avoid one failed probe per call and enable dialect-specific
  capability metadata.
- Each discovery route now has a bounded child timeout inside a total budget.
  Persist endpoint health so repeated refreshes can try the last working dialect
  first without permanently suppressing recovery probes.
- Model names are accepted on mission creation without checking the most recent
  discovery result. Cloud tags can disappear between load and launch. Validate
  early for a better error, while still handling runtime removal.
- Endpoint settings cannot carry headers or secret references. Do not add raw
  API keys to `settings.json`; use environment/secret-reference configuration.

### Local versus cloud selection

- The UI shows model name and parameter size but no locality, capability,
  context, price/credit class, latency, or health data.
- Ollama tags alone do not provide a reliable local/cloud bit. Use an explicit
  operator policy (`local`, `cloud`, `auto`) and optional model metadata rather
  than inferring from `:cloud` forever.
- Selection should consider role: coding model for Builder, long-context model
  for Coordinator, and inexpensive/fast model for repetitive verification.
- A fallback must be explicit per role and logged. Silent model substitution
  makes benchmarks and reproducibility meaningless.

### Scheduling and prioritization

- Every accepted mission starts immediately. There is no global concurrency
  ceiling, queue, priority, fairness, or per-endpoint rate limit. Several browser
  clients can create an unbounded number of four-call rounds.
- Add a persisted queue with `priority`, `not_before`, `deadline`, `attempt`, and
  lease fields. A fixed worker pool should claim jobs atomically.
- Separate mission state from execution attempt state. Retrying one failed role
  should not duplicate successful roles or consume another whole round.
- Backpressure should return queue position and an estimated start category,
  never a fabricated completion time.

### Context-window management and token efficiency

- Follow-up prompts embed the prior coordinator summary, which is bounded, but
  coordinator prompts include all role answers without a token budget.
- Autonomous development includes up to 20 files × 8,000 characters plus full
  history on every cycle. This can grow rapidly and repeatedly resend unchanged
  context.
- Add a tokenizer-independent byte/character hard cap immediately, then model-
  specific token estimation where metadata exists. The first layer now limits
  each model answer to 64,000 UTF-8 bytes; the next layer should budget the full
  coordinator input against model context metadata.
- Store content hashes and send changed files plus targeted excerpts. Summarize
  old attempts into stable decisions, failed hypotheses, and test evidence.
- Reserve output tokens for the coordinator and reject a launch whose input
  already consumes the configured safety margin.

### Persistent task state and recovery

- `runs.json` is atomic and write-serialized. Active runs are now durably marked
  interrupted after restart.
- There is no resumable execution checkpoint. Role answers are persisted, but
  restart recovery cannot continue only unfinished roles.
- Workspace approval tickets are memory-only and intentionally expire on
  restart. That is safe, but visibility should distinguish `expired` from never
  proposed by replaying the audit log into read-only historical ticket records.
- A recoverable design should persist a state machine event before each external
  call and its result after completion. On restart, reconcile `started` without
  `finished` as `unknown outcome`; do not blindly replay non-idempotent tools.

### Automatic failure recovery

- Transient chat calls now have bounded retry. Recovery does not yet honor
  `Retry-After`, endpoint health, or circuit breaking.
- Add per-endpoint failure counters and open a short circuit after repeated
  transport/5xx failures. Queued work remains queued; operator-visible state
  explains the pause.
- JSON-only autonomous Builder/Reviewer output has one parse chance. Repair
  locally when fencing or leading prose is harmless; otherwise make one explicit
  schema-correction request and retain the invalid response for diagnosis.
- Never retry permanent 4xx, unsafe workspace actions, or reviewer rejection as
  infrastructure failures.

### Runaway detection

- Calls have 20–600 second timeouts, missions have at most four rounds, and
  autonomous development has at most five cycles. These are useful hard bounds.
- There is no mission wall-clock budget, cumulative token/output budget, maximum
  repeated failure signature, or no-progress detector.
- Progress now requires changed file content, test outcome/output, or reviewer
  result between consecutive autonomous cycles. Persist the signature with the
  execution checkpoint so the same guard survives a service restart.
- Record abort reason separately as timeout, user cancellation, budget, duplicate,
  circuit open, or no progress.

### Duplicate work prevention

- Active duplicate launch prevention is implemented for task, preset,
  coordinator model, and role-model assignments.
- The current comparison is process-local and does not dedupe after completion.
  Add an optional client idempotency key persisted with the run for robust retry
  across reconnects and restarts.
- Semantic dedupe of different prose is risky. Offer a warning based on a stable
  normalized hash or embedding, but require a user choice before reusing an old
  result.

### Coordinator reliability

- Coordinator synthesis proceeds even when a role errors, and final status
  becomes partial. This is preferable to discarding completed evidence.
- Coordinator prompt should include structured role status and require explicit
  separation of consensus, disagreement, missing role evidence, and next test.
- A coordinator error currently leaves role answers available; add a dedicated
  `retry synthesis` operation that does not rerun roles.
- Do not let coordinator text overwrite factual execution/test state. Machine
  state and narrative remain separate fields.

### Long-running autonomous operation

- In-process detached promises are acceptable for a prototype but not a durable
  daemon. A crash loses controllers and leases.
- Move execution into a persisted worker loop with claim lease, heartbeat,
  cancellation flag, and recovery scan. Keep the HTTP process stateless enough
  to restart independently.
- Approval-gated writes and commands are a strong default. The current
  `autonomous` coding path bypasses human approval by calling `decide(..., true)`
  internally; the UI and README must make this security distinction prominent.
- Container or OS-account isolation is still required before running untrusted
  generated code.

### Progress visibility

- Current progress counts terminal role/coordinator states and autonomous
  entries, but retries and queueing are invisible.
- Add timestamps for queued, started, first-token, attempt, retry, and completed;
  expose current endpoint/model and last durable checkpoint.
- Stream or poll append-only events instead of repeatedly transferring complete
  growing answers. Keep the final run snapshot for simple clients.
- Token counts and model durations returned by Ollama/OpenAI-compatible APIs are
  now retained per call and token counts are aggregated in the UI. Add
  time-to-first-token after streaming support is introduced.

### Model benchmarking

- A useful benchmark suite needs fixed prompts, expected properties, warm/cold
  distinction, repetitions, failure counts, and output-quality scoring.
- Record model digest/tag, endpoint, context size, options, prompt hash, input and
  output tokens, time to first token (streaming), total latency, and tokens/s.
- Cover role-specific workloads: plan completeness, small-code patch validity,
  test-failure diagnosis, JSON-schema compliance, long-context retrieval, and
  coordinator contradiction handling.
- Never compare one warm local run against one cold cloud run. Publish sample
  count and distribution (median/P95), not only the fastest observation.

## Recommended implementation order

1. Persist an execution-event log and fixed-size worker queue with leases.
2. Add per-role checkpoints, retry-synthesis, and resume-only-unfinished-role.
3. Enforce global/per-endpoint concurrency and mission token/wall-clock budgets.
4. Persist the working API dialect to avoid a repeated 404 probe and expose it
   in run telemetry.
5. Add idempotency keys and retry/circuit telemetry to the UI.
6. Add context hashing/delta selection and stable no-progress detection.
7. Build the reproducible benchmark harness from captured model telemetry.

## Verification

```bash
npm test
```

Expected: 23 tests pass, including cancellation, history clearing during active
work, duplicate active submission, transient 503 recovery, restart persistence,
model discovery/chat fallback (including a hung primary route), autonomous
no-progress termination, oversized-answer containment, path
isolation, resume-only-unfinished-roles, and command allowlisting.
