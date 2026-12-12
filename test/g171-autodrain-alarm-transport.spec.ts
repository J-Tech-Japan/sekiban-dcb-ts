import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import type { DownstreamOutboxMessage } from "../packages/dcb-runtime/src/downstream/types";
import { scopeIdFor } from "../packages/dcb-runtime/src/scope/ScopeName";
import { TEST_SERVICE_ID_HEADER } from "../packages/dcb-runtime/src/service/ServiceIdentityProvider";
import { G32_FIXTURE_TIMESTAMP, g32EventId, g32Suid } from "./helpers/g32-fixtures";

interface Scope {
  readonly serviceId: string;
  readonly tag: string;
}

interface TagEnv {
  AUTO_DRAIN_OUTBOX?: string;
  DOMAIN_DELIVERY_CLASS?: string;
  DIRECT_DOORBELL?: string;
  DIRECT_DOORBELL_ALLOWED_VIEWS?: string;
  DIRECT_DOORBELL_DEGRADATION?: string;
  DIRECT_DOORBELL_RECEIVER_MODE?: string;
  DOWNSTREAM_DOORBELL?: { deliver(message: DownstreamOutboxMessage): Promise<unknown> };
  DOWNSTREAM_QUEUE?: Queue<DownstreamOutboxMessage>;
  D1?: D1Database;
}

interface TagRuntime {
  env: TagEnv;
  rearmScheduler(txn: DurableObjectTransaction): Promise<void>;
}

function scope(): Scope {
  return { serviceId: `g171-${crypto.randomUUID()}`, tag: "room:g171" };
}

function tagStub(value: Scope): DurableObjectStub {
  const namespace = (env as unknown as { readonly TAG: DurableObjectNamespace }).TAG;
  return namespace.get(scopeIdFor(namespace, { serviceId: value.serviceId, doClass: "tag", identity: value.tag }));
}

function candidate(value: Scope, suffix: string) {
  return {
    eventId: g32EventId(`g171-${suffix}`),
    suid: g32Suid(`g171-${suffix}`),
    payload: JSON.stringify({ name: "g171", suffix }),
    eventTags: [value.tag],
    allocatorLineageId: "g171-lineage",
    eventType: "G171Fixture",
    provenance: "g32",
    timestamp: G32_FIXTURE_TIMESTAMP,
  };
}

async function append(value: Scope, suffix: string): Promise<Response> {
  return SELF.fetch(
    `https://tag.test/tags/${encodeURIComponent(value.serviceId)}/${encodeURIComponent(value.tag)}/append`,
    {
      method: "POST",
      headers: { "content-type": "application/json", [TEST_SERVICE_ID_HEADER]: value.serviceId },
      body: JSON.stringify({
        attemptId: `g171-attempt-${suffix}`,
        epoch: 0,
        candidates: [candidate(value, suffix)],
      }),
    },
  );
}

function snapshotEnv(runtime: TagEnv): TagEnv {
  return {
    AUTO_DRAIN_OUTBOX: runtime.AUTO_DRAIN_OUTBOX,
    DOMAIN_DELIVERY_CLASS: runtime.DOMAIN_DELIVERY_CLASS,
    DIRECT_DOORBELL: runtime.DIRECT_DOORBELL,
    DIRECT_DOORBELL_ALLOWED_VIEWS: runtime.DIRECT_DOORBELL_ALLOWED_VIEWS,
    DIRECT_DOORBELL_DEGRADATION: runtime.DIRECT_DOORBELL_DEGRADATION,
    DIRECT_DOORBELL_RECEIVER_MODE: runtime.DIRECT_DOORBELL_RECEIVER_MODE,
    DOWNSTREAM_DOORBELL: runtime.DOWNSTREAM_DOORBELL,
    DOWNSTREAM_QUEUE: runtime.DOWNSTREAM_QUEUE,
    D1: runtime.D1,
  };
}

function restoreEnv(runtime: TagEnv, saved: TagEnv): void {
  runtime.AUTO_DRAIN_OUTBOX = saved.AUTO_DRAIN_OUTBOX;
  runtime.DOMAIN_DELIVERY_CLASS = saved.DOMAIN_DELIVERY_CLASS;
  runtime.DIRECT_DOORBELL = saved.DIRECT_DOORBELL;
  runtime.DIRECT_DOORBELL_ALLOWED_VIEWS = saved.DIRECT_DOORBELL_ALLOWED_VIEWS;
  runtime.DIRECT_DOORBELL_DEGRADATION = saved.DIRECT_DOORBELL_DEGRADATION;
  runtime.DIRECT_DOORBELL_RECEIVER_MODE = saved.DIRECT_DOORBELL_RECEIVER_MODE;
  runtime.DOWNSTREAM_DOORBELL = saved.DOWNSTREAM_DOORBELL;
  runtime.DOWNSTREAM_QUEUE = saved.DOWNSTREAM_QUEUE;
  runtime.D1 = saved.D1;
}

