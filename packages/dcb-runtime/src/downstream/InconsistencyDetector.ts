import type { DownstreamOutboxMessage, PipelineClock } from "./types";
import type {
  DetectorStore,
  InconsistencyClassification,
  InconsistencyFinding,
  PendingArrivalRecord,
} from "../store/types";

export const MIN_STABILITY_HORIZON_MS = 20_000;

export interface ExclusionLedgerInput {
  serviceId: string;
  attemptId: string;
  eventId: string;
  suid: string;
  tag: string;
}

export interface ExclusionLedgerPort {
  isExcludedAudited(input: ExclusionLedgerInput): Promise<boolean>;
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function binaryCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function missingPaths(pending: PendingArrivalRecord): string[] {
  const observed = new Set(pending.observedPaths);
  return pending.expectedPaths.filter((path) => !observed.has(path));
}

function finding(
  pending: PendingArrivalRecord,
  path: string,
  classification: InconsistencyClassification,
  observedAt: number,
): InconsistencyFinding {
  return {
    serviceId: pending.serviceId,
    eventId: pending.eventId,
    path,
    classification,
    firstObservedAt: pending.firstObservedAt,
    lagBoundMs: pending.lagBoundMs,
    observedAt,
  };
}

/**
 * This component owns only pending/finding facts. Event rows are written by
 * the adapter before this detector is invoked and are intentionally absent
 * from DetectorStore.
 */
export class InconsistencyDetector {
  constructor(
    private readonly store: DetectorStore,
    private readonly exclusions: ExclusionLedgerPort,
  ) {}

  async observe(message: DownstreamOutboxMessage, arrivedAt: number, dynamicLagBoundMs: number): Promise<void> {
    const pending = await this.store.upsertPending(
      { ...message, eventTags: sortedUnique(message.eventTags) },
      arrivedAt,
      Math.max(MIN_STABILITY_HORIZON_MS, dynamicLagBoundMs),
    );
    const excluded = await this.classifyKnownExclusions(pending, arrivedAt);
    await this.resolveLateArrivals(pending, arrivedAt, excluded);
  }

  async stabilize(
    clock: PipelineClock,
    serviceId?: string,
    options: { readonly pendingBudget?: number } = {},
  ): Promise<void> {
    const now = clock.now();
    if (options.pendingBudget !== undefined) {
      if (this.store.deletePending === undefined
        || this.store.readPending === undefined
        || this.store.isPendingSettled === undefined
        || this.store.readStabilizeCursor === undefined
        || this.store.writeStabilizeCursor === undefined
        || this.store.listOpenMissingFindings === undefined) {
        throw new Error("scheduled stabilize requires pending settlement, keyed reads, and durable cursor methods");
      }
    }
    const listed = await this.store.listPending(serviceId);
    const incomplete: PendingArrivalRecord[] = [];
    for (const pending of listed) {
      if (missingPaths(pending).length === 0) {
        await this.settleFullyObserved(pending, now);
        continue;
      }
      incomplete.push(pending);
    }
    const budget = options.pendingBudget;
    const page = budget === undefined
      ? incomplete
      : await this.pageIncomplete(incomplete, serviceId, budget);
    for (const pending of page) {
      const current = await this.currentPending(pending.serviceId, pending.eventId);
      if (current === undefined) continue;
      if (missingPaths(current).length === 0) {
        await this.settleFullyObserved(current, now);
        continue;
      }
      const excluded = await this.classifyKnownExclusions(current, now);
      const missing = missingPaths(current);
      if (missing.length === 0) continue;
      if (now < current.firstObservedAt + Math.max(MIN_STABILITY_HORIZON_MS, current.lagBoundMs)) {
        continue;
      }
      for (const path of missing) {
        if (excluded.has(path)) continue;
        const latest = await this.currentPending(current.serviceId, current.eventId);
        if (latest === undefined || !missingPaths(latest).includes(path)) {
          await this.resolveMissingIfObserved(current, path, now);
          continue;
        }
        await this.store.appendFinding(finding(latest, path, "MISSING_STABLE", now));
        const after = await this.currentPending(current.serviceId, current.eventId);
        if (after === undefined || !missingPaths(after).includes(path)) {
          await this.resolveMissingIfObserved(latest, path, now);
        }
      }
    }
    if (budget !== undefined && page.length > 0 && serviceId !== undefined) {
      await this.store.writeStabilizeCursor?.(serviceId, page[page.length - 1]!.eventId);
    }
    await this.resolveOrphanMissingFindings(serviceId, now);
  }

  private async currentPending(serviceId: string, eventId: string): Promise<PendingArrivalRecord | undefined> {
    if (this.store.readPending !== undefined) {
      return this.store.readPending(serviceId, eventId);
    }
    return (await this.store.listPending(serviceId)).find((row) => row.eventId === eventId);
  }

