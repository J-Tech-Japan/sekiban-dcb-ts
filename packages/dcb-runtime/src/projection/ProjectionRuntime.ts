import type { TagEvent } from "../tag/types";
import type { ClosedPrefixCertificate } from "../allocator/types";
import type { DeliveryIncident, ProjectionCheckpoint, ProjectionStore, StoredEvent } from "../store/types";
import {
  DEPLOYED_PROJECTOR_REGISTRY,
  type ProjectionEvent,
  projectionEventFromTagEvent,
  type ProjectorRegistry,
  type TagStateIdentity,
  type TagStateProjector,
} from "./ProjectorRegistry";
import {
  decayedLagEstimateMs,
  MAX_PUBLISHED_SAFE_WINDOW_MS,
  PUBLISHED_SAFE_WINDOW_MS,
  safeWindowCeilingExceeded,
  safeWindowCutoffSuid,
  isSortableUniqueIdSafeAt,
  safeWindowMs,
} from "../safeWindow";
import { assertSortableUniqueId, isSortableUniqueId } from "../allocator/SortableUniqueId";

/** Published V1 read-side SafeWindow. It never authorizes a commit. */
export {
  MAX_PUBLISHED_SAFE_WINDOW_MS,
  PUBLISHED_SAFE_WINDOW_MS,
  safeWindowCeilingExceeded,
  safeWindowCutoffSuid,
  safeWindowMs,
};

const MAX_CHECKPOINT_CAS_RETRIES = 8;

export class ProjectionCheckpointCorruption extends Error {
  constructor(cause?: unknown) {
    super("Projection checkpoint state failed validation");
    this.name = "ProjectionCheckpointCorruption";
    if (cause !== undefined) this.cause = cause;
  }
}
/**
 * Live projection identities have independent checkpoints. A bounded worker
 * pool prevents a large retained tag set from monopolizing one cron
 * invocation while keeping D1/CAS pressure finite and deterministic.
 */
export const MAX_LIVE_PROJECTION_CONCURRENCY = 8;

/** Default scheduled live-poll budget: behind jobs advanced per invocation. */
export const DEFAULT_LIVE_PROJECTION_JOB_BUDGET = 4;

type SuffixReader = (serviceId: string, since: string) => Promise<StoredEvent[]>;

function createSharedSuffixReader(store: ProjectionStore): SuffixReader {
  const cache = new Map<string, Promise<StoredEvent[]>>();
  return (serviceId: string, since: string) => {
    const key = `${serviceId}\0${since}`;
    const existing = cache.get(key);
    if (existing !== undefined) return existing;
    const pending = store.readAllEvents(serviceId, since);
    cache.set(key, pending);
    return pending;
  };
}

function requireScheduledProjectionStore(store: ProjectionStore): void {
  if (store.readServiceHeadSuid === undefined
    || store.readLiveProjectionPollCursor === undefined
    || store.writeLiveProjectionPollCursor === undefined) {
    throw new Error("scheduled live poll requires readServiceHeadSuid and durable poll cursor methods");
  }
}

export interface ProjectedTagState {
  payload: string;
  version: number;
  stateJson: string;
}

export interface CatchUpHooks {
  /** Test-only crash boundary before the state/checkpoint transaction. */
  beforeCheckpoint?(event: StoredEvent, checkpoint: ProjectionCheckpoint): Promise<void> | void;
  /** Test-only crash boundary after the state/checkpoint transaction. */
  afterCheckpoint?(event: StoredEvent, checkpoint: ProjectionCheckpoint): Promise<void> | void;
}

/**
 * Optional scanner-proven high-water mark for a scheduled live-projection
 * pass. `null` means that no settled frontier exists, so the pass may run
 * and observe projection state but cannot advance a source checkpoint.
 * `undefined` retains the ordinary unbounded caller behaviour used by a
 * proven FULL scan and by on-demand operator reads.
 */