async function seedPendingOutbox(value: Scope, due: number): Promise<void> {
  expect((await append(value, `seed-${due}`)).status).toBe(201);
  await runInDurableObject(tagStub(value), (_instance, state) => {
    state.storage.sql.exec("UPDATE tag_outbox_obligation SET next_attempt_at = ? WHERE status = 'pending'", due);
    state.storage.sql.exec(`
      UPDATE tag_source_partition_registration
      SET status = 'registered', next_attempt_at = NULL, attempt_count = 0
    `);
  });
}

async function rearmAlarm(value: Scope, apply: (env: TagEnv) => void): Promise<number | null> {
  return runInDurableObject(tagStub(value), async (instance, state) => {
    const tagRuntime = instance as unknown as TagRuntime;
    apply(tagRuntime.env);
    return state.storage.transaction(async (txn) => {
      await tagRuntime.rearmScheduler(txn);
      return state.storage.getAlarm();
    });
  });
}

async function pendingCount(value: Scope): Promise<number> {
  return runInDurableObject(tagStub(value), (_instance, state) => {
    const row = state.storage.sql.exec<{ count: number }>(
      "SELECT COUNT(*) AS count FROM tag_outbox_obligation WHERE status = 'pending'",
    ).one();
    return Number(row.count);
  });
}

