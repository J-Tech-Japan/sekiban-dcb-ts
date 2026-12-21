import { createExecutionContext, createScheduledController, env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error Vite raw asset import
import migration from "../migrations/d1/g32/0001_dcb_events.sql?raw";
import { createCloudflareOnlyRuntimeWorker, type CloudflareOnlyEnv } from "../packages/dcb-runtime/src/cloudflare";
import { D1EventStore } from "../packages/dcb-runtime/src/d1";
import { createRuntimeWorker, type Env as PortableEnv } from "../packages/dcb-runtime/src/index";
import { InconsistencyDetector, MIN_STABILITY_HORIZON_MS } from "../packages/dcb-runtime/src/downstream/InconsistencyDetector";
import type { DownstreamOutboxMessage } from "../packages/dcb-runtime/src/downstream/types";
import { pollLiveProjections } from "../packages/dcb-runtime/src/projection/LiveProjectionWorker";
import { ProjectionRuntime } from "../packages/dcb-runtime/src/projection/ProjectionRuntime";
import { ProjectorRegistry, type ProjectionEvent, type TagStateProjector } from "../packages/dcb-runtime/src/projection/ProjectorRegistry";
import { PostgresEventStore } from "../packages/dcb-runtime/src/store/PostgresEventStore";
import {
  CosmosClientError,
  CosmosEventStore,
  DEFAULT_COSMOS_CONTAINERS,
  type CosmosDocumentClient,
  type CosmosDocumentRecord,
} from "../packages/dcb-runtime/src/store/CosmosEventStore";
import type {
  InconsistencyFinding,
  PendingArrivalRecord,
  PipelineStore,
  ProjectionCheckpoint,
  ProjectionCheckpointAdvance,
  StoredEvent,
} from "../packages/dcb-runtime/src/store/types";
import { applyG44D1Migration } from "./helpers/g44-d1-migration";
import { g32EventId, g32Message, g32StoredEvent, g32Suid, withG44FixtureFacts } from "./helpers/g32-fixtures";

function projector(id: string): TagStateProjector {
  return {
    id,
    tagPayloadName: `${id}State`,
    projectorVersion: "1",
    initialState: () => 0,
    apply: (state: unknown, event: ProjectionEvent) => {
      void event;
      return state;
    },
    serializeState: (state: unknown) => JSON.stringify(state),
    deserializeState: (value: string) => JSON.parse(value) as unknown,
    payload: (state: unknown) => JSON.stringify(state),
    version: () => 0,
  };
}

const registry = new ProjectorRegistry([projector("RoomProjector")]);

function memoryStore(input: {
  readonly events?: StoredEvent[];
  readonly tags?: string[];
  readonly pending?: PendingArrivalRecord[];
}): PipelineStore & {
  suffixReads: string[];
  pendingRows: Map<string, PendingArrivalRecord>;
  settled: Map<string, PendingArrivalRecord>;
  findings: InconsistencyFinding[];
  failLate: boolean;
  hasFindingCalls: number;
  listPendingCalls: number;
} {
  const events = input.events ?? [];
  const tags = input.tags ?? [];
  const checkpoints = new Map<string, ProjectionCheckpoint>();
  const pendingRows = new Map((input.pending ?? []).map((row) => [`${row.serviceId}:${row.eventId}`, row]));
  const settled = new Map<string, PendingArrivalRecord>();
  const findings: InconsistencyFinding[] = [];
  let stabilizeCursor: string | undefined;
  let liveCursor: { tag: string; projector: string } | undefined;
  const suffixReads: string[] = [];
  const store = {
    suffixReads,
    pendingRows,
    settled,
    findings,
    failLate: false,
    hasFindingCalls: 0,
    listPendingCalls: 0,
    initialize: async () => undefined,
    readAllEvents: async (_serviceId: string, since: string) => {
      suffixReads.push(since);
      return events.filter((event) => event.suid > since);
    },
    readServiceHeadSuid: async () => events.reduce((head, event) => (event.suid > head ? event.suid : head), ""),
    currentLagBound: async () => 0,
    listProjectionTags: async () => tags,
    readProjectionCheckpoint: async (_serviceId: string, projectionId: string) => checkpoints.get(projectionId),
    advanceProjectionCheckpoint: async (advance: ProjectionCheckpointAdvance) => {
      const current = checkpoints.get(advance.projectionId);
      const expected = current?.lastSuid ?? null;
      if (expected !== advance.expectedLastSuid) return false;
      checkpoints.set(advance.projectionId, {
        serviceId: advance.serviceId,
        projectionId: advance.projectionId,
        lastSuid: advance.lastSuid,
        stateJson: advance.stateJson,
        version: advance.version,
        updatedAt: advance.updatedAt,
      });
      return true;
    },
    projectionLag: async () => ({
      serviceId: "g178",
      projectionId: "fixture",
      tag: "room:one",
      checkpointSuid: "",
      headSuid: "",
      behindEvents: 0,
    }),
    appendDeliveryIncident: async () => undefined,
    upsertPending: async (message: DownstreamOutboxMessage, firstObservedAt: number, lagBoundMs: number) => {
      const key = `${message.serviceId}:${message.eventId}`;
      const already = settled.get(key);
      if (already !== undefined) return already;
      const existing = pendingRows.get(key);
      const next: PendingArrivalRecord = existing === undefined
        ? {
          serviceId: message.serviceId,
          attemptId: message.attemptId,
          eventId: message.eventId,
          suid: message.suid,
          expectedPaths: [...message.eventTags].sort(),
          observedPaths: [message.tag],
          firstObservedAt,
          lagBoundMs,
        }
        : {
          ...existing,
          expectedPaths: [...new Set([...existing.expectedPaths, ...message.eventTags])].sort(),
          observedPaths: [...new Set([...existing.observedPaths, message.tag])].sort(),
          lagBoundMs: Math.max(existing.lagBoundMs, lagBoundMs),
        };
      pendingRows.set(key, next);
      return next;
    },
    listPending: async (serviceId?: string) => {
      store.listPendingCalls += 1;
      return [...pendingRows.values()]
        .filter((row) => serviceId === undefined || row.serviceId === serviceId)
        .filter((row) => !settled.has(`${row.serviceId}:${row.eventId}`))
        .sort((left, right) => left.eventId.localeCompare(right.eventId));
    },
    readPending: async (serviceId: string, eventId: string) => {
      const key = `${serviceId}:${eventId}`;
      if (settled.has(key)) {
        pendingRows.delete(key);
        return undefined;
      }
      return pendingRows.get(key);
    },
    isPendingSettled: async (serviceId: string, eventId: string) => settled.has(`${serviceId}:${eventId}`),
    listOpenMissingFindings: async (serviceId?: string) => {
      const resolved = new Set(
        findings
          .filter((finding) => finding.classification === "RESOLVED_LATE")
          .map((finding) => `${finding.serviceId}:${finding.eventId}:${finding.path}`),
      );
      return findings.filter((finding) =>
        finding.classification === "MISSING_STABLE"
        && (serviceId === undefined || finding.serviceId === serviceId)
        && !resolved.has(`${finding.serviceId}:${finding.eventId}:${finding.path}`));
    },
    deletePending: async (serviceId: string, eventId: string) => {
      const key = `${serviceId}:${eventId}`;
      const row = pendingRows.get(key);
      if (row !== undefined) settled.set(key, row);
      pendingRows.delete(key);
    },
    readStabilizeCursor: async () => stabilizeCursor,
    writeStabilizeCursor: async (_serviceId: string, eventId: string) => {
      stabilizeCursor = eventId;
    },
    readLiveProjectionPollCursor: async () => liveCursor,
    writeLiveProjectionPollCursor: async (_serviceId: string, cursor: { tag: string; projector: string }) => {
      liveCursor = cursor;
    },
    appendFinding: async (finding: InconsistencyFinding) => {
      if (store.failLate && finding.classification === "RESOLVED_LATE") {
        throw new Error("injected RESOLVED_LATE failure");
      }
      if (findings.some((existing) =>
        existing.serviceId === finding.serviceId
        && existing.eventId === finding.eventId
        && existing.path === finding.path
        && existing.classification === finding.classification)) {
        return;
      }
      findings.push(finding);
    },
    hasFinding: async (serviceId: string, eventId: string, path: string, classification: InconsistencyFinding["classification"]) => {
      store.hasFindingCalls += 1;
      return findings.some((finding) =>
        finding.serviceId === serviceId
        && finding.eventId === eventId
        && finding.path === path
        && finding.classification === classification);
    },
    listFindings: async (serviceId?: string, eventId?: string) => findings.filter((finding) =>
      (serviceId === undefined || finding.serviceId === serviceId)
      && (eventId === undefined || finding.eventId === eventId)),
    hasDeliveryIncident: async () => false,
    listDeliveryIncidents: async () => [],
    recordDelivery: async () => {
      throw new Error("unused");
    },
  };
  return store as unknown as PipelineStore & typeof store;
}

function pending(serviceId: string, eventId: string, observed: string[], expected: string[]): PendingArrivalRecord {
  return {
    serviceId,
    attemptId: `${eventId}-attempt`,
    eventId,
    suid: g32Suid(eventId),
    expectedPaths: expected,
    observedPaths: observed,
    firstObservedAt: 1_000,
    lagBoundMs: MIN_STABILITY_HORIZON_MS,
  };
}

function database(): D1Database {
  const binding = (env as unknown as { D1?: D1Database }).D1;
  if (binding === undefined) throw new Error("D1 binding is required");
  return binding;
}

type JsonObject = Record<string, unknown>;

class G178CosmosMemoryClient implements CosmosDocumentClient {
  private readonly rows = new Map<string, { document: JsonObject; etag: string }>();
  private etag = 0;
  failNextPendingDelete = false;

  async initialize(): Promise<void> {}

  private key(container: string, partitionKey: string, id: string): string {
    return `${container}\u0000${partitionKey}\u0000${id}`;
  }

  async read<T extends JsonObject>(container: string, id: string, partitionKey: string): Promise<CosmosDocumentRecord<T> | undefined> {
    const row = this.rows.get(this.key(container, partitionKey, id));
    return row === undefined ? undefined : { document: JSON.parse(JSON.stringify(row.document)) as T, etag: row.etag };
  }

  async create<T extends JsonObject>(container: string, document: T, partitionKey: string): Promise<CosmosDocumentRecord<T>> {
    const key = this.key(container, partitionKey, String(document.id));
    if (this.rows.has(key)) throw new CosmosClientError(409, "duplicate document");
    const row = { document: JSON.parse(JSON.stringify(document)) as JsonObject, etag: `W/"${++this.etag}"` };
    this.rows.set(key, row);
    return { document: JSON.parse(JSON.stringify(row.document)) as T, etag: row.etag };
  }

  async replace<T extends JsonObject>(container: string, document: T, partitionKey: string, etag?: string): Promise<boolean> {
    const key = this.key(container, partitionKey, String(document.id));
    const current = this.rows.get(key);
    if (current === undefined || (etag !== undefined && current.etag !== etag)) return false;
    this.rows.set(key, { document: JSON.parse(JSON.stringify(document)) as JsonObject, etag: `W/"${++this.etag}"` });
    return true;
  }

  async delete(container: string, id: string, partitionKey: string): Promise<boolean> {
    if (this.failNextPendingDelete && container === DEFAULT_COSMOS_CONTAINERS.pendingArrivals && !id.includes("settled")) {
      this.failNextPendingDelete = false;
      throw new Error("injected Cosmos pending delete failure");
    }
    return this.rows.delete(this.key(container, partitionKey, id));
  }

  async query<T extends JsonObject>(
    container: string,
    query: string,
    parameters: readonly { name: string; value: unknown }[],
    partitionKey?: string,
  ): Promise<CosmosDocumentRecord<T>[]> {
    const serviceId = parameters.find((parameter) => parameter.name === "@serviceId")?.value;
    const rows: CosmosDocumentRecord<T>[] = [];
    for (const [key, row] of this.rows) {
      if (!key.startsWith(`${container}\u0000`)) continue;
      if (query.includes("IS_DEFINED(c.sortableUniqueId)") && typeof row.document.sortableUniqueId !== "string") continue;
      if (partitionKey !== undefined && row.document.serviceId !== partitionKey) continue;
      if (serviceId !== undefined && row.document.serviceId !== serviceId) continue;
      if (query.includes("c.kind = \"settled\"") && row.document.kind !== "settled") continue;
      if (query.includes("c.kind = \"pending\"") && row.document.kind === "settled") continue;
      rows.push({ document: JSON.parse(JSON.stringify(row.document)) as T, etag: row.etag });
    }
    if (query.includes("ORDER BY c.sortableUniqueId DESC")) {
      rows.sort((left, right) => String(right.document.sortableUniqueId).localeCompare(String(left.document.sortableUniqueId)));
    }
    if (query.includes("SELECT TOP 1")) return rows.slice(0, 1);
    return rows;
  }

  peek(container: string, partitionKey: string, id: string): JsonObject | undefined {
    return this.rows.get(this.key(container, partitionKey, id))?.document;
  }
}

describe("SDT-G178 scheduled tick cost", () => {
  beforeAll(async () => {
    const statements = (migration as string).replace(/^\s*--.*$/gm, "")
      .split(";")
      .map((statement) => statement.trim())
      .filter(Boolean);
    await database().batch(statements.map((statement) => database().prepare(statement)));
    await applyG44D1Migration(database());
  });

  it("lists pending rows for the scheduled service only and deletes a settled row after late resolution", async () => {
    const store = memoryStore({
      pending: [
        pending("svc-a", "keep-a", ["room:a"], ["room:a", "room:b"]),
        pending("svc-b", "other", ["room:a"], ["room:a", "room:b"]),
      ],
    });
    const detector = new InconsistencyDetector(store, { isExcludedAudited: async () => false });
    await detector.stabilize({ now: () => 1_000 + MIN_STABILITY_HORIZON_MS }, "svc-a", { pendingBudget: 32 });
    expect((await store.listFindings("svc-a")).map((finding) => finding.classification)).toEqual(["MISSING_STABLE"]);
    expect((await store.listPending("svc-b")).map((row) => row.eventId)).toEqual(["other"]);

    const settled = pending("svc-a", "done", ["room:a", "room:b"], ["room:a", "room:b"]);
    store.pendingRows.set("svc-a:done", settled);
    store.findings.push({
      serviceId: "svc-a",
      eventId: "done",
      path: "room:b",
      classification: "MISSING_STABLE",
      firstObservedAt: 1_000,
      lagBoundMs: MIN_STABILITY_HORIZON_MS,
      observedAt: 30_000,
    });
    await detector.stabilize({ now: () => 40_000 }, "svc-a");
    expect(await store.listPending("svc-a")).toEqual([
      expect.objectContaining({ eventId: "keep-a" }),
    ]);
    expect(store.settled.has("svc-a:done")).toBe(true);
    expect((await store.listFindings("svc-a", "done")).map((finding) => finding.classification)).toEqual([
      "MISSING_STABLE",
      "RESOLVED_LATE",
    ]);
  });

  it("leaves a fully observed row when RESOLVED_LATE fails, then deletes it on retry", async () => {
    const store = memoryStore({
      pending: [pending("svc", "late", ["room:a", "room:b"], ["room:a", "room:b"])],
    });
    store.findings.push({
      serviceId: "svc",
      eventId: "late",
      path: "room:b",
      classification: "MISSING_STABLE",
      firstObservedAt: 1_000,
      lagBoundMs: MIN_STABILITY_HORIZON_MS,
      observedAt: 30_000,
    });
    const detector = new InconsistencyDetector(store, { isExcludedAudited: async () => false });
    store.failLate = true;
    await expect(detector.stabilize({ now: () => 40_000 }, "svc")).rejects.toThrow(/RESOLVED_LATE/);
    expect((await store.listPending("svc")).map((row) => row.eventId)).toEqual(["late"]);
    store.failLate = false;
    await detector.stabilize({ now: () => 40_001 }, "svc");
    expect(await store.listPending("svc")).toEqual([]);
  });

  it("does not emit MISSING_STABLE after a duplicate delivery of a settled event", async () => {
    const store = memoryStore({});
    const detector = new InconsistencyDetector(store, { isExcludedAudited: async () => false });
    const tags = ["room:a", "room:b"];
    const first = g32Message({
      serviceId: "svc",
      tag: tags[0]!,
      eventId: g32EventId("dup"),
      suid: g32Suid("dup"),
      eventTags: tags,
    });
    await detector.observe(first, 1_000, 0);
    await detector.observe({ ...first, tag: tags[1]! }, 1_100, 0);
    await detector.stabilize({ now: () => 1_200 }, "svc");
    expect(await store.listPending("svc")).toEqual([]);
    await detector.observe(first, 50_000, 0);
    await detector.stabilize({ now: () => 50_000 + MIN_STABILITY_HORIZON_MS }, "svc");
    expect(await store.listFindings("svc", first.eventId)).toEqual([]);
  });

  it("keeps an incomplete row and can still emit MISSING_STABLE after the horizon", async () => {
    const store = memoryStore({
      pending: [pending("svc", "missing", ["room:a"], ["room:a", "room:b"])],
    });
    const detector = new InconsistencyDetector(store, { isExcludedAudited: async () => false });
    await detector.stabilize({ now: () => 1_000 + MIN_STABILITY_HORIZON_MS }, "svc");
    expect((await store.listPending("svc")).map((row) => row.eventId)).toEqual(["missing"]);
    expect((await store.listFindings("svc")).map((finding) => finding.classification)).toEqual(["MISSING_STABLE"]);
  });

  it("pages mixed-case incomplete pending ids with binary cursor order", async () => {
    const rows = [
      ...Array.from({ length: 32 }, (_, index) =>
        pending("svc", `B${String(index).padStart(2, "0")}`, ["room:a"], ["room:a", "room:b"])),
      pending("svc", "a-last", ["room:a"], ["room:a", "room:b"]),
    ];
    const store = memoryStore({ pending: rows });
    const detector = new InconsistencyDetector(store, { isExcludedAudited: async () => false });
    const now = 1_000 + MIN_STABILITY_HORIZON_MS;
    await detector.stabilize({ now: () => now }, "svc", { pendingBudget: 32 });
    expect(new Set((await store.listFindings("svc")).map((finding) => finding.eventId)).size).toBe(32);
    await detector.stabilize({ now: () => now }, "svc", { pendingBudget: 32 });
    expect([...new Set((await store.listFindings("svc")).map((finding) => finding.eventId))].sort()).toEqual(
      rows.map((row) => row.eventId).sort(),
    );
  });

  it("pages incomplete pending rows so later rows are examined on a later stabilize", async () => {
    const rows = Array.from({ length: 34 }, (_, index) =>
      pending("svc", `event-${String(index).padStart(2, "0")}`, ["room:a"], ["room:a", "room:b"]));
    const store = memoryStore({ pending: rows });
    const detector = new InconsistencyDetector(store, { isExcludedAudited: async () => false });
    const now = 1_000 + MIN_STABILITY_HORIZON_MS;
    await detector.stabilize({ now: () => now }, "svc", { pendingBudget: 32 });
    expect(new Set((await store.listFindings("svc")).map((finding) => finding.eventId)).size).toBe(32);
    await detector.stabilize({ now: () => now }, "svc", { pendingBudget: 32 });
    expect([...new Set((await store.listFindings("svc")).map((finding) => finding.eventId))].sort()).toEqual(
      rows.map((row) => row.eventId).sort(),
    );
  });

  it("advances at most 4 behind live jobs, rotates, and skips caught-up jobs", async () => {
    const tags = ["room:a", "room:b", "room:c", "room:d", "room:e", "room:f"];
    const events = tags.map((tag, index) => g32StoredEvent(g32Message({
      serviceId: "svc",
      tag,
      eventId: g32EventId(`job-${index}`),
      suid: g32Suid(`job-${index + 1}`),
      eventTags: [tag],
    })));
    const store = memoryStore({ events, tags });
    const first = await pollLiveProjections({}, {
      store,
      serviceId: "svc",
      registry,
      clock: { now: () => Date.now() },
      jobBudget: 4,
    });
    expect(first).toHaveLength(4);
    const second = await pollLiveProjections({}, {
      store,
      serviceId: "svc",
      registry,
      clock: { now: () => Date.now() },
      jobBudget: 4,
    });
    expect(second.map((result) => result.tag).sort()).toEqual(["room:e", "room:f"]);
    const third = await pollLiveProjections({}, {
      store,
      serviceId: "svc",
      registry,
      clock: { now: () => Date.now() },
      jobBudget: 4,
    });
    expect(third).toHaveLength(0);
  });

  it("rotates when successive ticks keep receiving arrivals", async () => {
    const tags = ["room:a", "room:b", "room:c", "room:d", "room:e"];
    const events: StoredEvent[] = tags.map((tag, index) => g32StoredEvent(g32Message({
      serviceId: "svc",
      tag,
      eventId: g32EventId(`rot-${index}`),
      suid: g32Suid(`rot-${index + 1}`),
      eventTags: [tag],
    })));
    const store = memoryStore({ events, tags });
    await pollLiveProjections({}, { store, serviceId: "svc", registry, clock: { now: () => Date.now() }, jobBudget: 4 });
    events.push(g32StoredEvent(g32Message({
      serviceId: "svc",
      tag: "room:a",
      eventId: g32EventId("rot-new"),
      suid: g32Suid("rot-99"),
      eventTags: ["room:a"],
    })));
    const second = await pollLiveProjections({}, {
      store,
      serviceId: "svc",
      registry,
      clock: { now: () => Date.now() },
      jobBudget: 4,
    });
    expect(second.map((result) => result.tag)).toContain("room:e");
    expect(second.map((result) => result.tag)).not.toEqual(["room:a", "room:b", "room:c", "room:d"]);
  });

  it("walks non-tag events while catching up and honours maximumSuid three-state", async () => {
    const own = g32StoredEvent(g32Message({
      serviceId: "svc",
      tag: "room:a",
      eventId: g32EventId("own"),
      suid: g32Suid(2),
      eventTags: ["room:a"],
    }));
    const foreign = g32StoredEvent(g32Message({
      serviceId: "svc",
      tag: "room:z",
      eventId: g32EventId("foreign"),
      suid: g32Suid(1),
      eventTags: ["room:z"],
    }));
    const store = memoryStore({ events: [foreign, own], tags: ["room:a"] });
    const runtime = new ProjectionRuntime(store, registry);
    const unbounded = await runtime.catchUp("svc", {
      tag: "room:a",
      tagGroup: "room",
      tagContent: "a",
      tagProjector: "RoomProjector",
    }, Date.now());
    expect(unbounded.advancedSourceEvents).toBe(2);
    expect(unbounded.appliedEvents).toBe(1);
    expect(unbounded.checkpoint?.lastSuid).toBe(own.suid);

    const blockedStore = memoryStore({ events: [foreign, own], tags: ["room:a"] });
    const blocked = await new ProjectionRuntime(blockedStore, registry).catchUp("svc", {
      tag: "room:a",
      tagGroup: "room",
      tagContent: "a",
      tagProjector: "RoomProjector",
    }, Date.now(), {}, { maximumSuid: null });
    expect(blocked.advancedSourceEvents).toBe(0);

    const fencedStore = memoryStore({ events: [foreign, own], tags: ["room:a"] });
    const fenced = await new ProjectionRuntime(fencedStore, registry).catchUp("svc", {
      tag: "room:a",
      tagGroup: "room",
      tagContent: "a",
      tagProjector: "RoomProjector",
    }, Date.now(), {}, { maximumSuid: foreign.suid });
    expect(fenced.checkpoint?.lastSuid).toBe(foreign.suid);
  });

  it("shares one suffix read for jobs that share a checkpoint and rereads after CAS refresh", async () => {
    const events = [1, 2].map((index) => g32StoredEvent(g32Message({
      serviceId: "svc",
      tag: "room:a",
      eventId: g32EventId(`share-${index}`),
      suid: g32Suid(`share-${index}`),
      eventTags: ["room:a"],
    })));
    const store = memoryStore({ events, tags: ["room:a", "room:b"] });
    await pollLiveProjections({}, {
      store,
      serviceId: "svc",
      registry,
      clock: { now: () => Date.now() },
    });
    const emptyCursorReads = store.suffixReads.filter((since) => since === "");
    expect(emptyCursorReads.length).toBe(1);

    let reads = 0;
    const racing = memoryStore({ events, tags: ["room:a"] });
    const originalAdvance = racing.advanceProjectionCheckpoint.bind(racing);
    racing.advanceProjectionCheckpoint = async (advance) => {
      reads += 1;
      if (reads === 1) {
        await originalAdvance({ ...advance, lastSuid: events[0]!.suid });
        return false;
      }
      return originalAdvance(advance);
    };
    racing.readAllEvents = async (serviceId, since) => {
      racing.suffixReads.push(since);
      return events.filter((event) => event.suid > since);
    };
    await new ProjectionRuntime(racing, registry).catchUp("svc", {
      tag: "room:a",
      tagGroup: "room",
      tagContent: "a",
      tagProjector: "RoomProjector",
    }, Date.now());
    expect(racing.suffixReads).toContain("");
    expect(racing.suffixReads).toContain(events[0]!.suid);
  });

  it("does not issue one arrival query per event on D1 readAllEvents", async () => {
    const queries: string[] = [];
    const raw = database();
    const wrapped = {
      prepare(sql: string) {
        queries.push(sql);
        return raw.prepare(sql);
      },
      batch: raw.batch.bind(raw),
      exec: raw.exec.bind(raw),
    } as unknown as D1Database;
    const store = new D1EventStore(wrapped);
    await store.initialize();
    const serviceId = `g178-batch-${crypto.randomUUID()}`;
    for (let index = 0; index < 5; index += 1) {
      const tag = `room:batch${index}`;
      await store.recordDelivery(withG44FixtureFacts(g32Message({
        serviceId,
        tag,
        eventId: g32EventId(`${serviceId}-${index}`),
        suid: g32Suid(`${serviceId}-${index}`),
        eventTags: [tag],
        allocatorLineageId: "g178-lineage",
      })), 2_000 + index);
    }
    queries.length = 0;
    const events = await store.readAllEvents(serviceId, "");
    expect(events).toHaveLength(5);
    const arrivalQueries = queries.filter((sql) => sql.includes("serialized_dcb_event_arrivals"));
    expect(arrivalQueries.length).toBe(1);
    expect(arrivalQueries.length).toBeLessThan(events.length);
  });

  it("keeps a 26-job scheduled poll well below unbounded per-job suffix rereads", async () => {
    const tags = Array.from({ length: 26 }, (_, index) => `room:t${String(index).padStart(2, "0")}`);
    const events = tags.map((tag, index) => g32StoredEvent(g32Message({
      serviceId: "svc",
      tag,
      eventId: g32EventId(`cost-${index}`),
      suid: g32Suid(`cost-${index + 1}`),
      eventTags: [tag],
    })));
    const unbounded = memoryStore({ events: [...events], tags: [...tags] });
    const unboundedResults = await pollLiveProjections({}, {
      store: unbounded,
      serviceId: "svc",
      registry,
      clock: { now: () => Date.now() },
    });
    const bounded = memoryStore({ events: [...events], tags: [...tags] });
    const boundedResults = await pollLiveProjections({}, {
      store: bounded,
      serviceId: "svc",
      registry,
      clock: { now: () => Date.now() },
      jobBudget: 4,
    });
    expect(unboundedResults).toHaveLength(26);
    expect(boundedResults).toHaveLength(4);
    expect(bounded.suffixReads.length).toBeLessThan(unboundedResults.length);
    expect(bounded.suffixReads.length).toBeLessThan(26);
  });

  it("does not reuse a suffix cache across polls on one ProjectionRuntime", async () => {
    const events: StoredEvent[] = [];
    const store = memoryStore({ events, tags: ["room:a"] });
    const runtime = new ProjectionRuntime(store, registry);
    await runtime.pollRegistered("svc", Date.now());
    events.push(g32StoredEvent(g32Message({
      serviceId: "svc",
      tag: "room:a",
      eventId: g32EventId("later"),
      suid: g32Suid("later"),
      eventTags: ["room:a"],
    })));
    const second = await runtime.pollRegistered("svc", Date.now());
    expect(second[0]?.advancedSourceEvents).toBe(1);
    expect(second[0]?.checkpoint?.lastSuid).toBe(events[0]!.suid);
  });

  it("does not leave an unresolved MISSING_STABLE after concurrent settlement", async () => {
    const store = memoryStore({
      pending: [pending("svc", "race", ["room:a"], ["room:a", "room:b"])],
    });
    const detector = new InconsistencyDetector(store, { isExcludedAudited: async () => false });
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let firstList = true;
    const originalList = store.listPending.bind(store);
    store.listPending = async (serviceId?: string) => {
      const snapshot = await originalList(serviceId);
      if (firstList) {
        firstList = false;
        await blocked;
      }
      return snapshot;
    };
    const stale = detector.stabilize({ now: () => 1_000 + MIN_STABILITY_HORIZON_MS }, "svc");
    await Promise.resolve();
    const current = store.pendingRows.get("svc:race");
    expect(current).toBeDefined();
    store.pendingRows.set("svc:race", { ...current!, observedPaths: ["room:a", "room:b"] });
    await detector.stabilize({ now: () => 1_000 + MIN_STABILITY_HORIZON_MS }, "svc");
    release();
    await stale;
    expect(await originalList("svc")).toEqual([]);
    const findings = await store.listFindings("svc", "race");
    const missing = findings.filter((finding) => finding.classification === "MISSING_STABLE");
    for (const finding of missing) {
      expect(findings.some((item) =>
        item.path === finding.path && item.classification === "RESOLVED_LATE")).toBe(true);
    }
  });

  it("does not resurrect a settled D1 pending row when a duplicate races settlement", async () => {
    const serviceId = `g178-race-${crypto.randomUUID()}`;
    const tags = ["room:a", "room:b"];
    const first = withG44FixtureFacts(g32Message({
      serviceId,
      tag: tags[0]!,
      eventId: g32EventId(`${serviceId}-dup`),
      suid: g32Suid(`${serviceId}-dup`),
      eventTags: tags,
      allocatorLineageId: "g178-lineage",
    }));
    const plain = new D1EventStore(database());
    await plain.initialize();
    const observer = new InconsistencyDetector(plain, { isExcludedAudited: async () => false });
    await observer.observe(first, 1_000, 0);
    await observer.observe({ ...first, tag: tags[1]! }, 1_100, 0);
    let raced = false;
    const racing = new D1EventStore(database(), {
      beforeBatch: async (operation, statements) => {
        if (operation === "upsertPending" && !raced) {
          raced = true;
          const settler = new D1EventStore(database());
          await settler.initialize();
          await new InconsistencyDetector(settler, { isExcludedAudited: async () => false })
            .stabilize({ now: () => 1_200 }, serviceId);
        }
        return statements;
      },
    });
    await racing.initialize();
    await racing.upsertPending(first, 50_000, MIN_STABILITY_HORIZON_MS);
    expect(await plain.listPending(serviceId)).toEqual([]);
    await observer.stabilize({ now: () => 50_000 + MIN_STABILITY_HORIZON_MS }, serviceId);
    expect((await plain.listFindings(serviceId, first.eventId))
      .filter((finding) => finding.classification === "MISSING_STABLE")).toEqual([]);
  });

  it("does not issue one arrival query per event on Postgres readAllEvents", async () => {
    const url = (env as unknown as { POSTGRES_URL?: string }).POSTGRES_URL;
    if (url === undefined || url.length === 0) throw new Error("POSTGRES_URL is required");
    const store = new PostgresEventStore(url);
    await store.initialize();
    const serviceId = `g178-pg-${crypto.randomUUID()}`.slice(0, 64);
    for (let index = 0; index < 5; index += 1) {
      const tag = `room:pg${index}`;
      await store.recordDelivery(withG44FixtureFacts(g32Message({
        serviceId,
        tag,
        eventId: g32EventId(`${serviceId}-${index}`),
        suid: g32Suid(`${serviceId}-${index}`),
        eventTags: [tag],
        allocatorLineageId: "g178-lineage",
      })), 2_000 + index);
    }
    const queries: string[] = [];
    const internal = store as unknown as {
      query: (statement: string, parameters?: unknown[]) => Promise<unknown>;
    };
    const original = internal.query.bind(store);
    internal.query = async (statement, parameters) => {
      queries.push(statement);
      return original(statement, parameters);
    };
    const events = await store.readAllEvents(serviceId, "");
    expect(events).toHaveLength(5);
    const arrivalQueries = queries.filter((sql) => sql.includes("serialized_dcb_event_arrivals"));
    expect(arrivalQueries.length).toBe(1);
    expect(arrivalQueries.length).toBeLessThan(events.length);
  });

  it("applies default scheduled budgets on the Cloudflare and portable handlers", async () => {
    const tags = ["room:a", "room:b", "room:c", "room:d", "room:e", "room:f"];
    const d1Service = `g178-cf-${crypto.randomUUID()}`;
    const d1 = new D1EventStore(database());
    await d1.initialize();
    for (const [index, tag] of tags.entries()) {
      await d1.recordDelivery(withG44FixtureFacts(g32Message({
        serviceId: d1Service,
        tag,
        eventId: g32EventId(`${d1Service}-${index}`),
        suid: g32Suid(`${d1Service}-${index + 1}`),
        eventTags: [tag],
        allocatorLineageId: "g178-lineage",
      })), 2_000 + index);
    }
    const frontier = g32Suid(`${d1Service}-6`);
    await database().prepare(
      `INSERT INTO serialized_dcb_completeness_scanner_health
         (service_id, scanner_version, status, cursor_json, last_full_scan_at, updated_at)
       VALUES (?, ?, 'HEALTHY', ?, ?, ?)
       ON CONFLICT (service_id) DO UPDATE SET status = excluded.status,
         cursor_json = excluded.cursor_json, last_full_scan_at = excluded.last_full_scan_at,
         updated_at = excluded.updated_at`,
    ).bind(
      d1Service,
      "g178",
      JSON.stringify({ schema: "sdt-g58-settled-frontier/v1", snapshots: [], frontierSuid: frontier }),
      Date.now(),
      Date.now(),
    ).run();
    const cloudflare = createCloudflareOnlyRuntimeWorker();
    await cloudflare.scheduled!(
      createScheduledController(),
      { D1: database(), SDT_SERVICE_ID: d1Service } as CloudflareOnlyEnv,
      createExecutionContext(),
    );
    const d1Advanced = await database().prepare(
      `SELECT COUNT(*) AS n FROM serialized_dcb_projection_checkpoints WHERE service_id = ? AND last_suid != ''`,
    ).bind(d1Service).first<{ n: number }>();
    expect(d1Advanced?.n ?? 0).toBeGreaterThan(0);
    expect(d1Advanced?.n ?? 0).toBeLessThanOrEqual(4);

    const url = (env as unknown as PortableEnv).POSTGRES_URL;
    if (url === undefined || url.length === 0) throw new Error("POSTGRES_URL is required");
    const postgres = new PostgresEventStore(url);
    await postgres.initialize();
    const pgService = `g178p-${crypto.randomUUID()}`.slice(0, 64);
    for (const [index, tag] of tags.entries()) {
      await postgres.recordDelivery(withG44FixtureFacts(g32Message({
        serviceId: pgService,
        tag,
        eventId: g32EventId(`${pgService}-${index}`),
        suid: g32Suid(`${pgService}-${index + 1}`),
        eventTags: [tag],
        allocatorLineageId: "g178-lineage",
      })), 2_000 + index);
    }
    const portable = createRuntimeWorker();
    await portable.scheduled!(
      createScheduledController(),
      { POSTGRES_URL: url, SDT_SERVICE_ID: pgService } as PortableEnv,
      createExecutionContext(),
    );
    const pgAdvanced = await postgres.listProjectionTags(pgService);
    expect(pgAdvanced).toHaveLength(6);
    const checkpoints = [];
    for (const tag of tags) {
      const [tagGroup, tagContent] = tag.split(":");
      const checkpoint = await postgres.readProjectionCheckpoint(
        pgService,
        `tag-state:${tagGroup}:${tagContent}:test-projector`,
      );
      if (checkpoint?.lastSuid) checkpoints.push(checkpoint);
    }
    expect(checkpoints.length).toBeGreaterThan(0);
    expect(checkpoints.length).toBeLessThanOrEqual(4);
  });

  it("does not query historical findings one-by-one when no pending rows remain", async () => {
    const store = memoryStore({});
    for (let index = 0; index < 500; index += 1) {
      const eventId = `hist-${index}`;
      store.findings.push({
        serviceId: "svc",
        eventId,
        path: "room:b",
        classification: "MISSING_STABLE",
        firstObservedAt: 1_000,
        lagBoundMs: MIN_STABILITY_HORIZON_MS,
        observedAt: 30_000,
      });
      store.findings.push({
        serviceId: "svc",
        eventId,
        path: "room:b",
        classification: "RESOLVED_LATE",
        firstObservedAt: 1_000,
        lagBoundMs: MIN_STABILITY_HORIZON_MS,
        observedAt: 31_000,
      });
    }
    const detector = new InconsistencyDetector(store, { isExcludedAudited: async () => false });
    store.hasFindingCalls = 0;
    await detector.stabilize({ now: () => 40_000 }, "svc", { pendingBudget: 32 });
    expect(store.hasFindingCalls).toBe(0);
    expect(store.findings.filter((finding) => finding.classification === "RESOLVED_LATE")).toHaveLength(500);
  });

  it("does not keep a poll-scoped suffix cache after overlapping polls", async () => {
    const events: StoredEvent[] = [];
    const store = memoryStore({ events, tags: ["room:a"] });
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let entered = 0;
    const original = store.readAllEvents.bind(store);
    store.readAllEvents = async (serviceId, since) => {
      entered += 1;
      if (entered === 1) await firstBlocked;
      return original(serviceId, since);
    };
    const runtime = new ProjectionRuntime(store, registry);
    const first = runtime.pollRegistered("svc", Date.now());
    await Promise.resolve();
    const second = runtime.pollRegistered("svc", Date.now());
    releaseFirst();
    await Promise.all([first, second]);
    events.push(g32StoredEvent(g32Message({
      serviceId: "svc",
      tag: "room:a",
      eventId: g32EventId("overlap"),
      suid: g32Suid("overlap"),
      eventTags: ["room:a"],
    })));
    const third = await runtime.pollRegistered("svc", Date.now());
    expect(third[0]?.advancedSourceEvents).toBe(1);
  });

  it("keeps advancing later jobs when blocked ticks alternate with continuous arrivals", async () => {
    const tags = ["room:a", "room:b", "room:c", "room:d", "room:e", "room:f", "room:g", "room:h"];
    const events: StoredEvent[] = tags.map((tag, index) => g32StoredEvent(g32Message({
      serviceId: "svc",
      tag,
      eventId: g32EventId(`fair-${index}`),
      suid: g32Suid(`fair-${index + 1}`),
      eventTags: [tag],
    })));
    const store = memoryStore({ events, tags });
    const advanced = new Set<string>();
    for (let tick = 0; tick < 8; tick += 1) {
      for (const [index, tag] of tags.entries()) {
        events.push(g32StoredEvent(g32Message({
          serviceId: "svc",
          tag,
          eventId: g32EventId(`fair-${tick}-${index}-more`),
          suid: g32Suid(`fair-${100 + tick * 10 + index}`),
          eventTags: [tag],
        })));
      }
      const results = await pollLiveProjections({}, {
        store,
        serviceId: "svc",
        registry,
        clock: { now: () => Date.now() },
        jobBudget: 4,
        maximumSuid: tick % 2 === 1 ? null : undefined,
      });
      if (tick % 2 === 0) {
        for (const result of results) advanced.add(result.tag);
      } else {
        expect(results.every((result) => result.advancedSourceEvents === 0)).toBe(true);
      }
    }
    expect([...advanced].sort()).toEqual(tags);
  });

  it("does not hydrate historical events to discover a caught-up service head", async () => {
    const events = Array.from({ length: 40 }, (_, index) => g32StoredEvent(g32Message({
      serviceId: "svc",
      tag: "room:a",
      eventId: g32EventId(`head-${index}`),
      suid: g32Suid(`head-${index + 1}`),
      eventTags: ["room:a"],
    })));
    const store = memoryStore({ events, tags: ["room:a"] });
    await pollLiveProjections({}, {
      store,
      serviceId: "svc",
      registry,
      clock: { now: () => Date.now() },
    });
    store.suffixReads.length = 0;
    const caughtUp = await pollLiveProjections({}, {
      store,
      serviceId: "svc",
      registry,
      clock: { now: () => Date.now() },
      jobBudget: 4,
    });
    expect(caughtUp).toHaveLength(0);
    expect(store.suffixReads).toEqual([]);

    const queries: string[] = [];
    const raw = database();
    const wrapped = {
      prepare(sql: string) {
        queries.push(sql);
        return raw.prepare(sql);
      },
      batch: raw.batch.bind(raw),
      exec: raw.exec.bind(raw),
    } as unknown as D1Database;
    const d1 = new D1EventStore(wrapped);
    await d1.initialize();
    const serviceId = `g178-head-${crypto.randomUUID()}`;
    for (let index = 0; index < 12; index += 1) {
      await d1.recordDelivery(withG44FixtureFacts(g32Message({
        serviceId,
        tag: "room:a",
        eventId: g32EventId(`${serviceId}-${index}`),
        suid: g32Suid(`${serviceId}-${index + 1}`),
        eventTags: ["room:a"],
        allocatorLineageId: "g178-lineage",
      })), 2_000 + index);
    }
    await pollLiveProjections({}, {
      store: d1,
      serviceId,
      registry,
      clock: { now: () => Date.now() },
    });
    queries.length = 0;
    await pollLiveProjections({}, {
      store: d1,
      serviceId,
      registry,
      clock: { now: () => Date.now() },
      jobBudget: 4,
    });
    expect(await d1.readServiceHeadSuid(serviceId)).toBe(g32Suid(`${serviceId}-12`));
    expect(queries.some((sql) => sql.includes("serialized_dcb_event_arrivals"))).toBe(false);
    expect(queries.some((sql) => sql.includes("Payload") || sql.includes("dcb_event_ops"))).toBe(false);
  });

  it("revalidates stabilize races with keyed pending reads on a large backlog", async () => {
    const pendingRows = Array.from({ length: 1_000 }, (_, index) =>
      pending("svc", `backlog-${String(index).padStart(4, "0")}`, ["room:a"], ["room:a", "room:b"]));
    const store = memoryStore({ pending: pendingRows });
    const detector = new InconsistencyDetector(store, { isExcludedAudited: async () => false });
    store.listPendingCalls = 0;
    await detector.stabilize({ now: () => 1_000 + MIN_STABILITY_HORIZON_MS }, "svc", { pendingBudget: 32 });
    expect(store.listPendingCalls).toBeLessThanOrEqual(2);
    expect(store.findings.filter((finding) => finding.classification === "MISSING_STABLE")).toHaveLength(32);
  });

  it("treats a Cosmos settlement marker as authoritative after interrupted cleanup", async () => {
    const client = new G178CosmosMemoryClient();
    const store = new CosmosEventStore({ client });
    await store.initialize();
    const serviceId = "cosmos-settle";
    const eventId = g32EventId("cosmos-settle");
    const first = g32Message({
      serviceId,
      tag: "room:a",
      eventId,
      suid: g32Suid("cosmos-settle"),
      eventTags: ["room:a", "room:b"],
    });
    const detector = new InconsistencyDetector(store, { isExcludedAudited: async () => false });
    await detector.observe(first, 1_000, 0);
    await detector.observe({ ...first, tag: "room:b" }, 1_100, 0);
    let raced = false;
    const originalRead = client.read.bind(client);
    client.read = (async (container, id, partitionKey) => {
      const row = await originalRead(container, id, partitionKey);
      if (!raced && container === DEFAULT_COSMOS_CONTAINERS.pendingArrivals && id.startsWith("settled~") && row === undefined) {
        raced = true;
        await detector.stabilize({ now: () => 1_200 }, serviceId);
        client.failNextPendingDelete = true;
      }
      return row;
    }) as CosmosDocumentClient["read"];
    await expect(store.upsertPending(first, 50_000, MIN_STABILITY_HORIZON_MS)).rejects.toThrow(/pending delete failure|cleanup did not converge/);
    expect(await store.listPending(serviceId)).toEqual([]);
    await store.upsertPending(first, 50_100, MIN_STABILITY_HORIZON_MS);
    expect(await store.listPending(serviceId)).toEqual([]);
    expect(client.peek(DEFAULT_COSMOS_CONTAINERS.pendingArrivals, serviceId, eventId)).toBeUndefined();
    await detector.stabilize({ now: () => 50_100 + MIN_STABILITY_HORIZON_MS }, serviceId);
    expect((await store.listFindings(serviceId, eventId))
      .filter((finding) => finding.classification === "MISSING_STABLE")).toEqual([]);
  });

  it("does not resolve a concurrent incomplete finding as an orphan", async () => {
    const store = memoryStore({
      pending: [pending("svc", "late-orphan", ["room:a"], ["room:a", "room:b"])],
    });
    store.findings.push({
      serviceId: "svc",
      eventId: "late-orphan",
      path: "room:b",
      classification: "MISSING_STABLE",
      firstObservedAt: 1_000,
      lagBoundMs: MIN_STABILITY_HORIZON_MS,
      observedAt: 30_000,
    });
    const detector = new InconsistencyDetector(store, { isExcludedAudited: async () => false });
    store.listPending = async () => [];
    await detector.stabilize({ now: () => 1_000 + MIN_STABILITY_HORIZON_MS }, "svc");
    const findings = await store.listFindings("svc", "late-orphan");
    expect(findings.filter((finding) => finding.classification === "MISSING_STABLE")).toHaveLength(1);
    expect(findings.filter((finding) => finding.classification === "RESOLVED_LATE")).toEqual([]);
    expect(store.pendingRows.get("svc:late-orphan")?.observedPaths).toEqual(["room:a"]);
  });

  it("resolves an orphan MISSING_STABLE only after settlement evidence", async () => {
    const store = memoryStore({});
    store.settled.set("svc:settled-orphan", pending("svc", "settled-orphan", ["room:a", "room:b"], ["room:a", "room:b"]));
    store.findings.push({
      serviceId: "svc",
      eventId: "settled-orphan",
      path: "room:b",
      classification: "MISSING_STABLE",
      firstObservedAt: 1_000,
      lagBoundMs: MIN_STABILITY_HORIZON_MS,
      observedAt: 30_000,
    });
    const detector = new InconsistencyDetector(store, { isExcludedAudited: async () => false });
    await detector.stabilize({ now: () => 40_000 }, "svc");
    expect((await store.listFindings("svc", "settled-orphan"))
      .some((finding) => finding.classification === "RESOLVED_LATE")).toBe(true);
  });

  it("returns a settled D1 row when pending disappears between settlement checks", async () => {
    const serviceId = `g178-settle-gap-${crypto.randomUUID()}`;
    const first = withG44FixtureFacts(g32Message({
      serviceId,
      tag: "room:a",
      eventId: g32EventId(`${serviceId}-gap`),
      suid: g32Suid(`${serviceId}-gap`),
      eventTags: ["room:a", "room:b"],
      allocatorLineageId: "g178-lineage",
    }));
    const plain = new D1EventStore(database());
    await plain.initialize();
    const observer = new InconsistencyDetector(plain, { isExcludedAudited: async () => false });
    await observer.observe(first, 1_000, 0);
    await observer.observe({ ...first, tag: "room:b" }, 1_100, 0);
    let raced = false;
    let armed = false;
    const raw = database();
    const wrapped = {
      prepare(sql: string) {
        if (armed && !raced && sql.includes("FROM serialized_dcb_pending_arrivals WHERE service_id = ? AND event_id = ?")) {
          raced = true;
          return {
            bind: () => ({
              first: async () => null,
              all: async () => {
                const settler = new D1EventStore(database());
                await settler.initialize();
                await new InconsistencyDetector(settler, { isExcludedAudited: async () => false })
                  .stabilize({ now: () => 1_200 }, serviceId);
                return { results: [] };
              },
              run: async () => ({}),
            }),
          };
        }
        return raw.prepare(sql);
      },
      batch: raw.batch.bind(raw),
      exec: raw.exec.bind(raw),
    } as unknown as D1Database;
    const racing = new D1EventStore(wrapped);
    await racing.initialize();
    armed = true;
    const result = await racing.upsertPending(first, 50_000, MIN_STABILITY_HORIZON_MS);
    expect(result.observedPaths.sort()).toEqual(["room:a", "room:b"]);
    expect(await plain.listPending(serviceId)).toEqual([]);
  });

  it("returns a settled Postgres row when pending disappears between settlement checks", async () => {
    const url = (env as unknown as { POSTGRES_URL?: string }).POSTGRES_URL;
    if (url === undefined || url.length === 0) throw new Error("POSTGRES_URL is required");
    const serviceId = `g178pgap-${crypto.randomUUID()}`.slice(0, 64);
    const first = withG44FixtureFacts(g32Message({
      serviceId,
      tag: "room:a",
      eventId: g32EventId(`${serviceId}-gap`),
      suid: g32Suid(`${serviceId}-gap`),
      eventTags: ["room:a", "room:b"],
      allocatorLineageId: "g178-lineage",
    }));
    const store = new PostgresEventStore(url);
    await store.initialize();
    const observer = new InconsistencyDetector(store, { isExcludedAudited: async () => false });
    await observer.observe(first, 1_000, 0);
    await observer.observe({ ...first, tag: "room:b" }, 1_100, 0);
    let raced = false;
    let armed = false;
    const internal = store as unknown as {
      query: (statement: string, parameters?: unknown[]) => Promise<unknown>;
    };
    const original = internal.query.bind(store);
    internal.query = async (statement, parameters) => {
      if (armed && !raced && statement.includes("FROM serialized_dcb_pending_arrivals") && statement.includes("event_id = $2") && !statement.includes("FOR UPDATE")) {
        raced = true;
        const settler = new PostgresEventStore(url);
        await settler.initialize();
        await new InconsistencyDetector(settler, { isExcludedAudited: async () => false })
          .stabilize({ now: () => 1_200 }, serviceId);
        return [];
      }
      return original(statement, parameters);
    };
    armed = true;
    const result = await store.upsertPending(first, 50_000, MIN_STABILITY_HORIZON_MS);
    expect(result.observedPaths.sort()).toEqual(["room:a", "room:b"]);
    expect(await store.listPending(serviceId)).toEqual([]);
  });

  it("does not resolve a disappeared pending row without settlement evidence", async () => {
    const store = memoryStore({
      pending: [pending("svc", "gone", ["room:a"], ["room:a", "room:b"])],
    });
    store.findings.push({
      serviceId: "svc",
      eventId: "gone",
      path: "room:b",
      classification: "MISSING_STABLE",
      firstObservedAt: 1_000,
      lagBoundMs: MIN_STABILITY_HORIZON_MS,
      observedAt: 30_000,
    });
    store.pendingRows.delete("svc:gone");
    const detector = new InconsistencyDetector(store, { isExcludedAudited: async () => false });
    await detector.stabilize({ now: () => 40_000 }, "svc");
    expect((await store.listFindings("svc", "gone"))
      .filter((finding) => finding.classification === "RESOLVED_LATE")).toEqual([]);
  });

  it("keeps class-backed live-poll cursors on the original store receiver", async () => {
    const tags = ["room:a", "room:b", "room:c", "room:d", "room:e"];
    const events = tags.map((tag, index) => g32StoredEvent(g32Message({
      serviceId: "svc",
      tag,
      eventId: g32EventId(`class-${index}`),
      suid: g32Suid(`class-${index + 1}`),
      eventTags: [tag],
    })));
    const inner = memoryStore({ events, tags });
    class ClassStore {
      #token = 1;
      cursor: { tag: string; projector: string } | undefined;
      constructor(private readonly delegate: typeof inner) {}
      initialize() { return this.delegate.initialize(); }
      readAllEvents(serviceId: string, since: string) { void this.#token; return this.delegate.readAllEvents(serviceId, since); }
      readServiceHeadSuid(serviceId: string) { return this.delegate.readServiceHeadSuid!(serviceId); }
      currentLagBound(serviceId: string) { return this.delegate.currentLagBound(serviceId); }
      listProjectionTags(serviceId: string) { return this.delegate.listProjectionTags(serviceId); }
      readProjectionCheckpoint(serviceId: string, projectionId: string) {
        return this.delegate.readProjectionCheckpoint(serviceId, projectionId);
      }
      advanceProjectionCheckpoint(advance: ProjectionCheckpointAdvance) {
        return this.delegate.advanceProjectionCheckpoint(advance);
      }
      projectionLag(serviceId: string, projectionId: string, tag: string) {
        return this.delegate.projectionLag(serviceId, projectionId, tag);
      }
      appendDeliveryIncident(incident: Parameters<typeof inner.appendDeliveryIncident>[0]) {
        return this.delegate.appendDeliveryIncident(incident);
      }
      async readLiveProjectionPollCursor() { void this.#token; return this.cursor; }
      async writeLiveProjectionPollCursor(_serviceId: string, cursor: { tag: string; projector: string }) {
        void this.#token;
        this.cursor = cursor;
      }
    }
    const store = new ClassStore(inner) as unknown as PipelineStore & { cursor?: { tag: string; projector: string } };
    await pollLiveProjections({}, {
      store,
      serviceId: "svc",
      registry,
      clock: { now: () => Date.now() },
      jobBudget: 4,
    });
    expect(store.cursor).toEqual({ tag: "room:d", projector: "RoomProjector" });
    const second = await pollLiveProjections({}, {
      store,
      serviceId: "svc",
      registry,
      clock: { now: () => Date.now() },
      jobBudget: 4,
    });
    expect(second.map((result) => result.tag)).toEqual(["room:e"]);
  });

  it("polls a frozen store without proxy invariant failures", async () => {
    const tags = ["room:a", "room:b"];
    const events = tags.map((tag, index) => g32StoredEvent(g32Message({
      serviceId: "svc",
      tag,
      eventId: g32EventId(`frozen-${index}`),
      suid: g32Suid(`frozen-${index + 1}`),
      eventTags: [tag],
    })));
    const store = Object.freeze(memoryStore({ events, tags }));
    const results = await pollLiveProjections({}, {
      store,
      serviceId: "svc",
      registry,
      clock: { now: () => Date.now() },
      jobBudget: 4,
    });
    expect(results).toHaveLength(2);
  });

  it("rejects scheduled providers that omit settlement and cursor methods", async () => {
    const store = memoryStore({
      pending: [pending("svc", "legacy", ["room:a", "room:b"], ["room:a", "room:b"])],
      tags: ["room:a"],
    });
    const incomplete = store as unknown as Record<string, unknown>;
    delete incomplete.deletePending;
    delete incomplete.readPending;
    delete incomplete.isPendingSettled;
    delete incomplete.readStabilizeCursor;
    delete incomplete.writeStabilizeCursor;
    delete incomplete.listOpenMissingFindings;
    delete incomplete.readServiceHeadSuid;
    delete incomplete.readLiveProjectionPollCursor;
    delete incomplete.writeLiveProjectionPollCursor;
    const detector = new InconsistencyDetector(store, { isExcludedAudited: async () => false });
    await expect(detector.stabilize({ now: () => 40_000 }, "svc", { pendingBudget: 32 }))
      .rejects.toThrow(/scheduled stabilize requires/);
    await expect(pollLiveProjections({}, {
      store,
      serviceId: "svc",
      registry,
      clock: { now: () => Date.now() },
      jobBudget: 4,
    })).rejects.toThrow(/scheduled live poll requires/);
  });
});
