# Serialized write-path contract

This document records the local write-admission contract for a successful serialized
commit. It describes the response boundary and the two derived delivery lanes;
it does not change the V1 JSON envelope, the Tag event format, the Queue
contract, or the global-completeness safe-lane fence.

For caller-facing result meanings and repair actions, see the [result and
repair matrix](architecture.md#result-and-repair-matrix). Caller reconciliation
patterns are in [Commit reconciliation and safe retry](executor-facade.md#commit-reconciliation-and-safe-retry).

## V1 request identity and resend boundary

Serialized DCB V1 does not identify one commit across HTTP requests. With no
consistency expectations, the commit is unconditional. When expectations are
supplied, only listed tag heads are checked, and every supplied reservation
must succeed before any Tag append. Omitted tags are not head-checked. A
reservation conflict aborts the whole commit before an accepted Tag append.
Sending the same JSON again starts a new operation; the runtime creates event
ids and captures a write timestamp for each request. V1 has no server-side
idempotency key for the serialized commit.

The validator accepts the public V1 members `version`, `eventCandidates`, and
`consistencyTags` before any internal attempt identity is created. It keeps
the current unknown-field behavior recorded in the rolling-update wire rule
below: a member the validator does not read is not a commit identity. The V1
adapter sends payload, event payload name, tags, and consistency expectations.
It does not send an authoring event id. For a non-empty request, the runtime then
creates the internal attempt identity, creates an event id for each candidate,
and captures one write timestamp for that request. The timestamp is the
request's millisecond spelling. Two request boundaries can share that
millisecond. Sending the same JSON again creates new identities. It does not
return the first response.

The Tag authority can recognize an exact replay of the same internal append,
including the same attempt, event id, sortable id, payload, event type,
provenance, and timestamp. It returns the stored duplicate result for that
append. The receipt row is stored for that attempt and epoch. A new HTTP
request does not reuse the attempt or event id, so the receipt is not a
caller-visible serialized-commit receipt, does not return the first HTTP
response, and is not a server-side idempotency key for the serialized commit.

Consistency reservations are acquired only for supplied `consistencyTags`
entries. With no entries, the commit acquires no reservation and is
unconditional. When entries are supplied, every reservation must succeed
before allocation or any Tag append. A conflict on one listed tag aborts the
whole request before an accepted Tag append, including an append to a tag
omitted from `consistencyTags`. That refusal is HTTP 400 `consistency_conflict`.
Omitted tags are not head-checked; they are also not appended when a supplied
reservation fails. After dispatch, a timeout, HTTP 504, or network or
transport failure, including loss of the response, is not proof that the
commit succeeded or failed. The commit may or may not have been applied. Do
not blindly resend it.

The reservation window is 30 seconds (`packages/dcb-runtime/src/tag/types.ts:1`).
An original assert-empty (`lastSortableUniqueId: ""`) or expected-head
condition protects only while that reservation remains active, or once a write
advances the checked head. If the request remains in flight, the checked head
is still current, and the reservation expires, another request can reserve
that head, append, and remove its reservation. The original can then resume
with a later sortable id and append. The expected head is enforced only for a
currently active matching reservation. The sortable id must be later than the
current head. Epoch, fence, and event-identity checks still apply. An original
expectation is not a durable fence for an indefinitely in-flight request, and
it cannot alone authorize a replacement after an unknown outcome. Require
conclusive settlement of the original request, or a durable application or
gateway single-flight claim acquired before the first dispatch and retained
through settlement and reconciliation.

After every supplied reservation has succeeded, a multi-tag append is still
best effort. Zero or more Tags can commit while others do not. Reconcile
every affected authoritative tag after an unknown or partial result. A failed
best-effort reservation cancellation emits a bounded `reservation_cancel`
warning with service and attempt identifiers, aggregate counts, non-2xx
statuses, and hashed tag identifiers; the warning does not change the primary
result or cleanup semantics.

## Conditional commit v1 request identity

Conditional commit v1 is `POST /api/sekiban/serialized/conditional-commit`. The body is one versioned request: `version`, `idempotencyKey`, and one `eventCandidate` with one tag. Prepare that request once and hold the prepared value. Dispatch sends that same object. A retryable in-doubt result is an explicit resend of the held value. There is no automatic retry and no fallback to V1 commit.

An existing receipt for the key is resolved first: the same operation returns 200 with the stored result; a different operation returns 409; a receipt contradiction returns 500 and is fixed with compensating events. A Tag with an import marker and no receipt returns 501 Unsupported. Only when there is no receipt and no import marker is the bootstrap coordinator consulted: `PLANNED`, `IMPORTING`, and `VERIFYING` return retryable 503 (resend the same held prepared value); `READY`, `FAILED`, or other unsupported states return 501. Only then does the server write the Tag event, membership, outbox obligation, and receipt before it returns a winner. Downstream delivery reuses the ordinary outbox, direct doorbell, and Queue paths. Fixed D1 and omitted-provider PostgreSQL accept the route. Cosmos and a custom provider return Unsupported. The key scope is `(serviceId, tag, normalizedKey)`. The same key on another tag is independent. HTTP 200 and 409 reveal key existence, so use a high-entropy key. External side effects and multi-tag atomicity are not promised.

| Result | Action |
| --- | --- |
| Appended 201 | Keep the receipt. Do not submit a replacement. |
| AlreadyCommittedSameOperation 200 | Treat the original operation as complete. |
| KeyReuseConflict 409 | Stop. Do not reuse that key with a different payload. |
| Unsupported 501 | Stop, or select a supported deployment. Never fall back to V1. |
| conditional_commit_in_doubt 503 | Resend only the same held prepared value. |
| conditional_commit_committed_state_corrupt 500 | Stop writes, investigate, and append a new ordinary compensating event. |

A detectable durable contradiction returns HTTP 500 `conditional_commit_committed_state_corrupt`. Correct it with an ordinary compensating event:

1. Stop replaying the conditional request.
2. Capture the receipt, event, membership, outbox, and downstream discrepancy without exposing the key or payload.
3. Determine the intended business state.
4. Append a new ordinary compensating event with an explicit causal link.
5. Allow the normal outbox and projection paths to converge.
6. Verify both Tag and global views before closing the incident.

## Durable acceptance and derived work

For an accepted append, the Tag Durable Object commits the event, its outbox
obligation, and the local receipt in the same durable mutation. A composition
without a configured global-completeness store keeps the earlier local-append
path: no registration probe, wait, or refusal is introduced. The only
pre-append exception for a composition that does configure that store is the
new-partition registration described below; once that bounded authority check
succeeds, all derived delivery work starts only after the local durable
mutation. The commit response is therefore an acknowledgement of durable
acceptance, not proof that every downstream view is already visible.

The existing direct unsafe doorbell is split into a receiver RING and an
asynchronous receiver APPLY. The Tag Durable Object still starts the handoff
only after the event, outbox obligation, and local receipt are durable. The
receiver first persists the exact immutable envelope in
`serialized_dcb_g65_direct_rings` and returns a ring result under the named
`G65_DIRECT_RING_BUDGET_MS = 100` constant. The receiver then reads those
retained bytes in its own execution context and runs the existing
`processDownstreamDoorbell`/idempotent unsafe-view apply through `waitUntil`.
The ring ledger records ring start/finish/outcome and apply start/finish/outcome
for the stable service/event/SUID/attempt identity. The commit path never
awaits the receiver's D1 unsafe apply. If the ring throws or its budget expires,
the response remains a durable acceptance and the unchanged Queue fallback is
retained; the derived ring outcome is degraded/unknown rather than a commit
failure. The Queue continues to own durable global admission, ordering,
retries, and DLQ recovery, and later Queue delivery is a no-op for an already
applied identity.

The write-admission APPLY ledger is intentionally narrower than the shared delivery
disposition. `processDownstreamDoorbell` runs independent-unsafe views before
the global-completeness gate; a later `BLOCK`/`UNSETTLED` coverage result,
detector result, or other full-core failure remains fail-closed for the
ordinary/safe lane and remains visible in `DeliveryCoreResult.failures`, but
does not turn an already `applied` or `duplicate-race` unsafe view into a
failed direct APPLY. The receiver records selected unsafe-view statuses in the
RING/APPLY ledger and records each full-core failure with its phase, class,
view identity, and error text. This preserves the Queue fallback and global-completeness
fence while making direct-writer evidence truthful.

The same source envelope is also admitted through the shared
`D1EventStore.recordDelivery(..., "fast")` path before the response when the
normal D1 binding is available. This attempt has the same 300 ms derived-write
budget. The internal Tag-to-commit response carries
`x-sdt-global-admission` with `admitted`, `not-admitted`, or `unknown`; the V1
JSON body is unchanged. A failed or timed-out admission does not remove the
outbox or Queue fallback. Later Queue delivery is idempotent for the exact
identity and rejects a conflicting payload rather than creating a second global
event.

The two derived attempts are response-bounded, not a platform guarantee that
D1 or a receiver is healthy. Their status is diagnostic/operational state. The
durable event and outbox remain the recovery authority, so a crash after the
response or a partial downstream fan-out is recovered by the existing Queue
path and existing idempotent delivery logic.

Source-partition discoverability has one explicit first-write carve-out. Only
when a composition has a configured global-completeness store, and only before
the first durable append on a brand-new `(serviceId, tag)` partition, the Tag
Durable Object runs `registerSourcePartition` under the same documented 300 ms
derived-write budget. This is the only derived write allowed to gate a commit
response, because the global-completeness domain cannot safely certify a source it
has never been told about. If that configured-store registration fails, throws,
or hangs, the append returns HTTP 503 with code
`partition_registration_unavailable` and `retryable: true`; no Tag event,
outbox obligation, or local receipt is written, and the caller must retry. It
is never represented as the 504 `unknown_outcome` admission result. A missing
D1 binding or a D1 binding without the global-array schema is explicitly
unconfigured and therefore does not enter this refusal path.

After the local durable registration marker is established, every later append
on that partition treats registration as an idempotent no-op and never awaits or
consults D1 for that fact. Therefore a registered-tag commit succeeds even when
the runtime D1 binding is entirely unavailable; its durable local response has
the unchanged V1 body and reports `x-sdt-global-admission: not-admitted` when
the bounded shared admission attempt cannot run. The existing outbox obligation
and Queue remain the recovery path, and Queue delivery later advances the
registered partition's obligation sequence through the shared
`recordDelivery` transaction. Global completeness still requires the global source registry,
membership, receipt, and completeness proof; this carve-out does not weaken or
substitute that fence.

## Ordering and safety invariants

The required order is:

1. for a configured global-completeness store and a brand-new partition only,
   bounded source registration before the first durable append; refusal writes
   no local event; an unconfigured composition follows the ordinary local
   append path;
2. durable Tag event, outbox obligation, and local receipt;
3. bounded durable receiver ring (100 ms) for the direct unsafe lane, with the
   receiver's D1 APPLY scheduled asynchronously, plus the existing bounded
   shared D1 admission attempt for an accepted append;
4. the Queue drain is started before the handler returns, but its send,
   acknowledgement, retry, and DLQ work is not awaited by the response;
5. commit response;
6. later Queue acknowledgement/retry remains the recovery path.

With `AUTO_DRAIN_OUTBOX` set to `"true"`, a claim stamps `enqueued_at` once
and sets `next_attempt_at` to the current time plus `min(60s, 1s + age since
that stamp)`. On-time reclaim waits 1s, 2s, 4s, 8s, and then doubles until
the wait reaches the 60s cap. `directDeliveryBeforeResponse` and `globalAdmissionBeforeResponse` claim
due rows and pass every claimed row into `startAutoDrainBeforeResponse`.
`skipDirect` is true only when direct delivery already attempted the
doorbell, so a row claimed only by admission still attempts the doorbell when
that binding is configured. `OutboxDrain` passes `force: true`. A send throw
sets `attempt_count` with `CASE WHEN last_error IS NULL THEN 1 ELSE
attempt_count + 1 END`. The row becomes `poison` at count 3. That failure
retry waits a flat 1s. Claims and successful sends do not change
`attempt_count`. The alarm ignores pending outbox dues unless auto-drain is
exactly `"true"` **and** a usable delivery transport is present: a
`DOWNSTREAM_QUEUE` binding, or a ready direct doorbell plus
`DOWNSTREAM_DOORBELL` (#343, #348). Drain-off or transport-less deployments
keep obligations durable and scannable but do not re-arm from those dues.
After transport is restored, idle obligations resume on the next write/re-arm
or an explicit drain. When a Queue binding is present but the direct doorbell
is fail-fast or misconfigured, alarm auto-drain degrades to Queue-only
(claim + send) instead of throwing before claim and hot-rearming past dues.

Operator `POST /tags/.../fence/clear-orphan` clears a locally-unwritten
`partial_write` fence (no local events, no repair scope, exact epoch) only when
the body sets `confirmedNoSiblingCommit: true`. Age (`installedAt`) is
metadata only; alarms never expire fences.

The direct unsafe lane never advances a safe checkpoint. Global-completeness
coverage and the SAFE fence remain unchanged: a missing or unproven source
partition cannot be certified merely because a direct unsafe view was applied.
`lastSuid`/upsert idempotence means a duplicate direct/Queue delivery is a
no-op and a later lower SUID cannot regress a materialized row.

## Caller-visible admission outcome and ownership boundary

The meeting-room public command route exposes the actual derived-admission
outcome in the additive `x-sdt-global-admission` response header. Its values
are `admitted`, `not-admitted`, or `unknown`; the V1 JSON body is unchanged and
does not treat the header as a durable commit acknowledgement. The header is
propagated by the V1 adapter from the runtime response, so healthy and
runtime-D1-unavailable cohorts can record the outcome without inventing it from
an authored event timestamp.

The Durable Object scope write-path boundary is explicit: the shared serialized runtime owns
the durable Tag event, local outbox/receipt, bounded derived attempts, Queue
handoff, and V1-compatible status/header; the meeting-room sample owns only
the public command facade, header propagation, and its domain/UI mapping.
Cloudflare D1/Queue delivery timing and provider retry/DLQ behavior remain
operational observations, not promises authored by the sample facade.

All admission ledger timestamps use `Date.now()` epoch milliseconds captured at
the actual attempt boundary. `received_at` in
`serialized_dcb_global_receipts` and `Timestamp` in `dcb_events` are
authored/arrival fields, not completion observations, and are not used as
global-visibility timing.

## Required failure classes and test evidence

The local guard and focused test cover these classes:

- a never-resolving receiver ring cannot hold the response beyond the 100 ms
  ring budget; the legacy non-ring direct seam retains the 300 ms derived-write
  bound plus ordinary scheduling tolerance;
- the receiver ring returns while a held D1 unsafe APPLY remains incomplete;
- replacing the receiver's waitUntil APPLY with an awaited APPLY is red;
- omission of the synchronous admission attempt is red;
- restoring an unbounded direct wait is red;
- gating the response on a hanging D1 admission is red;
- attempting derived work before durable event/outbox/receipt is red;
- direct-first and Queue-first delivery admit one identity once, while a
  conflicting replay is rejected;
- the existing six durable-hop mutants remain separate, unchanged, and green.

The response-independence decision is a durable-acceptance contract chosen by
this contract. It is not a claim that D1, the receiver, or the platform will always
finish within the budget. Crash, duplicate, partial-fanout, D1-outage, and
sustained-write cases must retain the durable outbox/Queue recovery path and
must not weaken ordering, reservation/fence, or global-completeness proof obligations.

## Running the completeness proof without cron

The Cloudflare `scheduled` handler stabilizes downstream delivery, runs the
incremental-with-fallback completeness tick, then polls live projections. If a scan ran, it
invokes the configured pre-poll safe-lane hook first. Cron is optional.
Workers for Platforms and other dispatch-namespace hosts without cron must
drive these duties themselves: stabilize delivery, call
`runGlobalCompletenessTick(env)` from `@sekiban/dcb-runtime/cloudflare`,
and run live-projection/safe-lane work as needed. Use the deployment's
configured service identity with the pipeline `D1` and `TAG` bindings.

Do not call `scheduled()` once per Queue batch. That handler stabilizes
delivery, runs the tick, reads health, and polls live projections. A retry
storm repeats that D1 and CPU cost. Call `runGlobalCompletenessTick` on a
bounded timer, and gate delivery with `coverageForObligation`.

Tags that appear after the retained cursor stay BLOCK until the audit
finishes. A consumer with `max_retries` of 3 can dead-letter that new
traffic. `coverageForObligation` can keep an already proven obligation
SETTLED during the incomplete audit. `coverage()` does not.

Apply pipeline-D1 migrations `0023_completeness_tick_lease.sql` and
`0024_completeness_incremental.sql` in that order **before** upgrading. A
skipped tick (`ran: false`), including missing lease storage, a
peer holder, cooldown, or rejected publication, is not a `FULL` result.
Neither it nor `INCREMENTAL`/`INCOMPLETE` grants an unbounded live poll: the
scheduled path reloads the retained proven frontier, or uses `null` if none
has ever been proved. An unfinished audit cannot publish HEALTHY.

The first tick after migration performs a full audit and writes cursor v2.
Later eligible ticks overlap the retained bound by one obligation, verify its
event id and digest, and read only new suffix obligations. Cursor presence is
not resume authority: FAILED, UNKNOWN, detector failure, malformed provenance,
and contradiction BLOCK explicitly clear `resume_eligible` and the usable
cursor while retaining the independent, union-only expected tag domain.
Suffix-only BLOCK may retry incrementally from the last proved prefix.

`last_proof_refresh_at` drives ordinary STALE (five-minute default read
window). `last_full_scan_at` is the physical/resumable audit start, not its
completion time. The one-hour soft window rotates source contact; after the
24-hour hard window, reads report `audit_overdue` and cannot report SETTLED.
Full work is partition-bounded and resumes from a ledger. Evidence older than
24 hours expires and restarts; a tenant whose audit can never finish inside
that window remains `INCOMPLETE`/`audit_overdue` until capacity or partition
shape is corrected.

This is still explicit host drive. WfP/no-cron hosts must continue to call
`runGlobalCompletenessTick`; there is no DownstreamAdapter automatic tick.
The legacy `reconcile()` API stays physical-full-only.

## Duplicate activation guarantee and rolling updates

### Duplicate activation guarantee

Durable persistence arbitrates all authoritative state changes. Tag append,
reservation, allocator, bootstrap, outbox acknowledgement, and checkpoint
writes happen only after their storage transaction re-validates the relevant
head/version/epoch/token or expected predecessor. Derived D1 writes use
conflict-safe identity keys and exact readback.

### Platform basis and limit

The [Global uniqueness](https://developers.cloudflare.com/durable-objects/platform/known-issues/#global-uniqueness)
section of the platform known-issues documentation is the basis for this
boundary. Uniqueness is enforced at event start and storage access, while an
event that never touches storage, or finishes after its last storage access,
can complete on a replaced instance. Rolling updates allow old and new code to
coexist temporarily.

### Audit table

| audited path | classification | public conclusion |
| --- | --- | --- |
| Tag append, reservation, allocator, bootstrap lifecycle, outbox acknowledgement, and projection checkpoint | safe by construction | Durable transactions re-validate the relevant facts before authoritative writes. |
| Read workers, TagState, projections, and CommitWorker recovery | caller-revalidated | Derived or recovered results are checked against durable source facts before use. |
| D1 delivery and identity rows | safe by construction | Conflict-safe writes and exact identity readback make retries idempotent; SUID/lineage conflicts remain incidents. |
| sample Bootstrap `/safe-lane/schedule` request | transaction-safe | Alarm state and the alarm are recorded together. |
| sample Bootstrap alarm | durable-state-first, derived/retryable, with cron recovery | Durable pending state is consumed before the safe-lane kick; missed or failed derived work is recoverable. |
| `safeLaneKickSchedulers` | advisory single-isolate coalescing only | Process-local coalescing is not authoritative scheduling state. |
| malformed Queue message | platform transport disposition, not business authority | Validation logs the disposition and calls `queued.retry()` before store initialization. |
| valid Queue message | caller-revalidated and derived | Ingress is observed, Bootstrap admission runs, delivery is processed, and the final disposition is `ack` or `retry`. |
| Worker/DO activation observations | observation-only | They emit `storageWrites: 0`, `usedForControl: false`, and do not influence public responses. |
| handlers that finish before storage or after their last storage access | platform-limited | They are not authoritative business writes or public state guarantees. |

### Rolling-update wire rule

Request identity across separate HTTP calls is specified in [V1 request
identity and resend boundary](#v1-request-identity-and-resend-boundary). The
versioned input surfaces are the public commit request envelope and
internal downstream Queue message, both currently version 1. Preserve their
required members and current unknown-field behavior; an incompatible change
requires a new envelope/message version. Current public responses are
unversioned exact shapes: preserve their status, content type, keys, and
semantics. An incompatible response change requires a separately versioned
endpoint or response envelope. State and projector version values are not wire
versions. Internal Worker-to-Durable-Object request and response surfaces
(CommitWorker to Tag `/acquire` and `/append`, CommitWorker to Allocator
`/allocate` and `/attempts/:id`, ReadWorker to TagState `/read`, TagState to
Tag source reads, and Outbox to Tag internal routes) are currently unversioned.
During rolling updates, preserve their methods, paths, required request
members, accepted omissions and unknown-field behavior, response statuses,
content types, required members, and semantics in both directions between old
and new callers and callees. An incompatible internal change requires a
parallel versioned endpoint or envelope and a staged overlap in which both
generations remain mutually consumable until the old generation is retired.