describe("g171 AUTO_DRAIN outbox alarm requires usable transport", () => {
  it("idles outbox dues when AUTO_DRAIN is on but transport is absent / fail-fast", async () => {
    const value = scope();
    const due = Date.now() + 60_000;
    await seedPendingOutbox(value, due);
    let saved: TagEnv | undefined;
    await runInDurableObject(tagStub(value), (instance) => {
      saved = snapshotEnv((instance as unknown as TagRuntime).env);
    });
    try {
      const absent = await rearmAlarm(value, (tagEnv) => {
        tagEnv.AUTO_DRAIN_OUTBOX = "true";
        delete tagEnv.DOWNSTREAM_QUEUE;
        delete tagEnv.DOWNSTREAM_DOORBELL;
        delete tagEnv.DOMAIN_DELIVERY_CLASS;
        delete tagEnv.DIRECT_DOORBELL;
        delete tagEnv.DIRECT_DOORBELL_ALLOWED_VIEWS;
        delete tagEnv.DIRECT_DOORBELL_DEGRADATION;
      });
      expect(absent, "no transport").toBeNull();

      // Seed under a valid env already happened; flip to fail-fast immediate-preferred
      // without a binding — helper must not throw and must not arm.
      const failFast = await rearmAlarm(value, (tagEnv) => {
        tagEnv.AUTO_DRAIN_OUTBOX = "true";
        delete tagEnv.DOWNSTREAM_QUEUE;
        delete tagEnv.DOWNSTREAM_DOORBELL;
        tagEnv.DOMAIN_DELIVERY_CLASS = "immediate-preferred";
        tagEnv.DIRECT_DOORBELL = "true";
        tagEnv.DIRECT_DOORBELL_ALLOWED_VIEWS = "ReservationProjector";
        tagEnv.DIRECT_DOORBELL_DEGRADATION = "fail-fast";
      });
      expect(failFast, "fail-fast without binding").toBeNull();
      expect(await pendingCount(value)).toBeGreaterThan(0);
    } finally {
      await runInDurableObject(tagStub(value), (instance) => {
        restoreEnv((instance as unknown as TagRuntime).env, saved!);
      });
    }
  });

  it("still arms reservation dues under transport-less AUTO_DRAIN", async () => {
    const value = scope();
    const outboxDue = Date.now() + 120_000;
    const reservationDue = Date.now() + 30_000;
    await seedPendingOutbox(value, outboxDue);
    let saved: TagEnv | undefined;
    await runInDurableObject(tagStub(value), (instance, state) => {
      saved = snapshotEnv((instance as unknown as TagRuntime).env);
      state.storage.sql.exec(`
        INSERT INTO tag_reservation (
          singleton, attempt_id, epoch, reservation_token, expected_head, expires_at, alarm_due_at
        ) VALUES (1, ?, 0, ?, '', ?, ?)
      `, `g171-res-${value.serviceId}`, `g171-token-${value.serviceId}`, reservationDue + 1_000, reservationDue);
    });
    try {
      const armed = await rearmAlarm(value, (tagEnv) => {
        tagEnv.AUTO_DRAIN_OUTBOX = "true";
        delete tagEnv.DOWNSTREAM_QUEUE;
        delete tagEnv.DOWNSTREAM_DOORBELL;
        delete tagEnv.DOMAIN_DELIVERY_CLASS;
        delete tagEnv.DIRECT_DOORBELL;
      });
      expect(armed).toBe(reservationDue);
    } finally {
      await runInDurableObject(tagStub(value), (instance) => {
        restoreEnv((instance as unknown as TagRuntime).env, saved!);
      });
    }
  });

  it("arms outbox dues when Queue is present", async () => {
    const value = scope();
    const due = Date.now() + 60_000;
    await seedPendingOutbox(value, due);
    let saved: TagEnv | undefined;
    await runInDurableObject(tagStub(value), (instance) => {
      saved = snapshotEnv((instance as unknown as TagRuntime).env);
    });
    try {
      const armed = await rearmAlarm(value, (tagEnv) => {
        tagEnv.AUTO_DRAIN_OUTBOX = "true";
        delete tagEnv.DOWNSTREAM_DOORBELL;
        tagEnv.DOWNSTREAM_QUEUE = { send: async () => undefined } as unknown as Queue<DownstreamOutboxMessage>;
      });
      expect(armed).toBe(due);
    } finally {
      await runInDurableObject(tagStub(value), (instance) => {
        restoreEnv((instance as unknown as TagRuntime).env, saved!);
      });
    }
  });

  it("arms outbox dues when doorbell is ready with binding (no Queue)", async () => {
    const value = scope();
    const due = Date.now() + 60_000;
    await seedPendingOutbox(value, due);
    let saved: TagEnv | undefined;
    await runInDurableObject(tagStub(value), (instance) => {
      saved = snapshotEnv((instance as unknown as TagRuntime).env);
    });
    try {
      const armed = await rearmAlarm(value, (tagEnv) => {
        tagEnv.AUTO_DRAIN_OUTBOX = "true";
        delete tagEnv.DOWNSTREAM_QUEUE;
        tagEnv.DOMAIN_DELIVERY_CLASS = "immediate-preferred";
        tagEnv.DIRECT_DOORBELL = "true";
        tagEnv.DIRECT_DOORBELL_ALLOWED_VIEWS = "ReservationProjector";
        tagEnv.DIRECT_DOORBELL_DEGRADATION = "queued-degraded";
        tagEnv.DOWNSTREAM_DOORBELL = {
          deliver: async () => ({ correlationId: "g171" }),
        };
      });
      expect(armed).toBe(due);

      const missingBinding = await rearmAlarm(value, (tagEnv) => {
        tagEnv.AUTO_DRAIN_OUTBOX = "true";
        delete tagEnv.DOWNSTREAM_QUEUE;
        delete tagEnv.DOWNSTREAM_DOORBELL;
        tagEnv.DOMAIN_DELIVERY_CLASS = "immediate-preferred";
        tagEnv.DIRECT_DOORBELL = "true";
        tagEnv.DIRECT_DOORBELL_ALLOWED_VIEWS = "ReservationProjector";
        tagEnv.DIRECT_DOORBELL_DEGRADATION = "queued-degraded";
      });
      expect(missingBinding, "ready config without binding").toBeNull();
    } finally {
      await runInDurableObject(tagStub(value), (instance) => {
        restoreEnv((instance as unknown as TagRuntime).env, saved!);
      });
    }
  });

  it("keeps G162 drain-off idle for outbox even when Queue is present", async () => {
    const value = scope();
    const due = Date.now() + 60_000;
    await seedPendingOutbox(value, due);
    let saved: TagEnv | undefined;
    await runInDurableObject(tagStub(value), (instance) => {
      saved = snapshotEnv((instance as unknown as TagRuntime).env);
    });
    try {
      const idle = await rearmAlarm(value, (tagEnv) => {
        tagEnv.AUTO_DRAIN_OUTBOX = "false";
        tagEnv.DOWNSTREAM_QUEUE = { send: async () => undefined } as unknown as Queue<DownstreamOutboxMessage>;
      });
      expect(idle).toBeNull();
    } finally {
      await runInDurableObject(tagStub(value), (instance) => {
        restoreEnv((instance as unknown as TagRuntime).env, saved!);
      });
    }
  });
});