  private async settleFullyObserved(pending: PendingArrivalRecord, now: number): Promise<void> {
    const excluded = await this.classifyKnownExclusions(pending, now);
    await this.resolveLateArrivals(pending, now, excluded);
    await this.store.deletePending?.(pending.serviceId, pending.eventId);
  }

  private async resolveMissingIfObserved(
    pending: PendingArrivalRecord,
    path: string,
    observedAt: number,
  ): Promise<void> {
    const current = await this.currentPending(pending.serviceId, pending.eventId);
    if (current !== undefined && missingPaths(current).includes(path)) return;
    if (current === undefined
      && (this.store.isPendingSettled === undefined
        || !(await this.store.isPendingSettled(pending.serviceId, pending.eventId)))) {
      return;
    }
    if (await this.store.hasFinding(pending.serviceId, pending.eventId, path, "MISSING_STABLE")
      && !(await this.store.hasFinding(pending.serviceId, pending.eventId, path, "RESOLVED_LATE"))) {
      await this.store.appendFinding(finding(pending, path, "RESOLVED_LATE", observedAt));
    }
  }

  private async resolveOrphanMissingFindings(
    serviceId: string | undefined,
    observedAt: number,
  ): Promise<void> {
    const pendingKeys = new Set(
      (await this.store.listPending(serviceId)).map((row) => `${row.serviceId}:${row.eventId}`),
    );
    let findings: InconsistencyFinding[];
    const resolved = new Set<string>();
    if (this.store.listOpenMissingFindings !== undefined) {
      findings = await this.store.listOpenMissingFindings(serviceId);
    } else {
      const listed = await this.store.listFindings(serviceId);
      findings = listed.filter((item) => item.classification === "MISSING_STABLE");
      for (const item of listed) {
        if (item.classification === "RESOLVED_LATE") {
          resolved.add(`${item.serviceId}:${item.eventId}:${item.path}`);
        }
      }
    }
    for (const item of findings) {
      if (item.classification !== "MISSING_STABLE") continue;
      if (pendingKeys.has(`${item.serviceId}:${item.eventId}`)) continue;
      if (resolved.has(`${item.serviceId}:${item.eventId}:${item.path}`)) continue;
      const current = await this.currentPending(item.serviceId, item.eventId);
      if (current !== undefined) continue;
      if (this.store.isPendingSettled === undefined
        || !(await this.store.isPendingSettled(item.serviceId, item.eventId))) {
        continue;
      }
      await this.store.appendFinding({ ...item, classification: "RESOLVED_LATE", observedAt });
    }
  }

  private async pageIncomplete(
    incomplete: readonly PendingArrivalRecord[],
    serviceId: string | undefined,
    budget: number,
  ): Promise<PendingArrivalRecord[]> {
    if (incomplete.length === 0 || budget <= 0) return [];
    const ordered = [...incomplete].sort((left, right) =>
      binaryCompare(left.serviceId, right.serviceId) || binaryCompare(left.eventId, right.eventId));
    const cursor = serviceId === undefined ? undefined : await this.store.readStabilizeCursor?.(serviceId);
    const start = cursor === undefined
      ? 0
      : ordered.findIndex((pending) => binaryCompare(pending.eventId, cursor) > 0);
    const offset = start < 0 ? 0 : start;
    const rotated = [...ordered.slice(offset), ...ordered.slice(0, offset)];
    return rotated.slice(0, budget);
  }

  private async classifyKnownExclusions(pending: PendingArrivalRecord, observedAt: number): Promise<Set<string>> {
    const excluded = new Set<string>();
    for (const path of missingPaths(pending)) {
      if (await this.exclusions.isExcludedAudited({
        serviceId: pending.serviceId,
        attemptId: pending.attemptId,
        eventId: pending.eventId,
        suid: pending.suid,
        tag: path,
      })) {
        excluded.add(path);
        await this.store.appendFinding(finding(pending, path, "EXCLUDED_AUDITED", observedAt));
      }
    }
    return excluded;
  }

  private async resolveLateArrivals(
    pending: PendingArrivalRecord,
    observedAt: number,
    excluded: ReadonlySet<string>,
  ): Promise<void> {
    if (missingPaths(pending).length !== 0) {
      return;
    }
    for (const path of pending.expectedPaths) {
      if (!excluded.has(path) && await this.store.hasFinding(
        pending.serviceId,
        pending.eventId,
        path,
        "MISSING_STABLE",
      )) {
        await this.store.appendFinding(finding(pending, path, "RESOLVED_LATE", observedAt));
      }
    }
  }
}