export interface ProjectionCatchUpOptions {
  readonly maximumSuid?: string | null;
  /** A prefix already validated by the safe-view decision boundary. */
  readonly closedPrefixSuid?: string | null;
  /** Cached allocator authority, validated only for an explicitly safe pass. */
  readonly closedPrefixCertificate?: ClosedPrefixCertificate;
  /** Marks this invocation as the certificate-gated safe-view decision. */
  readonly requireClosedPrefixCertificate?: boolean;
  /** Consumer identity used to bind the cached certificate. */
  readonly expectedServiceId?: string;
  /** Allocator generation expected by the consumer. */
  readonly expectedAllocatorLineageId?: string;
  /** Existing G44/G62 proof context for this safe-view pass. */
  readonly safeViewCoverage?: SafeViewCoverageContext;
}

/**
 * Handoff from the existing G44/G62 coverage path to the one safe-view
 * decision.  `startOfPass: "PROVEN"` makes the proof domain explicit; FULL is
 * the only context that may leave the existing maximumSuid bound unbounded.
 * This runtime validates the handoff and does not mint scanner authority.
 */
export type SafeViewCoverageContext =
  | Readonly<{
    readonly authority: "g44-g62";
    readonly serviceId: string;
    readonly startOfPass: "PROVEN";
    readonly kind: "FULL";
    readonly frontierSuid: null;
  }>
  | Readonly<{
    readonly authority: "g44-g62";
    readonly serviceId: string;
    readonly startOfPass: "PROVEN";
    readonly kind: "SETTLED" | "BLOCK/UNSETTLED";
    readonly frontierSuid: string | null;
  }>;

export type ClosedPrefixCertificateValidationOptions = Pick<
  ProjectionCatchUpOptions,
  | "closedPrefixSuid"
  | "closedPrefixCertificate"
  | "expectedServiceId"
  | "expectedAllocatorLineageId"
>;

/**
 * Validate the allocator fact at the one boundary that decides whether a
 * safe view may advance.  Callers that only inspect, rebuild, or perform an
 * ordinary SafeWindow catch-up must not call this function.
 */
export function validatedClosedPrefixSuid(
  options: ClosedPrefixCertificateValidationOptions,
  consumerServiceId: string,
): string | null {
  const certificate = options.closedPrefixCertificate;
  if (
    typeof consumerServiceId !== "string" ||
    consumerServiceId.length === 0 ||
    typeof certificate !== "object" ||
    certificate === null ||
    Array.isArray(certificate)
  ) {
    throw new Error("ordering_certificate_unavailable");
  }
  if (
    certificate.certificateVersion !== 1 ||
    certificate.authority !== "allocator-transaction" ||
    certificate.status !== "ready" ||
    typeof certificate.serviceId !== "string" ||
    certificate.serviceId.length === 0 ||
    typeof certificate.allocatorLineageId !== "string" ||
    certificate.allocatorLineageId.length === 0 ||
    !Number.isSafeInteger(certificate.unresolvedCount) ||
    certificate.unresolvedCount < 0 ||
    (certificate.closedPrefixSuid !== null && !isSortableUniqueId(certificate.closedPrefixSuid))
  ) {
    throw new Error("ordering_certificate_unavailable");
  }
  if (options.expectedServiceId === undefined || options.expectedAllocatorLineageId === undefined) {
    throw new Error("ordering_certificate_consumer_unbound");
  }
  if (options.expectedServiceId !== consumerServiceId || certificate.serviceId !== consumerServiceId) {
    throw new Error("ordering_certificate_consumer_mismatch");
  }
  if (certificate.allocatorLineageId !== options.expectedAllocatorLineageId) {
    throw new Error("ordering_certificate_lineage_mismatch");
  }
  if (
    options.closedPrefixSuid !== undefined &&
    options.closedPrefixSuid !== certificate.closedPrefixSuid
  ) {
    throw new Error("ordering_certificate_mismatch");
  }
  return certificate.closedPrefixSuid;
}

/**
 * Validate the existing completeness handoff independently of the allocator
 * certificate.  The returned bound is deliberately separate from
 * `maximumSuid`, whose G44 stop condition remains an independent gate.
 */
