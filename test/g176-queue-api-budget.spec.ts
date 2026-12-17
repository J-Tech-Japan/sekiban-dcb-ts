import { describe, expect, it, vi } from "vitest";
import { handleDownstreamQueue } from "../packages/dcb-runtime/src/downstream/DownstreamAdapter";
import type { PipelineStore, StoredEvent } from "../packages/dcb-runtime/src/store/types";
import type { DownstreamOutboxMessage } from "../packages/dcb-runtime/src/downstream/types";
import { g32EventId, g32Message, g32StoredEvent, g32Suid } from "./helpers/g32-fixtures";

const BUDGET = "Too many API requests by single Worker invocation";

function message(id: string): DownstreamOutboxMessage {
  return g32Message({
    serviceId: "g176-budget-fixture",
    allocatorLineageId: "g176-lineage",
    tag: `room:${id}`,
    attemptId: `attempt-${id}`,
    eventId: g32EventId(`g176-event-${id}`),
    suid: g32Suid(`g176-suid-${id}`),
    payload: JSON.stringify({ roomId: id }),
    eventTags: [`room:${id}`],
    eventType: "RoomCreated",
    enqueuedAt: 0,
  });
}

function baseStore(overrides: Partial<PipelineStore> = {}): PipelineStore {
  return {
    initialize: async () => undefined,
    recordDelivery: async (input, arrivedAt) => ({
      outcome: "stored",
      kind: "stored",
      event: g32StoredEvent(input, arrivedAt) satisfies StoredEvent,
    }),
    readAllEvents: async () => [],
    currentLagBound: async () => 0,
    projectDeliveryIncidents: async () => 0,
    upsertPending: async (input, firstObservedAt, lagBoundMs) => ({
      serviceId: input.serviceId,
      attemptId: input.attemptId,
      eventId: input.eventId,
      suid: input.suid,
      expectedPaths: [...input.eventTags],
      observedPaths: [...input.eventTags],
      firstObservedAt,
      lagBoundMs,
    }),
    listPending: async () => [],
    appendFinding: async () => undefined,
    hasFinding: async () => false,
    listFindings: async () => [],
    appendDeliveryIncident: async () => undefined,
    hasDeliveryIncident: async () => false,
    listDeliveryIncidents: async () => [],
    listProjectionTags: async () => [],
    readProjectionCheckpoint: async () => undefined,
    advanceProjectionCheckpoint: async () => true,
    projectionLag: async () => ({
      serviceId: "g176-budget-fixture",
      projectionId: "fixture",
      tag: "room:fixture",
      checkpointSuid: "",
      headSuid: "",
      behindEvents: 0,
    }),
    ...overrides,
  };
}

function trackedBatch(bodies: DownstreamOutboxMessage[]) {
  const retries: string[] = [];
  const acks: string[] = [];
  const messages = bodies.map((body, index) => ({
    id: `msg-${index}`,
    timestamp: new Date(),
    attempts: 1,
    body,
    ack: () => {
      acks.push(body.eventId);
    },
    retry: () => {
      retries.push(body.eventId);
    },
  }));
  return {
    batch: { messages } as unknown as MessageBatch<unknown>,
    retries,
    acks,
  };
}

