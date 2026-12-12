import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { PARTIAL_WRITE_FENCE_REASON, type TagFence, type TagRecord } from "../packages/dcb-runtime/src/tag/types";
import { scopeIdFor } from "../packages/dcb-runtime/src/scope/ScopeName";
import { TEST_SERVICE_ID_HEADER } from "../packages/dcb-runtime/src/service/ServiceIdentityProvider";
import { G32_FIXTURE_TIMESTAMP, g32EventId, g32Suid } from "./helpers/g32-fixtures";

const SERVICE_ID = "local-test-runtime";

async function tagPost(tag: string, path: string, body: unknown, serviceId = SERVICE_ID): Promise<Response> {
  return SELF.fetch(
    `https://commit.test/tags/${encodeURIComponent(serviceId)}/${encodeURIComponent(tag)}${path}`,
    {
      method: "POST",
      headers: { "content-type": "application/json", [TEST_SERVICE_ID_HEADER]: serviceId },
      body: JSON.stringify(body),
    },
  );
}

async function tagState(tag: string, serviceId = SERVICE_ID): Promise<TagRecord> {
  const response = await SELF.fetch(
    `https://commit.test/tags/${encodeURIComponent(serviceId)}/${encodeURIComponent(tag)}/state`,
    { headers: { [TEST_SERVICE_ID_HEADER]: serviceId } },
  );
  expect(response.status).toBe(200);
  return (await response.json()) as TagRecord;
}

function tagStub(serviceId: string, tag: string): DurableObjectStub {
  const namespace = (env as unknown as { readonly TAG: DurableObjectNamespace }).TAG;
  return namespace.get(scopeIdFor(namespace, { serviceId, doClass: "tag", identity: tag }));
}