export function validatedSafeViewCoverageMaximumSuid(
  context: SafeViewCoverageContext | undefined,
  consumerServiceId: string,
): string | null | undefined {
  if (
    typeof consumerServiceId !== "string" ||
    consumerServiceId.length === 0 ||
    typeof context !== "object" ||
    context === null ||
    Array.isArray(context)
  ) {
    throw new Error("ordering_coverage_unavailable");
  }
  if (
    context.authority !== "g44-g62" ||
    context.startOfPass !== "PROVEN" ||
    context.serviceId !== consumerServiceId ||
    typeof context.serviceId !== "string" ||
    context.serviceId.length === 0 ||
    !["FULL", "SETTLED", "BLOCK/UNSETTLED"].includes(context.kind) ||
    (context.frontierSuid !== null && !isSortableUniqueId(context.frontierSuid))
  ) {
    throw new Error("ordering_coverage_unavailable");
  }
  if (context.kind === "FULL") {
    if (context.frontierSuid !== null) throw new Error("ordering_coverage_unavailable");
    return undefined;
  }
  return context.frontierSuid;
}

export interface CatchUpResult {
  /** Registered projector and tag identity for scheduled-poll diagnostics. */
  readonly projectorId: string;
  readonly tag: string;
  checkpoint: ProjectionCheckpoint | undefined;
  dynamicLagBoundMs: number;
  safeWindowMs: number;
  /** True means the published 120s ceiling was exceeded; no source event was advanced. */
  indeterminate: boolean;
  advancedSourceEvents: number;
  appliedEvents: number;
}

function compareSuid(left: string, right: string): number {
  const leftBytes = new TextEncoder().encode(left);
  const rightBytes = new TextEncoder().encode(right);
  const shared = Math.min(leftBytes.length, rightBytes.length);
  for (let index = 0; index < shared; index += 1) {
    const difference = leftBytes[index]! - rightBytes[index]!;
    if (difference !== 0) {
      return difference;
    }
  }
  return leftBytes.length - rightBytes.length;
}

function orderViolationIncident(serviceId: string, event: StoredEvent, previousSuid: string): DeliveryIncident {
  return {
    serviceId,
    identityKey: `ORDER_VIOLATION|${serviceId}|${previousSuid}|${event.suid}|${event.eventId}`,
    classification: "ORDER_VIOLATION",
    suid: event.suid,
    eventId: event.eventId,
    observedAt: event.lastArrivedAt,
  };
}

function stateFromCheckpoint(projector: TagStateProjector, checkpoint: ProjectionCheckpoint | undefined): unknown {
  if (checkpoint === undefined) return projector.initialState();
  try {
    return projector.deserializeState(checkpoint.stateJson);
  } catch (error) {
    throw new ProjectionCheckpointCorruption(error);
  }
}

function projectionEventFromStored(event: StoredEvent): ProjectionEvent {
  assertSortableUniqueId(event.suid);
  return {
    eventId: event.eventId,
    suid: event.suid,
    payload: event.payload,
    eventTags: event.eventTags,
    eventType: event.eventType,
    provenance: "g32",
  };
}

function checkpointFor(
  serviceId: string,
  projectionId: string,
  event: StoredEvent,
  state: unknown,
  projector: TagStateProjector,
  updatedAt: number,
): ProjectionCheckpoint {
  return {
    serviceId,
    projectionId,
    lastSuid: event.suid,
    stateJson: projector.serializeState(state),
    version: projector.version(state),
    updatedAt,
  };
}

export function projectionIdFor(identity: TagStateIdentity): string {
  return `tag-state:${identity.tagGroup}:${identity.tagContent}:${identity.tagProjector}`;
}

export { decayedLagEstimateMs };

/**
 * Deterministically rebuilds one tag-state from the Tag DO's authoritative
 * durable event list. This is the on-demand §5.3 catch-up path; it does not
 * mutate the read-side SafeWindow checkpoint.
 */
export function catchUpDurableTagState(projector: TagStateProjector, events: readonly TagEvent[]): ProjectedTagState {
  const ordered = events.map(projectionEventFromTagEvent).sort((left, right) => compareSuid(left.suid, right.suid));
  let state = projector.initialState();
  let previousSuid: string | undefined;
  for (const event of ordered) {
    if (previousSuid !== undefined && compareSuid(previousSuid, event.suid) >= 0) {
      throw new Error("Durable tag event history was not strictly SUID ordered");
    }
    state = projector.apply(state, event);
    previousSuid = event.suid;
  }
  return {
    payload: projector.payload(state),
    version: projector.version(state),
    stateJson: projector.serializeState(state),
  };
}