describe("SDT-G176 queue API-request budget short-circuit", () => {
  it("short-circuits the batch after a returned recordDelivery budget failure", async () => {
    const recordCalls: string[] = [];
    const kicks: string[] = [];
    const store = baseStore({
      recordDelivery: async (input, arrivedAt) => {
        recordCalls.push(input.eventId);
        if (recordCalls.length === 1) {
          throw new Error(BUDGET);
        }
        return {
          outcome: "stored" as const,
          kind: "stored" as const,
          event: g32StoredEvent(input, arrivedAt),
        };
      },
    });
    const bodies = [message("1"), message("2"), message("3")];
    const { batch, retries, acks } = trackedBatch(bodies);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await handleDownstreamQueue(batch, {}, {
        store,
        afterStoredQueueDelivery: ({ message }) => {
          kicks.push(message.eventId);
        },
      });
      expect(recordCalls).toHaveLength(1);
      expect(kicks).toEqual([]);
      expect(acks).toEqual([]);
      expect(retries).toEqual(bodies.map((body) => body.eventId));
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });

  it("short-circuits on empty-catch budget throw including cause-only, without logging error text", async () => {
    const recordCalls: string[] = [];
    let observeCalls = 0;
    const store = baseStore({
      recordDelivery: async (input, arrivedAt) => {
        recordCalls.push(input.eventId);
        return {
          outcome: "stored" as const,
          kind: "stored" as const,
          event: g32StoredEvent(input, arrivedAt),
        };
      },
    });
    const bodies = [message("1"), message("2")];
    const { batch, retries } = trackedBatch(bodies);
    const warns: unknown[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation((...args) => {
      warns.push(args);
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await handleDownstreamQueue(batch, {}, {
        store,
        durableHopObserver: {
          observe: () => {
            observeCalls += 1;
            if (observeCalls === 1) {
              throw Object.assign(new Error("wrapper"), { cause: new Error(BUDGET) });
            }
          },
        },
      });
      expect(recordCalls).toEqual([]);
      expect(observeCalls).toBe(1);
      expect(retries).toEqual(bodies.map((body) => body.eventId));
      const catchWarn = warns.find((entry) => Array.isArray(entry) && entry[0] === "downstream_queue_delivery") as
        | [string, Record<string, unknown>]
        | undefined;
      expect(catchWarn?.[1]).toMatchObject({
        disposition: "retry-to-dlq",
        errorClass: "budget",
      });
      expect(catchWarn?.[1]?.correlationId).toEqual(
        expect.stringContaining("queue:g176-budget-fixture:"),
      );
      const serialized = JSON.stringify(catchWarn?.[1] ?? {});
      expect(serialized.includes(BUDGET)).toBe(false);
      expect(serialized.includes("wrapper")).toBe(false);
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });

  it("does not short-circuit a non-budget returned failure; later messages still deliver", async () => {
    const recordCalls: string[] = [];
    const kicks: string[] = [];
    const store = baseStore({
      recordDelivery: async (input, arrivedAt) => {
        recordCalls.push(input.eventId);
        if (recordCalls.length === 1) {
          throw new Error("transient store blip");
        }
        return {
          outcome: "stored" as const,
          kind: "stored" as const,
          event: g32StoredEvent(input, arrivedAt),
        };
      },
    });
    const bodies = [message("1"), message("2")];
    const { batch, retries, acks } = trackedBatch(bodies);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await handleDownstreamQueue(batch, {}, {
        store,
        afterStoredQueueDelivery: ({ message }) => {
          kicks.push(message.eventId);
        },
      });
      expect(recordCalls).toHaveLength(2);
      expect(acks).toEqual([bodies[1]!.eventId]);
      expect(retries).toEqual([bodies[0]!.eventId]);
      expect(kicks).toEqual([bodies[1]!.eventId]);
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });

  it("skips afterStoredQueueDelivery when a post-store phase returns a budget failure", async () => {
    const kicks: string[] = [];
    const recordCalls: string[] = [];
    const store = baseStore({
      recordDelivery: async (input, arrivedAt) => {
        recordCalls.push(input.eventId);
        return {
          outcome: "stored" as const,
          kind: "stored" as const,
          event: g32StoredEvent(input, arrivedAt),
        };
      },
    });
    const bodies = [message("1"), message("2")];
    const { batch, retries } = trackedBatch(bodies);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      await handleDownstreamQueue(batch, {}, {
        store,
        beforeViews: async () => {
          throw new Error(BUDGET);
        },
        afterStoredQueueDelivery: ({ message }) => {
          kicks.push(message.eventId);
        },
      });
      expect(recordCalls).toHaveLength(1);
      expect(kicks).toEqual([]);
      expect(retries).toEqual(bodies.map((body) => body.eventId));
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  });
});
