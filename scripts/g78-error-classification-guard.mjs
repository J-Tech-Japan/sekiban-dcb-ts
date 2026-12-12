#!/usr/bin/env node
/**
 * Keep AC3's classification table source-derived.  A new client error/result
 * code must acquire a documented row instead of silently falling through.
 *
 * SDT-G86: every derived code must also have a result kind in the shared
 * classification module both executors use, and that kind must be one its
 * class allows.  The module is imported from the built package.
 */
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
const sourceRoot = resolve(root, "packages/dcb-client/src");
const classificationModulePath = resolve(root, "packages/dcb-client/dist/classification.js");

const classifications = Object.freeze({
  aborted: { class: "caller-abort", action: "stop automatic work; reconcile if dispatch may have happened" },
  authority_unavailable: { class: "malformed-or-unknown", action: "do not infer absence; inspect or reconcile the unavailable authority" },
  assert_empty_failed: { class: "definite-refusal", action: "fix the input/state assertion" },
  claim_not_in_candidate_tags: { class: "definite-refusal", action: "fix the command consistency claim" },
  command_rejected: { class: "definite-refusal", action: "act on the command rejection" },
  consistency_conflict: { class: "definite-refusal", action: "reread and recompute the conflict" },
  domain_authoring_error: { class: "definite-refusal", action: "fix the command or domain authoring; nothing was sent" },
  "credential.rejected": { class: "definite-refusal", action: "fix credentials; never expose the credential response" },
  duplicate_consistency_entry: { class: "definite-refusal", action: "fix duplicate consistency input" },
  incoherent_read_snapshot: { class: "malformed-or-unknown", action: "do not infer absence or blindly retry" },
  invalid_command_input: { class: "definite-refusal", action: "fix the command input" },
  invalid_command_result: { class: "malformed-or-unknown", action: "do not trust the command result" },
  invalid_consistency: { class: "definite-refusal", action: "fix list-query consistency input" },
  invalid_execute_options: { class: "definite-refusal", action: "fix the executor options before dispatch" },
  invalid_query_request: { class: "definite-refusal", action: "fix the query request" },
  invalid_query_response: { class: "malformed-or-unknown", action: "do not trust or blindly retry the response" },
  invalid_read_snapshot: { class: "malformed-or-unknown", action: "do not trust or blindly retry the snapshot" },
  http_error: { class: "malformed-or-unknown", action: "inspect the typed status/code; never infer definiteness from 5xx" },
  partial_write: { class: "definite-refusal", action: "reconcile the committed/failed facts; never blindly retry" },
  repair_fence_held: {
    class: "definite-refusal",
    action: "stop command replay; clear the durable fence via the operator/repair path; never blindly retry",
    exactKind: "rejected",
  },
  projection_unavailable: { class: "deadline-or-unknown", action: "renew the read budget before retrying projection work" },
  query_handler_failed: {
    class: "deadline-or-unknown",
    action: "fix the deployed query definition; no automatic retry",
    exactKind: "unavailable",
  },
  query_params_encode_failed: {
    class: "definite-refusal",
    action: "fix the query parameters; the client did not send them",
    exactKind: "invalid",
  },
  query_params_invalid: {
    class: "definite-refusal",
    action: "fix the query parameters; do not retry the same input",
    exactKind: "invalid",
  },
  query_params_unsupported: {
    class: "definite-refusal",
    action: "remove the unsupported query parameters",
    exactKind: "invalid",
  },
  query_result_decode_failed: {
    class: "deadline-or-unknown",
    action: "do not trust the query response; no automatic retry",
    exactKind: "unavailable",
  },
  query_result_invalid: {
    class: "deadline-or-unknown",
    action: "fix the deployed query definition; no automatic retry",
    exactKind: "unavailable",
  },
  query_row_invalid: {
    class: "deadline-or-unknown",
    action: "repair or rebuild the projection data; no automatic retry",
    exactKind: "unavailable",
  },
  query_scan_limit_exceeded: {
    class: "definite-refusal",
    action: "change the data, query, or deployed scan setting deliberately; do not retry unchanged",
    exactKind: "rejected",
  },
  read_unavailable: { class: "deadline-or-unknown", action: "retry a read only under a renewed budget" },
  "scope.mismatch": { class: "definite-refusal", action: "fix the executor/transport service scope" },
  timeout: { class: "deadline-or-unknown", action: "reconcile a command; retry a read only under a renewed budget" },
  transport: { class: "malformed-or-unknown", action: "inspect/reconcile; do not infer definiteness from the transport class" },
  unknown_outcome: { class: "deadline-or-unknown", action: "reconcile the logical operation; never blindly reissue" },
  unsupported_command: { class: "definite-refusal", action: "pass a ClaimLedgerExecutor command function instead of a dcb-core command object" },
  unsupported_capability: { class: "definite-refusal", action: "fix configuration or use a transport with the capability" },
  unsupported_consistency_mode: { class: "definite-refusal", action: "move consistency to listQuery or remove it" },
  conditional_commit_invalid_json: { class: "definite-refusal", action: "fix the request before another attempt", exactKind: "invalid" },
  conditional_commit_unknown_member: { class: "definite-refusal", action: "fix the request before another attempt", exactKind: "invalid" },
  conditional_commit_invalid_version: { class: "definite-refusal", action: "fix the request before another attempt", exactKind: "invalid" },
  conditional_commit_invalid_envelope: { class: "definite-refusal", action: "fix the request before another attempt", exactKind: "invalid" },
  conditional_commit_invalid_key: { class: "definite-refusal", action: "fix the request before another attempt", exactKind: "invalid" },
  conditional_commit_invalid_candidate: { class: "definite-refusal", action: "fix the request before another attempt", exactKind: "invalid" },
  conditional_commit_invalid_base64: { class: "definite-refusal", action: "fix the request before another attempt", exactKind: "invalid" },
  conditional_commit_invalid_utf8: { class: "definite-refusal", action: "fix the request before another attempt", exactKind: "invalid" },
  conditional_commit_invalid_payload_json: { class: "definite-refusal", action: "fix the request before another attempt", exactKind: "invalid" },
  conditional_commit_payload_root_not_object: { class: "definite-refusal", action: "fix the request before another attempt", exactKind: "invalid" },
  conditional_commit_payload_not_canonicalizable: { class: "definite-refusal", action: "fix the request before another attempt", exactKind: "invalid" },
  conditional_commit_event_not_registered: { class: "definite-refusal", action: "fix the request before another attempt", exactKind: "invalid" },
  conditional_commit_invalid_tag_count: { class: "definite-refusal", action: "fix the request before another attempt", exactKind: "invalid" },
  conditional_commit_size_limit_exceeded: { class: "definite-refusal", action: "fix the request before another attempt", exactKind: "invalid" },
  conditional_commit_key_reuse_conflict: { class: "definite-refusal", action: "do not change and blindly retry the key", exactKind: "conflict" },
  conditional_commit_unsupported: { class: "definite-refusal", action: "do not fall back to V1", exactKind: "invalid" },
  conditional_commit_in_doubt: { class: "deadline-or-unknown", action: "resend only the same held prepared value after caller policy says to retry", exactKind: "unavailable" },
  conditional_commit_committed_state_corrupt: { class: "deadline-or-unknown", action: "no automatic retry; repair or inspection is required", exactKind: "unavailable" },
  conditional_commit_invalid_response: { class: "malformed-or-unknown", action: "do not trust or retry automatically", exactKind: "transport" },
  conditional_commit_invalid_error_response: { class: "malformed-or-unknown", action: "do not trust or retry automatically", exactKind: "transport" },
});