describe("SDT-G173 orphan partial_write fence clear", () => {
  it("stamps installedAt and clear-orphan opens the gate when locally unwritten", async () => {
    const tag = `g173-clear-${crypto.randomUUID()}`;
    const before = Date.now();
    expect((await tagPost(tag, "/fence/install", {
      reason: PARTIAL_WRITE_FENCE_REASON,
      attemptId: "orphan-1",
      epoch: 1,
    })).status).toBe(201);
    const after = Date.now();
    const state = await tagState(tag);
    const fence = state.fences.find((row) => row.attemptId === "orphan-1");
    expect(fence?.installedAt).toBeGreaterThanOrEqual(before);
    expect(fence?.installedAt).toBeLessThanOrEqual(after);

    const cleared = await tagPost(tag, "/fence/clear-orphan", {
      attemptId: "orphan-1",
      epoch: 1,
      confirmedNoSiblingCommit: true,
    });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({ status: "orphan-fence-cleared", idempotent: false });
    const afterClear = await tagState(tag);
    expect(afterClear.fences).toEqual([]);
    expect(afterClear.clearedFences.some((row) => row.attemptId === "orphan-1" && row.installedAt === fence?.installedAt)).toBe(true);

    const idempotent = await tagPost(tag, "/fence/clear-orphan", {
      attemptId: "orphan-1",
      epoch: 1,
      confirmedNoSiblingCommit: true,
    });
    expect(idempotent.status).toBe(200);
    expect(await idempotent.json()).toMatchObject({ status: "orphan-fence-cleared", idempotent: true });
  });

  it("refuses without confirmation, wrong epoch, events, or repair scope", async () => {
    const tag = `g173-refuse-${crypto.randomUUID()}`;
    expect((await tagPost(tag, "/fence/install", {
      reason: PARTIAL_WRITE_FENCE_REASON,
      attemptId: "orphan-2",
      epoch: 2,
    })).status).toBe(201);

    expect((await tagPost(tag, "/fence/clear-orphan", {
      attemptId: "orphan-2",
      epoch: 2,
    })).status).toBe(400);

    expect((await tagPost(tag, "/fence/clear-orphan", {
      attemptId: "orphan-2",
      epoch: 1,
      confirmedNoSiblingCommit: true,
    })).status).toBe(409);

    const missing = await tagPost(tag, "/fence/clear-orphan", {
      attemptId: "never-installed",
      epoch: 1,
      confirmedNoSiblingCommit: true,
    });
    expect(missing.status).toBe(404);

    // Events for the attempt → not locally unwritten.
    const withEvents = `g173-events-${crypto.randomUUID()}`;
    const serviceId = `g173-${crypto.randomUUID()}`;
    expect((await SELF.fetch(
      `https://tag.test/tags/${encodeURIComponent(serviceId)}/${encodeURIComponent(withEvents)}/append`,
      {
        method: "POST",
        headers: { "content-type": "application/json", [TEST_SERVICE_ID_HEADER]: serviceId },
        body: JSON.stringify({
          attemptId: "written-attempt",
          epoch: 0,
          candidates: [{
            eventId: g32EventId("g173-written"),
            suid: g32Suid("g173-written"),
            payload: JSON.stringify({ name: "g173" }),
            eventTags: [withEvents],
            allocatorLineageId: "g173-lineage",
            eventType: "G173Fixture",
            provenance: "g32",
            timestamp: G32_FIXTURE_TIMESTAMP,
          }],
        }),
      },
    )).status).toBe(201);
    expect((await tagPost(withEvents, "/fence/install", {
      reason: PARTIAL_WRITE_FENCE_REASON,
      attemptId: "written-attempt",
      epoch: 1,
    }, serviceId)).status).toBe(201);
    const blocked = await tagPost(withEvents, "/fence/clear-orphan", {
      attemptId: "written-attempt",
      epoch: 1,
      confirmedNoSiblingCommit: true,
    }, serviceId);
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ code: "fence_not_locally_unwritten" });

    // Repair scope blocks clear-orphan.
    const scoped = `g173-scope-${crypto.randomUUID()}`;
    expect((await tagPost(scoped, "/fence/install", {
      reason: PARTIAL_WRITE_FENCE_REASON,
      attemptId: "scoped-attempt",
      epoch: 1,
    })).status).toBe(201);
    await runInDurableObject(tagStub(SERVICE_ID, scoped), async (instance, state) => {
      const runtime = instance as unknown as {
        commit(txn: DurableObjectTransaction, record: TagRecord, patch: Partial<TagRecord>): Promise<TagRecord>;
        recordFor(txn: DurableObjectTransaction, tag: string): Promise<{ record: TagRecord }>;
      };
      await state.storage.transaction(async (txn) => {
        const loaded = await runtime.recordFor(txn, scoped);
        await runtime.commit(txn, loaded.record, {
          repairScope: [{
            attemptId: "scoped-attempt",
            eventId: g32EventId("g173-scope"),
            suid: g32Suid("g173-scope"),
            payload: "{}",
            eventTags: [scoped],
            allocatorLineageId: "g173-lineage",
            eventType: "G173Fixture",
            provenance: "g32",
            timestamp: G32_FIXTURE_TIMESTAMP,
          }],
          repairScopeVersion: 1,
        });
      });
    });
    const scopedBlocked = await tagPost(scoped, "/fence/clear-orphan", {
      attemptId: "scoped-attempt",
      epoch: 1,
      confirmedNoSiblingCommit: true,
    });
    expect(scopedBlocked.status).toBe(409);
  });

  it("preserves installedAt across unrelated rewrite and does not expire on alarm", async () => {
    const tag = `g173-age-${crypto.randomUUID()}`;
    expect((await tagPost(tag, "/fence/install", {
      reason: PARTIAL_WRITE_FENCE_REASON,
      attemptId: "age-1",
      epoch: 1,
    })).status).toBe(201);
    const installedAt = (await tagState(tag)).fences[0]?.installedAt;
    expect(installedAt).toEqual(expect.any(Number));

    // Same-epoch reinstall is idempotent and keeps age.
    expect((await tagPost(tag, "/fence/install", {
      reason: PARTIAL_WRITE_FENCE_REASON,
      attemptId: "age-1",
      epoch: 1,
    })).status).toBe(200);
    expect((await tagState(tag)).fences[0]?.installedAt).toBe(installedAt);

    // Force SQL rewrite via rearm / setAlarm path without clearing fences.
    await runInDurableObject(tagStub(SERVICE_ID, tag), async (_instance, state) => {
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    expect(await runDurableObjectAlarm(tagStub(SERVICE_ID, tag))).toBe(true);
    const afterAlarm = await tagState(tag);
    expect(afterAlarm.fences).toHaveLength(1);
    expect(afterAlarm.fences[0]?.installedAt).toBe(installedAt);

    // Legacy null age stays null after migrate/rewrite.
    await runInDurableObject(tagStub(SERVICE_ID, tag), async (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE tag_fence SET installed_at = NULL WHERE attempt_id = ?",
        "age-1",
      );
    });
    await runInDurableObject(tagStub(SERVICE_ID, tag), async (instance, state) => {
      const runtime = instance as unknown as {
        rearmScheduler(txn: DurableObjectTransaction): Promise<void>;
      };
      await state.storage.transaction(async (txn) => {
        await runtime.rearmScheduler(txn);
      });
    });
    const legacy = (await tagState(tag)).fences[0] as TagFence | undefined;
    expect(legacy?.installedAt).toBeUndefined();
  });
});