/**
 * Polls a global SUID source for one tag/projector. Every source event advances
 * the durable checkpoint, while the registered reducer changes state only for
 * events whose complete durable tag membership includes the target tag.
 */
async function catchUpOn(
  store: ProjectionStore,
  registry: ProjectorRegistry,
  serviceId: string,
  identity: TagStateIdentity,
  nowMs: number,
  hooks: CatchUpHooks = {},
  options: ProjectionCatchUpOptions = {},
  readSuffix: SuffixReader = (id, since) => store.readAllEvents(id, since),
): Promise<CatchUpResult> {
  const projector = registry.resolve(identity.tagProjector);
  if (projector === undefined) {
    throw new Error(`Projector ${identity.tagProjector} is not registered`);
  }
  const safeViewAdvance = options.requireClosedPrefixCertificate === true;
  const certifiedClosedPrefixSuid = safeViewAdvance
    ? validatedClosedPrefixSuid(options, serviceId)
    : undefined;
  const coverageMaximumSuid = safeViewAdvance
    ? validatedSafeViewCoverageMaximumSuid(options.safeViewCoverage, serviceId)
    : undefined;
  const dynamicLagBoundMs = await store.currentLagBound(serviceId, nowMs);
  const windowMs = safeWindowMs(dynamicLagBoundMs);
  if (safeWindowCeilingExceeded(dynamicLagBoundMs)) {
    const projectionId = projectionIdFor(identity);
    return {
      projectorId: identity.tagProjector,
      tag: identity.tag,
      checkpoint: await store.readProjectionCheckpoint(serviceId, projectionId),
      dynamicLagBoundMs,
      safeWindowMs: windowMs,
      indeterminate: true,
      advancedSourceEvents: 0,
      appliedEvents: 0,
    };
  }
  const projectionId = projectionIdFor(identity);

  for (let retry = 0; retry < MAX_CHECKPOINT_CAS_RETRIES; retry += 1) {
    let checkpoint = await store.readProjectionCheckpoint(serviceId, projectionId);
    let state = stateFromCheckpoint(projector, checkpoint);
    const sourceEvents = await readSuffix(serviceId, checkpoint?.lastSuid ?? "");
    let advancedSourceEvents = 0;
    let appliedEvents = 0;
    let casConflict = false;
    let previousSuid = checkpoint?.lastSuid;

    for (const event of sourceEvents) {
      if (previousSuid !== undefined && compareSuid(previousSuid, event.suid) >= 0) {
        await store.appendDeliveryIncident(orderViolationIncident(serviceId, event, previousSuid));
        throw new Error("Projection source was not strictly SUID ordered");
      }
      if (certifiedClosedPrefixSuid === null || (
        certifiedClosedPrefixSuid !== undefined && compareSuid(event.suid, certifiedClosedPrefixSuid) > 0
      )) {
        break;
      }
      // A G44 BLOCK/UNSETTLED tick may still poll live projections, but it
      // must remain fenced by the last settled source frontier. `null`
      // deliberately permits no source advancement; it is not an empty
      // unbounded frontier.
      if (options.maximumSuid === null || (
        options.maximumSuid !== undefined && compareSuid(event.suid, options.maximumSuid) > 0
      )) {
        break;
      }
      if (safeViewAdvance && (coverageMaximumSuid === null || (
        coverageMaximumSuid !== undefined && compareSuid(event.suid, coverageMaximumSuid) > 0
      ))) {
        break;
      }
      // Stop at the first unsafe source event. Because the source is SUID
      // ordered, advancing past it could skip a delayed lower SUID.
      assertSortableUniqueId(event.suid);
      if (!isSortableUniqueIdSafeAt(event.suid, nowMs, dynamicLagBoundMs)) {
        return {
          projectorId: identity.tagProjector,
          tag: identity.tag,
          checkpoint,
          dynamicLagBoundMs,
          safeWindowMs: windowMs,
          indeterminate: false,
          advancedSourceEvents,
          appliedEvents,
        };
      }

      const appliesToTag = event.eventTags.includes(identity.tag);
      const nextState = appliesToTag ? projector.apply(state, projectionEventFromStored(event)) : state;
      const nextCheckpoint = checkpointFor(serviceId, projectionId, event, nextState, projector, nowMs);
      await hooks.beforeCheckpoint?.(event, nextCheckpoint);
      const advanced = await store.advanceProjectionCheckpoint({
        ...nextCheckpoint,
        expectedLastSuid: checkpoint?.lastSuid ?? null,
      });
      if (!advanced) {
        casConflict = true;
        break;
      }
      checkpoint = nextCheckpoint;
      state = nextState;
      previousSuid = event.suid;
      advancedSourceEvents += 1;
      if (appliesToTag) {
        appliedEvents += 1;
      }
      await hooks.afterCheckpoint?.(event, nextCheckpoint);
    }

    if (!casConflict) {
      return {
        projectorId: identity.tagProjector,
        tag: identity.tag,
        checkpoint,
        dynamicLagBoundMs,
        safeWindowMs: windowMs,
        indeterminate: false,
        advancedSourceEvents,
        appliedEvents,
      };
    }
  }
  throw new Error("Projection checkpoint did not converge after concurrent updates");
}


