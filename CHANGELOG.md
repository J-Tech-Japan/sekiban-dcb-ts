# Changelog

## Unreleased

## @sekiban/dcb-domain 0.3.5 (matched release)

Matched `@sekiban/dcb-{core,domain,client,runtime}@0.3.5` with helper/creator
`0.2.5` (release candidates until the separate maintainer publish).

### @sekiban/dcb-core 0.3.5

- Matched-set republish with no intended public API change.

### @sekiban/dcb-domain 0.3.5

- Matched-set republish with no intended public API change. Pins
  `@sekiban/dcb-core` to the exact matched `0.3.5` release.

### @sekiban/dcb-client 0.3.5

- Matched-set republish with no intended public API change. Pins
  `@sekiban/dcb-core` and `@sekiban/dcb-domain` to the exact matched `0.3.5`
  release.

### @sekiban/dcb-runtime 0.3.5

- Default-bound `scheduled()` live-projection poll to 4 behind jobs and
  stabilize to 32 incomplete pending rows, with durable round-robin resume.
  Shared suffix reads, batched D1/Postgres arrival loads, service-head
  frontier lookup, keyed pending revalidation, and settled pending delete
  after late resolution. Residual request cost remains; this is not a
  1,000-request SLA (#381 / SDT-G178). Apply
  `0025_scheduled_tick_cursors.sql` before upgrading.

### @sekiban/dcb-cloudflare 0.2.5

- Helper republish pinning `@sekiban/dcb-runtime` to the exact matched `0.3.5`
  release.

### @sekiban/create-dcb 0.2.5

- Creator republish. Generated project pins the matched `0.3.5` set and permits
  `@sekiban/dcb-cloudflare` from `^0.2.5`.

## @sekiban/dcb-domain 0.3.4 (matched release)

Matched `@sekiban/dcb-{core,domain,client,runtime}@0.3.4` with helper/creator
`0.2.4` (release candidates until the separate maintainer publish).

### @sekiban/dcb-core 0.3.4

- Matched-set republish with no intended public API change.

### @sekiban/dcb-domain 0.3.4

- Matched-set republish with no intended public API change. Pins
  `@sekiban/dcb-core` to the exact matched `0.3.4` release.

### @sekiban/dcb-client 0.3.4

- Matched-set republish with no intended public API change. Pins
  `@sekiban/dcb-core` and `@sekiban/dcb-domain` to the exact matched `0.3.4`
  release.

### @sekiban/dcb-runtime 0.3.4

- `handleDownstreamQueue` short-circuits the rest of a batch after a Worker
  per-invocation API-request budget error (returned `failures` or empty-catch
  throw), calling per-message `retry()` without further delivery attempts.
  Empty-catch logs `errorClass` + `correlationId` and omits error text (#380 /
  SDT-G176).

### @sekiban/dcb-cloudflare 0.2.4

- Helper republish pinning `@sekiban/dcb-runtime` to the exact matched `0.3.4`
  release.

### @sekiban/create-dcb 0.2.4

- Creator republish. Generated project pins the matched `0.3.4` set and permits
  `@sekiban/dcb-cloudflare` from `^0.2.4`.

## @sekiban/dcb-domain 0.3.3 (matched release)

Matched `@sekiban/dcb-{core,domain,client,runtime}@0.3.3` with helper/creator
`0.2.3`. Folded post-prepare landings G170–G175 into this publish.

### @sekiban/dcb-core 0.3.3

- Matched-set republish with no intended public API change.

### @sekiban/dcb-domain 0.3.3

- Matched-set republish with no intended public API change. Pins
  `@sekiban/dcb-core` to the exact matched `0.3.3` release.

### @sekiban/dcb-client 0.3.3

- Matched-set republish with no intended public API change. Pins
  `@sekiban/dcb-core` and `@sekiban/dcb-domain` to the exact matched `0.3.3`
  release.
- Classify `repair_fence_held` as `rejected` (no automatic retry).

### @sekiban/dcb-runtime 0.3.3

- Full-audit suffix/HEALTHY finish publishes health and deletes the full-audit
  ledger in one D1 batch (DELETE guarded on the landed health row). After that
  success, tag-state writes are best-effort and cannot clear the cursor (#377,
  follow-up to #375). Reseals G74 surface for the new private finish helpers.
- Full-audit finish callers `return await this.finishFullAudit(...)` so
  finish-time `ProofContradiction` enters `handleExtendedScanError` instead of
  rejecting the tick raw (#375, follow-up to #364).
- Tag fences record optional `installedAt`. Operator `POST /fence/clear-orphan`
  clears a locally-unwritten `partial_write` fence only with exact epoch,
  `confirmedNoSiblingCommit: true`, and no local events or repair scope. No
  alarm or env TTL auto-clear (#373, follow-up to #351). Reseal the G74
  release surface for the `TagFence.installedAt` field.
- When `DOWNSTREAM_QUEUE` is bound, alarm auto-drain degrades to Queue-only if
  the direct doorbell is fail-fast or misconfigured, so past-due obligations
  still claim and send instead of hot-rearming (#371, follow-up to #348).
- Pending Tag outbox obligations arm the DO alarm (and wake alarm auto-drain)
  only when `AUTO_DRAIN_OUTBOX=true` and a usable Queue or ready doorbell
  transport is present. Drain-on without transport stays idle like drain-off
  (#348, follow-up to #343). Reseal the G74 release surface for the new
  private Tag DO helper.
- When any durable Tag fence is held, append and consistency acquire reject with
  `409 repair_fence_held`. A zero-commit command whose every pending tag already
  failed that way does not install another `partial_write` fence or return
  `partial_write`. True multi-tag partials still fence per attempt. Clearing a
  fence remains an operator/repair action (#351).
- A finished full audit publishes `BLOCK` with `block_class=suffix` and keeps
  the completeness cursor only when both gates hold. Either the ledger
  scanner version equals the marked below-bound version, or the scan is the
  single-call physical full. The health row still has retained authority.
  The audit must have checked receipts at or below that bound. Unmarked
  ledgers still clear the cursor as a contradiction. A marked ledger without
  retained authority does the same. A missing receipt at or below the
  retained bound still clears the cursor.
- With `AUTO_DRAIN_OUTBOX=true`, a Tag outbox claim stamps `enqueued_at` once
  and sets `next_attempt_at` to now plus `min(60s, 1s + age since that
  stamp)`. On-time reclaim waits 1s, then 2s, 4s, 8s, and doubles until
  the wait reaches the 60s cap.
  Append paths claim due rows and pass them to the drain. Send failures
  alone increase `attempt_count`. A null `last_error` sets that count to 1
  on the first failure, and the third failure poisons the row. The failure
  retry waits a flat 1s. `OutboxDrain` still claims with `force: true`.
  Pending outbox rows do not arm the alarm when auto-drain is off (#343,
  follow-up to #358).
- Keep `coverageForObligation` SETTLED for an obligation inside the retained
  v2 cursor while health is `STALE` with `full_audit_incomplete`, the
  in-flight ledger scanner version is marked `+below-bound-v1`, and both
  the hard-audit age and the five-minute freshness window still hold.
  `coverage()` stays BLOCK until the audit finishes HEALTHY. A missing
  receipt, or a changed event id or digest, at or below that bound revokes
  the cursor before the ledger advances. `runGlobalCompletenessTick` accepts
  optional `contactBudget` and `fullAuditPartitionBudget` (defaults 16 and
  16). Call that tick on a bounded timer. Do not drive `scheduled()` once
  per Queue batch. New tags outside the cursor stay BLOCK until the audit
  completes.
- Pins `@sekiban/dcb-core` to the exact matched `0.3.3` release.

### @sekiban/dcb-cloudflare 0.2.3

- Matched helper republish with no intended public API change. Depends on
  `@sekiban/dcb-runtime` `0.3.3` exactly.

### @sekiban/create-dcb 0.2.3

- Generated starters pin the matched set at `0.3.3` and permit
  `@sekiban/dcb-cloudflare` from `^0.2.3`.

### Migration from matched 0.3.2 and helper/creator 0.2.2

- **No new migrations.** Completeness/outbox behavior from G166–G175 ships in
  this matched set without additional pipeline-D1 schema steps beyond `0023`
  and `0024` already required by `0.3.2`.
- **Helper / creator:** bump compositions to helper `0.2.3`.

## @sekiban/dcb-domain 0.3.2 (matched release)

These package versions are release candidates until the separate maintainer
publish. They are not yet claimed available from npm by this prepare change.

### @sekiban/dcb-core 0.3.2

- Matched-set republish with no intended public API change.

### @sekiban/dcb-domain 0.3.2

- Matched-set republish with no intended public API change. Pins
  `@sekiban/dcb-core` to the exact matched `0.3.2` release.

### @sekiban/dcb-client 0.3.2

- Matched-set republish with no intended public API change. Pins
  `@sekiban/dcb-core` and `@sekiban/dcb-domain` to the exact matched `0.3.2`
  release.

### @sekiban/dcb-runtime 0.3.2

- Make `runGlobalCompletenessTick` incremental-with-fallback after a forced v2
  full audit. Migration `0024_completeness_incremental.sql` adds independent
  resume eligibility, a union-only expected tag domain, proof-refresh and
  hard-audit clocks, append-only proof guards, and a resumable full-audit
  ledger. Only `FULL` unbounds live polling; `INCREMENTAL`, `INCOMPLETE`, and
  skipped ticks retain the proven frontier. Apply `0023` then `0024` before
  upgrade. WfP/no-cron hosts must still call the exported tick; adapter
  auto-tick remains deferred.
- Export `runGlobalCompletenessTick` for no-cron hosts and use it in
  Cloudflare `scheduled`. Apply pipeline-D1 migration
  `0023_completeness_tick_lease.sql` before upgrading: without it, the
  scanner does not publish and scheduled live polling stays bounded.
- Pins `@sekiban/dcb-core` to the exact matched `0.3.2` release.

### @sekiban/dcb-cloudflare 0.2.2

- Matched helper republish with no intended public API change. Depends on
  `@sekiban/dcb-runtime` `0.3.2` exactly.

### @sekiban/create-dcb 0.2.2

- Generated starters pin the matched set at `0.3.2` and permit
  `@sekiban/dcb-cloudflare` from `^0.2.2`.
- The template ships pipeline-D1 migrations
  `0023_completeness_tick_lease.sql` and
  `0024_completeness_incremental.sql`. Existing projects must copy or merge
  those files and apply `0023` then `0024`; re-running the creator does not
  update an existing project in place.

### Migration from matched 0.3.1 and helper/creator 0.2.1

- **Completeness tick (G164):** apply pipeline-D1 migration
  `0023_completeness_tick_lease.sql` before upgrading. Without it, the scanner
  does not publish and scheduled live polling stays bounded. Cloudflare invokes
  the tick from `scheduled`; WfP and other no-cron hosts must call the exported
  `runGlobalCompletenessTick` themselves.
- **Incremental completeness (G165):** after `0023`, apply
  `0024_completeness_incremental.sql`. The first v2 tick performs a forced full
  audit; later ticks can resume incrementally with full-audit fallback. Only a
  `FULL` result unbounds live polling; `INCREMENTAL`, `INCOMPLETE`, and skipped
  ticks retain the proven frontier.
- **Helper / creator:** bump compositions to helper `0.2.2`. Existing starters
  must copy or merge the two new template migrations and apply them in order;
  re-running the creator does not update an existing project in place.

## @sekiban/dcb-domain 0.3.1 (matched release)

These package versions are release candidates until the separate maintainer
publish. They are not yet claimed available from npm by this prepare change.

### @sekiban/dcb-core 0.3.1

- Matched-set republish with no intended public API change.

### @sekiban/dcb-domain 0.3.1

- Matched-set republish with no intended public API change. Pins
  `@sekiban/dcb-core` to the exact matched `0.3.1` release.

### @sekiban/dcb-client 0.3.1

- Matched-set republish with no intended public API change. Pins
  `@sekiban/dcb-core` and `@sekiban/dcb-domain` to the exact matched `0.3.1`
  release.

### @sekiban/dcb-runtime 0.3.1

- The Tag Durable Object no longer arms its alarm from pending outbox
  obligations when `AUTO_DRAIN_OUTBOX` is not exactly `"true"`. Previously a
  deploy without auto-drain (for example a Worker with no `DOWNSTREAM_QUEUE`)
  re-fired the alarm immediately and forever after a commit (#343). Obligations
  are still written, stay `pending`, and remain visible to the obligation scan
  and `/outbox/pending`; reservation expiry and source-partition registration
  retries still schedule. After upgrade, an already-spinning object stops
  re-firing on obligations at its next alarm; if it has no pending reservation
  or registration retry, it goes idle (otherwise its alarm moves to the
  earliest of those dues). With auto-drain on, nothing changes.
- Materialized views record a passive projection-status heartbeat after
  catch-up. `POST /api/sekiban/serialized/projection-status` returns the
  version-1 status sample from the event-source registry.
- Failed best-effort reservation cancellations now emit a bounded production
  warning; commit responses and cleanup semantics are unchanged.
- Both worker compositions accept a `materializedViewActions` registry and
  serve six bearer-protected `/operator/materialized-views/:viewId/*` routes:
  ensure-started, refresh, prepare, switch (with an expected active
  generation), runtime status, and a one-shot received check. A follow now
  refuses a generation built with a different definition version; after a
  version bump, prepare the new generation and switch promptly.
- `POST /operator/materialized-views/:viewId/force-reverse` re-serves a
  retired predecessor generation behind an expected active generation, with a
  required operator reason. It is reverse-only, refuses generations with
  ordering-quarantine history, and records a `forced` switch audit shown in
  runtime status. Migration `migrations/mv/0010_g152_force_reverse_audit.sql`
  is a required upgrade for every D1 materialized-view deployment;
  `D1MaterializedViewStore.initialize()` fails without it.
- `POST /operator/materialized-views/:viewId/request-deactivation` is the
  Workers counterpart of the grain's RequestDeactivation. It writes nothing,
  neither cancels in-flight work nor stops scheduled catch-up, and returns
  `{ result: null, status }`.
- Pins `@sekiban/dcb-core` to the exact matched `0.3.1` release.

### @sekiban/dcb-cloudflare 0.2.1

- When serialized forwarding is on, composition also forwards
  `/api/sekiban/serialized/projection-status`.
- Depends on `@sekiban/dcb-runtime` `0.3.1` exactly.

### @sekiban/create-dcb 0.2.1

- Generated starters pin the matched set at `0.3.1` and permit
  `@sekiban/dcb-cloudflare` from `^0.2.1`.
- The template ships the G150 projection-status D1 migration and the G152 MV
  force-reverse audit migration. Existing projects must copy or merge those
  files and apply them; re-running the creator does not update an existing
  project in place.
- The offline deploy check recognizes the projection-status serialized route.

### Repository


- The meeting-room Postgres / Hyperdrive sample has its own offline
  provider-composition profile, `meeting-room-postgres`, checked by
  `npm run test:provider:composition` beside the Cloudflare-only profile. It is
  offline only: no package, runtime, or Wrangler change, and the no-argument
  deploy-gate check still covers the Cloudflare-only profile.
- The experimental Cosmos store has an offline provider-composition profile,
  `cosmos-experimental`, checked by `npm run test:provider:composition` beside
  the two meeting-room profiles. It references `contracts/cosmos-layout.json`
  by path and digest, and its local mapping never holds a key. It is offline
  only: no Wrangler file, Worker, runtime default, or package change, and the
  no-argument deploy-gate check still covers the Cloudflare-only profile.
- `npm run test:remote:topology` adds an offline remote Queue consumer
  reconcile check for the Cloudflare-only profile: the work-queue consumers
  declared by the profile must exactly match an operator-supplied
  `{ "queue", "consumers" }` snapshot. It never contacts Cloudflare and refuses
  a live fetch; a green result proves the snapshot, not the account.
- The same remote Queue consumer reconcile check also accepts a bundle
  snapshot `{ "queues": [ <work queue envelope>, <dead-letter queue envelope> ] }`
  (exactly two, either order, bound by queue name) and then also checks the
  dead-letter queue's consumers, which the profile declares empty. The single
  `{ "queue", "consumers" }` snapshot is unchanged and checks the work queue
  only. A green bundle proves the supplied snapshot's dead-letter consumer set
  only, not the producer or the live account.
- The remote Queue consumer reconcile check now also requires each work-queue
  consumer row to carry `dead_letter_queue` equal to the local mapping's
  dead-letter queue, in both the single and the bundle snapshot form, checked
  after the consumer set comparison. Snapshots without that field now fail. It
  still never contacts Cloudflare.
- The remote Queue reconcile check also accepts a producer snapshot
  `{ "queue", "producers" }` that the operator reduces from the deployed
  Worker's `queues.producers` rows (`binding`, `queue`). The producer binding
  names declared by the Cloudflare-only profile must match exactly, and the
  envelope and each row's queue must equal the local mapping's producer queue.
  The consumer snapshots are unchanged. It never contacts Cloudflare and refuses
  a live fetch; a green result proves the snapshot, not the account.
- A separate live, read-only check
  (`node scripts/g159-remote-topology-live.mjs --live`, operator-run with a
  read-only token) fetches the account's queue list, both queues' consumers and
  the producer Worker's settings, checks that each list is complete, reduces
  them to the existing snapshot forms and applies the same comparison;
  `npm run test:remote:topology:live` is its self-test with an injected
  transport. The offline check's live-fetch refusal now names the separate
  command.

### Migration from matched 0.3.0 and helper/creator 0.2.0

- **Tag DO / #343:** after upgrade, when `AUTO_DRAIN_OUTBOX` is not exactly
  `"true"`, pending obligations no longer arm the alarm. An already-spinning
  object stops obligation re-fires at its next alarm and goes idle if it has no
  pending reservation or registration retry. Obligations stay `pending` and
  scannable. Drain-on is unchanged.
- **Projection-status (G150):** apply the provider's G150 projection-status
  migration (`migrations/d1/0004_g150_projection_statuses.sql`,
  `migrations/d1/g32/0022_g150_projection_statuses.sql`, or
  `migrations/postgres/0001_g150_projection_statuses.sql` as applicable)
  **before** serving `POST /api/sekiban/serialized/projection-status`. Runtime
  does not create the table; without it heartbeats fail silently and the status
  route fails.
- **D1 MV (G152):** apply `migrations/mv/0010_g152_force_reverse_audit.sql`
  before upgrading **every** existing D1 materialized-view deployment.
  `D1MaterializedViewStore.initialize()` fails without it (not limited to
  force-reverse callers).
- **Helper / creator:** bump compositions that forward serialized routes to
  helper `0.2.1`. Existing starters must copy or merge the new template
  migrations and apply them; re-running the creator does not update an existing
  project in place.

## @sekiban/dcb-domain 0.3.0 (matched release)

These package versions are released and available from npm.

### @sekiban/dcb-core 0.3.0

- Structural query shapes are part of this package: `QueryJsonValue`,
  `QueryCodec`, `QueryRow`, `QueryProjection`, `QueryHandlerContext`,
  `QueryContract`, `ListQueryContract`, `ListQueryControls`,
  `QueryPageMetadata`, and `QueryPage`. Codecs are bidirectional `encode` /
  `decode` pairs. Contracts do not carry handlers, and nothing in this package
  executes a query.
- Conditional-commit protocol shapes are on the active versioned route.
  Request and result DTOs, key normalization, canonicalization, fingerprint
  helpers, and closed parsers are unchanged.

### @sekiban/dcb-domain 0.3.0

- Author typed queries with `defineQueryView`, `defineQuery`, and
  `defineListQuery`. Params must be a strict Zod object and must not use a
  reserved control name. Definitions and contracts are frozen. Handlers stay
  synchronous, receive readonly inputs, and receive no database, network,
  environment, request, clock, paging, direction, consistency, waiting, or
  cancellation capability.
- Depend on the matched `@sekiban/dcb-core` `0.3.0` package. Domain source
  imports it only as types. `zod` stays pinned at `4.4.3`.
- `toRuntimeDomain()` compiles authored queries into frozen server
  registrations. A query-free domain still bridges an empty list. Compiled
  queries execute on the server through the existing raw V1 routes for the
  in-memory checkpoint fallback, D1 pipeline checkpoints, D1 materialized
  views, PostgreSQL, and Cosmos.
- `query_params_unsupported` is a caller correction. Do not blindly retry it.

### @sekiban/dcb-client 0.3.0

- Typed `query` and `listQuery` calls sit beside the raw V1 overloads. Paging
  and consistency stay controls rather than domain parameters. A request with
  string `queryType` and `queryParamsJson` stays raw.
- Fixed query error classification keeps the recognized server codes.
  `query_params_unsupported` is non-retryable caller correction.
- Built-in conditional commit is available on `SerializedDcbClient`,
  `createHttpTransport`, `createInProcessTransport`, and the `SekibanExecutor`
  facade. Prepare once and resend only that same held value after an
  explicitly retryable in-doubt result. There is no V1 fallback.
- Pins `@sekiban/dcb-core` and `@sekiban/dcb-domain` to the exact matched
  `0.3.0` release.

### @sekiban/dcb-runtime 0.3.0

- Query parameter validation rejects unsupported own keys as
  `query_params_unsupported` before provider or store work. Public failures
  use fixed safe messages and do not echo a thrown provider or handler
  message.
- The V1 resend contract is unchanged. An identical JSON body is a new
  operation. A timeout, HTTP 504, or network or transport failure after
  dispatch leaves the outcome unknown. V1 commit is not safe for a blind
  resend after an unknown outcome.
- `POST /api/sekiban/serialized/conditional-commit` admits one event and one
  tag. Fixed D1 and the built-in PostgreSQL composition support it. Cosmos and
  custom providers return Unsupported.
- An existing receipt is resolved before the import marker or bootstrap state.
  The same operation returns 200, a different operation returns 409, and a
  contradictory receipt returns 500. Only an absent receipt proceeds to those
  gates. A present import marker returns 501. Only no receipt plus no import
  marker consults bootstrap: `PLANNED`, `IMPORTING`, or `VERIFYING` returns
  retryable 503, and `READY`, `FAILED`, or any other value returns 501.

### @sekiban/dcb-cloudflare 0.2.0

- Composition forwarding covers the already-merged public surface, including
  the conditional route when serialized forwarding stays on.
- Depends on `@sekiban/dcb-runtime` `0.3.0` exactly. This helper version is
  released and available from npm.

### @sekiban/create-dcb 0.2.0

- Generated starters pin the matched set at `0.3.0` and permit
  `@sekiban/dcb-cloudflare` from `^0.2.0`.
- The generated offline deployment check stays in the starter. It does not
  create Cloudflare resources.
- This creator version is released and available from npm.

### Migration from matched 0.2.2 and helper/creator 0.1.4

- Define queries with the authored query definitions and move callers to the
  typed `query` and `listQuery` methods. Keep paging and consistency in the
  controls argument.
- Treat `query_params_unsupported` as a request bug. Correct the parameters
  the selected query accepts, and do not blindly retry that code.
- Adopt conditional commit only when the caller can prepare once, hold that
  prepared value, and resend the same value after an explicitly retryable
  in-doubt result. Never fall back from conditional commit to V1.
- V1 commit is still not safe for a blind resend after an unknown outcome.
  Reconcile fresh authoritative state before issuing a new operation.

## @sekiban/dcb-domain 0.2.2 (matched release)

### @sekiban/dcb-core 0.2.2

- Republished as part of the matched set. The range since the published
  baseline contains no intended public API change for core.

### @sekiban/dcb-domain 0.2.2

- Republished as the matched-set authority for the current domain release
  notes; no additional public API change is intended by this version bump.

### @sekiban/dcb-client 0.2.2

- Pins `@sekiban/dcb-core` and `@sekiban/dcb-domain` to the exact matched
  `0.2.2` release.
- Maps `query_params_unsupported` to the message "The selected query does not
  support these parameters." and classifies the code as `invalid`. The thrown
  `ClientError` shape is unchanged.

### @sekiban/dcb-runtime 0.2.2

- A scalar serialized query accepts only a parsed empty object. Any other
  parsed value is HTTP 400 `query_params_unsupported` with the message "The
  selected query does not support these parameters." The check runs after the
  query is resolved and before projector lookup, provider initialization, or a
  store read. A caller-supplied `{}` keeps the existing count result.
- A list query accepts only `PageNumber`, `PageSize`, `NewestFirst`, and
  `consistency`. An unknown own key receives the same 400 before provider or
  store work. Callers that previously sent ignored list keys must stop sending
  them. `waitForSortableUniqueId` stays an outer request field. Value checks
  and defaults are unchanged.
- `checkConfiguredBearer` fails closed when a binding is missing, empty, or
  whitespace-only. It hashes both complete credentials with SHA-256 and
  compares every digest byte without early exit.
- `/operator/bootstrap/*` and both meeting-room conformance gates keep exact
  configured bytes. Unconfigured bindings return 404. Configured missing or
  wrong credentials keep 404/403 for bootstrap and 403 for conformance.
- `POST /operator/repair` returns 404 when `REPAIR_OPERATOR_TOKEN` is not
  configured. Configured missing or wrong credentials remain 401. Non-POST
  remains 404.
- Incident maintenance still trims its configured token, returns 503 when that
  binding is unconfigured, and returns 401 for a missing or wrong credential.
- Denied bootstrap and repair requests are rejected before service-identity
  resolution and before downstream storage or Durable Object access.
- This `0.2.2` release does not include typed query handlers. The V1 response
  envelope is unchanged. The typed query API is defined in the repository and
  remains unreleased for `0.3.0`.

### @sekiban/dcb-cloudflare 0.1.4

- Authorization callbacks receive the request, environment, and execution
  context through `authorize(request, env, ctx)`. Callbacks that accept fewer
  arguments stay assignable.
- `forwardSerializedRoutes` is optional. Omitted or `true` keeps the five
  serialized paths. `false` vetoes each canonical built-in path before
  `extraPaths` and `extraPrefixes` are considered. Overlapping extras cannot
  restore a canonical path. A mount with `false` and no extras is valid.
  Non-overlapping extras still forward. A present non-boolean value fails
  fast.
- Depends on `@sekiban/dcb-runtime` `0.2.2` exactly.

### @sekiban/create-dcb 0.1.4

- Copies the offline validation core into the generated project. The starter
  imports only that local copy.
- The generated keyed room read returns the decoded room tag state and
  `lastSortedUniqueId`.
- `REPAIR_OPERATOR_TOKEN` source checks stay conditional. The token is optional
  until an `extraPath` or `extraPrefix` under `/operator`, or a direct runtime
  fetch export, is introduced. The unchanged project keeps `/operator/*`
  unmounted and does not require the token. `deploy:check` classifies those
  source shapes offline and does not verify remote state.
- Generated starters mount only the maintenance prefix under
  `/internal/sekiban`; application code calls the runtime in-process;
  `deploy:check` verifies this shape.
- `deploy:check` inspects the composition bound to the default export. More
  than one `composeHandlers` call, or a default export that is not that single
  const initializer, is an unresolved source shape before Wrangler. That
  binding's name may appear only on the const and on that one default export.
  Any other use, including a nested declaration of the same name, or a second
  default export, is an unresolved source shape before Wrangler.

## @sekiban/dcb-domain 0.2.1 (matched release)

### @sekiban/dcb-core 0.2.1

- Republished as part of the matched set. The range since the current
  published baseline contains no intended public API change for core.

### @sekiban/dcb-domain 0.2.1

- Republished as the matched-set authority for the current domain release
  notes; no additional public API change is intended by this version bump.

### @sekiban/dcb-client 0.2.1

- Republished with core and domain pinned to the same exact matched version.
  No intended public API change is introduced by this release preparation.

### @sekiban/dcb-runtime 0.2.1

- Fails closed when an explicitly selected Cosmos provider has missing or
  incomplete bindings, before client or network access.
- Adds the authenticated incident lifecycle maintenance API and its
  compatibility-safe HTTP maintenance paths, plus the experimental explicitly
  selected Cosmos provider and checked layout contract.
- Covers service-scoped outbox handling, append-receipt tag-write results,
  bootstrap write permits, cross-epoch duplicate replay corrections, allocator
  and import safeguards, PostgreSQL logical-event APIs, and shard-rotation
  APIs with ordering guards.

### @sekiban/dcb-cloudflare 0.1.3

- Tightens mounted-prefix validation and supports explicitly mounted
  maintenance prefixes through `extraPrefixes`.

### @sekiban/create-dcb 0.1.3

- Includes D1 migration `0021_incident_lifecycle.sql` for D1 deployments that
  use incident maintenance and for the upgraded starter.
- Adds the inactive experimental Cosmos descriptor, standalone deployment
  runbook, checked deployment topology, and `deploy:check`.

The PostgreSQL tag-rebuild command remains a repository-only tool and is not a
feature shipped in any package tarball.

## @sekiban/create-dcb and @sekiban/dcb-cloudflare 0.1.2

- Update the package READMEs and the generated project's README; no code or
  template dependency change.

## @sekiban/dcb-domain 0.2.0 (matched with dcb-core and dcb-client)

- Publish the matched client/domain/core set with the G71 authority-backed read
  contract, list-only consistency lanes, and operation-specific read heads.
- Migration from 0.1.x is documented in `docs/migration-0.1-to-0.2.md`.

## @sekiban/dcb-domain 0.1.1

- Working post-W177 release-gate recovery version; no package was published by
  this checkpoint.

## @sekiban/dcb-domain 0.1.0

- First public release of the runtime-free, schema-first DCB domain authoring
  surface.
- Publishes the main authoring/runtime bridge and the `./testing` helpers with
  npm provenance support.
