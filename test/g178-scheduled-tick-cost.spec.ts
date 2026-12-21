import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
// @ts-expect-error Vite raw asset import
import migration from "../migrations/d1/g32/0001_dcb_events.sql?raw";
import { D1EventStore } from "../packages/dcb-runtime/src/d1";
import { InconsistencyDetector, MIN_STABILITY_HORIZON_MS } from "../packages/dcb-runtime/src/downstream/InconsistencyDetector";
import type { DownstreamOutboxMessage } from "../packages/dcb-runtime/src/downstream/types";
import { pollLiveProjections } from "../packages/dcb-runtime/src/projection/LiveProjectionWorker";
import { ProjectionRuntime } from "../packages/dcb-runtime/src/projection/ProjectionRuntime";
import { ProjectorRegistry, type ProjectionEvent, type TagStateProjector } from "../packages/dcb-runtime/src/projection/ProjectorRegistry";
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
} {
  const events = [...(input.events ?? [])];
  const tags = [...(input.tags ?? [])];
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
    initialize: async () => undefined,
    readAllEvents: async (_serviceId: string, since: string) => {
      suffixReads.push(since);
      return events.filter((event) => event.suid > since);
    },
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
    listPending: async (serviceId?: string) => [...pendingRows.values()]
      .filter((row) => serviceId === undefined || row.serviceId === serviceId)
      .sort((left, right) => left.eventId.localeCompare(right.eventId)),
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
    hasFinding: async (serviceId: string, eventId: string, path: string, classification: InconsistencyFinding["classification"]) =>
      findings.some((finding) =>
        finding.serviceId === serviceId
        && finding.eventId === eventId
        && finding.path === path
        && finding.classification === classification),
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

  it("keeps a 26-event one-projector poll well below unbounded per-job suffix rereads", async () => {
    const tag = "room:one";
    const events = Array.from({ length: 26 }, (_, index) => g32StoredEvent(g32Message({
      serviceId: "svc",
      tag,
      eventId: g32EventId(`cost-${index}`),
      suid: g32Suid(`cost-${index + 1}`),
      eventTags: [tag],
    })));
    const store = memoryStore({ events, tags: [tag] });
    await pollLiveProjections({}, {
      store,
      serviceId: "svc",
      registry,
      clock: { now: () => Date.now() },
      jobBudget: 4,
    });
    expect(store.suffixReads.length).toBeLessThan(26);
  });
});