export class ProjectionRuntime {
  constructor(
    store: ProjectionStore,
    private readonly registry: ProjectorRegistry = DEPLOYED_PROJECTOR_REGISTRY,
  ) {
    this.store = store;
  }

  private readonly store: ProjectionStore;

  async catchUp(
    serviceId: string,
    identity: TagStateIdentity,
    nowMs: number,
    hooks: CatchUpHooks = {},
    options: ProjectionCatchUpOptions = {},
  ): Promise<CatchUpResult> {
    return catchUpOn(this.store, this.registry, serviceId, identity, nowMs, hooks, options);
  }

  async pollRegistered(
    serviceId: string,
    nowMs: number,
    maximumSuid?: string | null,
    closedPrefixSuid?: string | null,
    closedPrefixCertificate?: ClosedPrefixCertificate,
    requireClosedPrefixCertificate = false,
    expectedServiceId?: string,
    expectedAllocatorLineageId?: string,
    safeViewCoverage?: SafeViewCoverageContext,
    jobBudget?: number,
  ): Promise<CatchUpResult[]> {
    return await this.pollRegisteredWithStore(
      this.store,
      serviceId,
      nowMs,
      maximumSuid,
      closedPrefixSuid,
      closedPrefixCertificate,
      requireClosedPrefixCertificate,
      expectedServiceId,
      expectedAllocatorLineageId,
      safeViewCoverage,
      jobBudget,
    );
  }

