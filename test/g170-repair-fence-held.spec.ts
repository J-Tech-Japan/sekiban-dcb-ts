import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import type { TagRecord } from "../packages/dcb-runtime/src/tag/types";

const SERVICE_ID = "local-test-runtime";

async function tagPost(tag: string, path: string, body: unknown): Promise<Response> {
  return SELF.fetch(
    `https://commit.test/tags/${encodeURIComponent(SERVICE_ID)}/${encodeURIComponent(tag)}${path}`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
}

async function tagState(tag: string): Promise<TagRecord> {
  const response = await SELF.fetch(
    `https://commit.test/tags/${encodeURIComponent(SERVICE_ID)}/${encodeURIComponent(tag)}/state`,
  );
  expect(response.status).toBe(200);
  return (await response.json()) as TagRecord;
}

function jsonText(value: string): string {
  try {
    JSON.parse(value);
    return value;
  } catch {
    return JSON.stringify({ fixture: value });
  }
}

function g32Base64JsonPayload(value: string): string {
  try {
    return btoa(jsonText(atob(value)));
  } catch {
    return btoa(jsonText(value));
  }
}

async function commit(body: unknown, fault?: string, testAttemptId?: string): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json" });
  if (fault !== undefined) headers.set("x-sdt-g4-test-fault", fault);
  if (testAttemptId !== undefined) headers.set("x-sdt-g4-test-attempt-id", testAttemptId);
  const normalized = typeof body === "object" && body !== null && !Array.isArray(body)
    ? {
      ...(body as Record<string, unknown>),
      eventCandidates: Array.isArray((body as Record<string, unknown>).eventCandidates)
        ? ((body as Record<string, unknown>).eventCandidates as unknown[]).map((raw) => {
          if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
          const candidate = raw as Record<string, unknown>;
          return typeof candidate.payload === "string"
            ? { ...candidate, payload: g32Base64JsonPayload(candidate.payload) }
            : candidate;
        })
        : (body as Record<string, unknown>).eventCandidates,
    }
    : body;
  return SELF.fetch("https://commit.test/api/sekiban/serialized/commit", {
    method: "POST",
    headers,
    body: JSON.stringify(normalized),
  });
}

function candidate(payload: string, name: string, tags: string[]) {
  return { payload, eventPayloadName: name, tags };
}

function newTag(prefix: string): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

describe("SDT-G170 repair_fence_held", () => {
  it("AC2: zero-commit on an already-fenced tag returns repair_fence_held without stacking fences", async () => {
    const tag = newTag("g170-fenced");
    expect((await tagPost(tag, "/fence/install", {
      reason: "partial_write",
      attemptId: "prior-partial",
      epoch: 1,
    })).status).toBe(201);
    const before = (await tagState(tag)).fences.length;

    const response = await commit({
      version: 1,
      eventCandidates: [candidate("ZzE3MGZlbmNl", "G170Blocked", [tag])],
      consistencyTags: [],
    });
    expect(response.status).toBe(409);
    const body = (await response.json()) as { code: string };
    expect(body.code).toBe("repair_fence_held");
    expect((await tagState(tag)).fences.length).toBe(before);
    expect((await tagState(tag)).events).toEqual([]);
  });

  it("AC3: healthy+already-fenced multi-tag commit stays partial_write with a new attempt fence", async () => {
    const healthy = newTag("g170-healthy");
    const fenced = newTag("g170-peer-fenced");
    expect((await tagPost(fenced, "/fence/install", {
      reason: "partial_write",
      attemptId: "prior-partial",
      epoch: 1,
    })).status).toBe(201);
    const fencesBefore = (await tagState(fenced)).fences.length;

    const response = await commit({
      version: 1,
      eventCandidates: [candidate("ZzE3MG1peGVk", "G170Mixed", [healthy, fenced])],
      consistencyTags: [],
    });

    expect(response.status).toBe(500);
    const body = (await response.json()) as {
      code: string;
      partial: { writtenTags: string[]; missingTags: string[] };
      attemptId?: string;
    };
    expect(body.code).toBe("partial_write");
    expect(body.partial.writtenTags).toEqual([healthy]);
    expect(body.partial.missingTags).toEqual([fenced]);
    expect((await tagState(healthy)).events).toHaveLength(1);
    const fences = (await tagState(fenced)).fences;
    expect(fences.length).toBeGreaterThan(fencesBefore);
    expect(fences.some((fence) => fence.reason === "partial_write" && fence.attemptId !== "prior-partial")).toBe(true);
  });

  it("AC4: consistency acquire against a fenced tag returns repair_fence_held not timeout", async () => {
    const tag = newTag("g170-acquire-fenced");
    expect((await tagPost(tag, "/fence/install", {
      reason: "partial_write",
      attemptId: "prior-partial",
      epoch: 1,
    })).status).toBe(201);
    const before = (await tagState(tag)).fences.length;

    const response = await commit({
      version: 1,
      eventCandidates: [candidate("ZzE3MGFjcXVpcmU=", "G170Acquire", [tag])],
      consistencyTags: [{ tag, lastSortableUniqueId: "" }],
    });
    expect(response.status).toBe(409);
    const body = (await response.json()) as { code: string };
    expect(body.code).toBe("repair_fence_held");
    expect((await tagState(tag)).fences.length).toBe(before);
  });
});