/** SDT-G86: the result kinds each SDT-G78 class may map to. */
const allowedKinds = Object.freeze({
  "caller-abort": Object.freeze(["timeout"]),
  "deadline-or-unknown": Object.freeze(["timeout", "unavailable"]),
  "definite-refusal": Object.freeze(["invalid", "rejected", "conflict", "partial"]),
  "malformed-or-unknown": Object.freeze(["transport"]),
});

function fail(message) { throw new Error(`G78 error-classification guard: ${message}`); }
function assert(condition, message) { if (!condition) fail(message); }

async function sources() {
  const names = (await readdir(sourceRoot)).filter((name) => name.endsWith(".ts")).sort();
  return Object.fromEntries(await Promise.all(names.map(async (name) => [name, await readFile(resolve(sourceRoot, name), "utf8")] )));
}

function derive(sourceMap) {
  const found = new Map();
  for (const [name, source] of Object.entries(sourceMap)) {
    const safeMessages = source.match(/const SAFE_MESSAGES[\s\S]*?\n\}\);/m)?.[0];
    for (const match of safeMessages?.matchAll(/^\s*(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_.]*))\s*:/gm) ?? []) {
      found.set(match[1] ?? match[2], `${name}:documented safe code`);
    }
    for (const match of source.matchAll(/new ClientError\(\s*["']([^"']+)/g)) found.set(match[1], `${name}:new ClientError`);
    for (const match of source.matchAll(/\bcode:\s*["']([^"']+)/g)) found.set(match[1], `${name}:result code`);
    for (const match of source.matchAll(/(?:const|let)\s+code\s*=.*?\?\s*[^:]+:\s*["']([^"']+)/g)) found.set(match[1], `${name}:default code`);
    if (source.includes('"http_error"')) found.set("http_error", `${name}:HTTP default`);
    if (source.includes('"unknown_outcome"')) found.set("unknown_outcome", `${name}:unknown outcome`);
  }
  return found;
}

function check(sourceMap, table = classifications) {
  const found = derive(sourceMap);
  const expected = new Set(Object.keys(table));
  for (const code of found.keys()) assert(expected.has(code), `source code ${code} has no classification row`);
  for (const code of expected) assert(found.has(code), `classification row ${code} is not derived from client source`);
  return { codes: [...found.keys()].sort(), sourceLocations: Object.fromEntries(found) };
}

function checkKinds(codes, kinds, table = classifications) {
  const result = {};
  for (const code of codes) {
    const kind = Object.prototype.hasOwnProperty.call(kinds, code) ? kinds[code] : undefined;
    assert(typeof kind === "string", `source code ${code} has no result kind in the shared classification module`);
    const codeClass = table[code]?.class;
    assert(codeClass !== undefined, `source code ${code} has no classification row`);
    assert(allowedKinds[codeClass].includes(kind), `source code ${code} maps to kind ${kind}, outside its ${codeClass} class (${allowedKinds[codeClass].join(", ")})`);
    const exactKind = table[code]?.exactKind;
    if (exactKind !== undefined) {
      assert(kind === exactKind, `source code ${code} maps to kind ${kind}, not the required exact kind ${exactKind}`);
    }
    result[code] = kind;
  }
  return result;
}

async function loadKinds() {
  assert(existsSync(classificationModulePath), "packages/dcb-client/dist/classification.js is missing; run npm run build:packages first");
  const module = await import(pathToFileURL(classificationModulePath).href);
  assert(typeof module.FAILURE_KINDS === "object" && module.FAILURE_KINDS !== null, "built classification module does not export FAILURE_KINDS");
  return module.FAILURE_KINDS;
}

const sourceMap = await sources();
const result = check(sourceMap);
const kinds = await loadKinds();
result.kinds = checkKinds(result.codes, kinds);
if (process.argv.includes("--self-test")) {
  const rejects = (label, action) => {
    let red = false;
    try { action(); } catch { red = true; }
    assert(red, `${label} mutant was accepted`);
    return `${label}-red`;
  };
  const mutant = { ...sourceMap, "g78-self-test.ts": `${sourceMap["executor.ts"]}\nthrow new Error(new ClientError("unclassified_future_code", "mutant"));\n` };
  const withoutKind = { ...kinds };
  delete withoutKind.transport;
  const withoutQueryParamsRow = { ...classifications };
  delete withoutQueryParamsRow.query_params_unsupported;
  const withoutQueryParamsKind = { ...kinds };
  delete withoutQueryParamsKind.query_params_unsupported;
  result.selfTest = [
    rejects("unclassified-code", () => check(mutant)),
    rejects("injected-code-without-kind", () => checkKinds([...result.codes, "unclassified_future_code"], kinds)),
    rejects("deleted-kind", () => checkKinds(result.codes, withoutKind)),
    rejects("kind-outside-class", () => checkKinds(result.codes, { ...kinds, aborted: "invalid" })),
    rejects("missing-query-params-row", () => check(sourceMap, withoutQueryParamsRow)),
    rejects("missing-query-params-kind", () => checkKinds(result.codes, withoutQueryParamsKind)),
    rejects("wrong-exact-query-params-kind", () => checkKinds(result.codes, { ...kinds, query_params_unsupported: "rejected" })),
    rejects("query-params-kind-outside-class", () => checkKinds(result.codes, { ...kinds, query_params_unsupported: "transport" })),
    ...["query_handler_failed", "query_params_encode_failed", "query_params_invalid", "query_result_decode_failed", "query_result_invalid", "query_row_invalid", "query_scan_limit_exceeded"].flatMap((code) => {
      const withoutRow = { ...classifications };
      delete withoutRow[code];
      const withoutKind = { ...kinds };
      delete withoutKind[code];
      return [
        rejects(`missing-${code}-row`, () => check(sourceMap, withoutRow)),
        rejects(`missing-${code}-kind`, () => checkKinds(result.codes, withoutKind)),
        rejects(`wrong-exact-${code}-kind`, () => checkKinds(result.codes, { ...kinds, [code]: code === "query_scan_limit_exceeded" ? "invalid" : code === "query_params_invalid" || code === "query_params_encode_failed" ? "rejected" : "timeout" })),
        rejects(`${code}-kind-outside-class`, () => checkKinds(result.codes, { ...kinds, [code]: "transport" })),
      ];
    }),
  ];
}
process.stdout.write(`${JSON.stringify({ status: "g78-error-classification-valid", ...result }, null, 2)}\n`);