  private async pollRegisteredWithStore(
    store: ProjectionStore,
    serviceId: string,
    nowMs: number,
    maximumSuid?: string | null,
    closedPrefixSuid?: string | null,
    closedPrefixCertificate?: ClosedPrefixCertificate,
    requireClosedPrefixCertificate = false,
    expectedServiceId?: string,
    expectedAllocatorLineageId?: string,
    safeViewCoverage?: SafeViewCoverageContext,
    jobBudget?: number,
  ): Promise<CatchUpResult[]> {
    if (jobBudget !== undefined) requireScheduledProjectionStore(store);
    const readSuffix = createSharedSuffixReader(store);
    const safeViewAdvance = requireClosedPrefixCertificate === true;
    if (safeViewAdvance) {
      validatedClosedPrefixSuid({
        closedPrefixSuid,
        closedPrefixCertificate,
        expectedServiceId,
        expectedAllocatorLineageId,
      }, serviceId);
      validatedSafeViewCoverageMaximumSuid(safeViewCoverage, serviceId);
    }
    const tags = await store.listProjectionTags(serviceId);
    const jobs: Array<{ readonly tag: string; readonly projector: string }> = [];
    for (const tag of tags) {
      for (const projector of this.registry.registered()) {
        if (tagStateIdentityForPolledTag(tag, projector.id, this.registry) !== undefined) jobs.push({ tag, projector: projector.id });
      }
    }
    const selected = jobBudget === undefined
      ? jobs
      : await this.selectScheduledJobs(store, serviceId, jobs, maximumSuid, jobBudget);
    const results: CatchUpResult[] = [];
    let next = 0;
    const worker = async (): Promise<void> => {
      for (;;) {
        const index = next;
        next += 1;
        const job = selected[index];
        if (job === undefined) return;
        const identity = tagStateIdentityForPolledTag(job.tag, job.projector, this.registry);
        if (identity !== undefined) {
          const options = safeViewAdvance
            ? {
              maximumSuid,
              closedPrefixSuid,
              closedPrefixCertificate,
              requireClosedPrefixCertificate: true,
              expectedServiceId,
              expectedAllocatorLineageId,
              safeViewCoverage,
            }
            : { maximumSuid };
          results[index] = await catchUpOn(store, this.registry, serviceId, identity, nowMs, {}, options, readSuffix);
        }
      }
    };
    const workerCount = Math.min(MAX_LIVE_PROJECTION_CONCURRENCY, selected.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
    return results.filter((result) => result !== undefined);
  }

  private async selectScheduledJobs(
    store: ProjectionStore,
    serviceId: string,
    jobs: ReadonlyArray<{ readonly tag: string; readonly projector: string }>,
    maximumSuid: string | null | undefined,
    jobBudget: number,
  ): Promise<Array<{ readonly tag: string; readonly projector: string }>> {
    const ordered = [...jobs].sort((left, right) =>
      compareSuid(left.tag, right.tag) || compareSuid(left.projector, right.projector));
    const cursor = await store.readLiveProjectionPollCursor?.(serviceId);
    const start = cursor === undefined
      ? 0
      : ordered.findIndex((job) =>
        compareSuid(job.tag, cursor.tag) > 0
        || (job.tag === cursor.tag && compareSuid(job.projector, cursor.projector) > 0));
    const offset = start < 0 ? 0 : start;
    const rotated = [...ordered.slice(offset), ...ordered.slice(0, offset)];
    const frontier = maximumSuid === undefined
      ? await readServiceHeadSuid(store, serviceId)
      : maximumSuid;
    const selected: Array<{ readonly tag: string; readonly projector: string }> = [];
    for (const job of rotated) {
      if (selected.length >= jobBudget) break;
      const identity = tagStateIdentityForPolledTag(job.tag, job.projector, this.registry);
      if (identity === undefined) continue;
      if (maximumSuid !== null) {
        const checkpoint = await store.readProjectionCheckpoint(serviceId, projectionIdFor(identity));
        const lastSuid = checkpoint?.lastSuid ?? "";
        const caughtUp = lastSuid.length > 0 && (frontier === null || compareSuid(lastSuid, frontier) >= 0);
        if (caughtUp) continue;
      }
      selected.push(job);
    }
    const last = selected[selected.length - 1];
    // Observation-only polls (`maximumSuid === null`) must not consume the
    // advancement cursor, or blocked ticks can starve later jobs forever.
    if (last !== undefined && maximumSuid !== null) {
      await store.writeLiveProjectionPollCursor?.(serviceId, last);
    }
    return selected;
  }
}

async function readServiceHeadSuid(store: ProjectionStore, serviceId: string): Promise<string> {
  if (store.readServiceHeadSuid !== undefined) {
    return store.readServiceHeadSuid(serviceId);
  }
  return (await store.readAllEvents(serviceId, "")).at(-1)?.suid ?? "";
}

function tagStateIdentityForPolledTag(
  tag: string,
  projector: string,
  registry: ProjectorRegistry,
): TagStateIdentity | undefined {
  const parts = tag.split(":");
  if (parts.length !== 2 || parts.some((part) => part.length === 0)) {
    return undefined;
  }
  const [tagGroup, tagContent] = parts;
  return registry.resolve(projector) === undefined
    ? undefined
    : { tag, tagGroup: tagGroup!, tagContent: tagContent!, tagProjector: projector };
}
