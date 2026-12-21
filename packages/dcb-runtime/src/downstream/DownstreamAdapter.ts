import { BindingExclusionLedgerClient } from "./ExclusionLookup";
import { InconsistencyDetector } from "./InconsistencyDetector";
import {
  deliveryCorrelationId,
  processDeliveryCore,
  type DeliveryCoreOptions,
  type DeliveryCoreResult,
  type DeliverySource,
} from "./DeliveryCore";
import {
  isDownstreamOutboxMessage,
  systemPipelineClock,
  type DownstreamOutboxMessage,
  type PipelineClock,
} from "./types";
import type { StoreProvider } from "../store/provider";
import type { PipelineStore } from "../store/types";
import { GlobalCompletenessReconciler, globalReceiptAcknowledgement } from "../completeness/GlobalCompletenessReconciler";
import { observeG60PostAdmission, type G60DurableHopObserver } from "../diagnostics/G60DurableHop";
import { scopeIdFor } from "../scope/ScopeName";
import { envServiceIdentity, requireServiceIdentity, type ServiceIdentityProvider } from "../service/ServiceIdentityProvider";

export interface DownstreamAdapterEnv {
  POSTGRES_URL?: string;
  HYPERDRIVE?: Hyperdrive;
  /** Optional explicit D1 provider binding; Postgres remains the default. */
  D1?: D1Database;
  REPAIR_EXCLUSION_LOOKUP?: Fetcher;
  BOOTSTRAP?: DurableObjectNamespace;
  /** Present on the primary/receiver runtime so G44 can acknowledge source. */
  TAG?: DurableObjectNamespace;
  /** A receiver service-binding entrypoint must never silently skip admission. */
  G38_DOORBELL_DELIVERY_ROLE?: string;
  SDT_SERVICE_ID?: string;
}

export interface AfterStoredQueueDeliveryInput {
  readonly message: DownstreamOutboxMessage;
  readonly result: DeliveryCoreResult;
}

/**
 * Queue-only hooks run after the shared core has durably recorded the event.
 * They are deliberately separate from DeliveryCore.afterDelivery: that hook
 * is a post-view hook and is not reached when the G44 gate is BLOCK/UNSETTLED.
 */
export interface DownstreamAdapterOptions extends DeliveryCoreOptions {
  /**
   * Notification only. The Queue handler never awaits this callback: the
   * callback must register any work with the active ExecutionContext.
   */
  readonly afterStoredQueueDelivery?: (input: AfterStoredQueueDeliveryInput) => void;
  /** Invocation owner for bounded G69 diagnostic retention. */
  readonly g69AdmissionAttemptWaitUntil?: (promise: Promise<void>) => void;
}

export type AdapterOptions = DownstreamAdapterOptions;

function observeSourceSubstep(
  observer: G60DurableHopObserver | undefined,
  input: Readonly<{
    message: DownstreamOutboxMessage;
    source: DeliverySource;
    boundary: "start" | "end";
    outcome: string;
  }>,
): void {
  observeG60PostAdmission(observer, {
    stage: "source-tag-acknowledgement",
    boundary: input.boundary,
    outcome: input.outcome,
    serviceId: input.message.serviceId,
    eventId: input.message.eventId,
    suid: input.message.suid,
    attemptId: input.message.attemptId,
    partitionTag: input.message.tag,
    transport: input.source,
    observedAt: Date.now(),
  });
}

function sourceAcknowledgementOptions(env: DownstreamAdapterEnv, options: AdapterOptions): AdapterOptions {
  // D1 itself is the G44 global-array authority. Do not add a rollout flag:
  // this is an in-place development schema, not a mixed-version protocol.
  const hasG44Authority = env.D1 !== undefined && env.TAG !== undefined;
  const sourceAcknowledgement = options.afterGlobalReceipt !== undefined || !hasG44Authority
    ? options.afterGlobalReceipt
    : async ({ message, receipt, arrivedAt }: Parameters<NonNullable<AdapterOptions["afterGlobalReceipt"]>>[0]) => {
      const tag = env.TAG!.get(scopeIdFor(env.TAG!, {
        serviceId: message.serviceId,
        doClass: "tag",
        identity: message.tag,
      }));
      const url = new URL("https://downstream.internal/outbox/mark-delivered");
      url.searchParams.set("__tag", message.tag);
      url.searchParams.set("__serviceId", message.serviceId);
      const response = await tag.fetch(new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(globalReceiptAcknowledgement(message, receipt.receivedAt || arrivedAt)),
      }));
      if (!response.ok) throw new Error(`source_outbox_receipt_ack_failed:${response.status}`);
    };
  const coverage = hasG44Authority
    ? async ({ message, event, arrivedAt, source }: Parameters<NonNullable<AdapterOptions["beforeViews"]>>[0]) => {
      let completed = false;
      await options.beforeViews?.({ message, event, arrivedAt, source });
      observeG60PostAdmission(options.durableHopObserver, {
        stage: "completeness-coverage",
        boundary: "start",
        outcome: "started",
        serviceId: message.serviceId,
        eventId: message.eventId,
        suid: message.suid,
        attemptId: message.attemptId,
        partitionTag: message.tag,
        transport: source,
        observedAt: Date.now(),
      });
      try {
        const decision = await new GlobalCompletenessReconciler(env.D1!, env.TAG!).coverageForObligation(
          message.serviceId,
          message.tag,
          message.completeness.obligationSequence,
          arrivedAt,
        );
        observeG60PostAdmission(options.durableHopObserver, {
          stage: "completeness-coverage",
          boundary: "end",
          outcome: decision.kind,
          serviceId: message.serviceId,
          eventId: message.eventId,
          suid: message.suid,
          attemptId: message.attemptId,
          partitionTag: message.tag,
          transport: source,
          observedAt: Date.now(),
        });
        completed = true;
        if (decision.kind !== "SETTLED") {
          throw new Error(`global_completeness_${decision.kind}:${decision.health.status}`);
        }
      } catch (error) {
        if (!completed) {
          observeG60PostAdmission(options.durableHopObserver, {
            stage: "completeness-coverage",
            boundary: "end",
            outcome: "error",
            serviceId: message.serviceId,
            eventId: message.eventId,
            suid: message.suid,
            attemptId: message.attemptId,
            partitionTag: message.tag,
            transport: source,
            observedAt: Date.now(),
          });
        }
        throw error;
      }
    }
    : options.beforeViews;
  const observedSourceAcknowledgement = sourceAcknowledgement === undefined
    ? undefined
    : async (input: Parameters<NonNullable<AdapterOptions["afterGlobalReceipt"]>>[0]) => {
      observeSourceSubstep(options.durableHopObserver, { ...input, boundary: "start", outcome: "started" });
      try {
        await sourceAcknowledgement(input);
        observeSourceSubstep(options.durableHopObserver, { ...input, boundary: "end", outcome: "acknowledged" });
      } catch (error) {
        observeSourceSubstep(options.durableHopObserver, { ...input, boundary: "end", outcome: "error" });
        throw error;
      }
    };
  const detectorFailure = hasG44Authority
    ? async ({ message, arrivedAt, error, source }: Parameters<NonNullable<AdapterOptions["onDetectorFailure"]>>[0]) => {
      await options.onDetectorFailure?.({ message, arrivedAt, error, source });
      await new GlobalCompletenessReconciler(env.D1!, env.TAG!).recordDetectorFailure(message.serviceId, error, arrivedAt);
    }
    : options.onDetectorFailure;
  return {
    ...options,
    ...(observedSourceAcknowledgement === undefined ? {} : { afterGlobalReceipt: observedSourceAcknowledgement }),
    ...(coverage === undefined ? {} : { beforeViews: coverage }),
    ...(detectorFailure === undefined ? {} : { onDetectorFailure: detectorFailure }),
  };
}

function sharedStore(env: DownstreamAdapterEnv, provider: StoreProvider): PipelineStore {
  // The provider creates a request-scoped client. Never retain a client across
  // Queue or scheduled invocations, or a later handler can attempt I/O on a
  // stream owned by an earlier request.
  return provider.create(env);
}

async function admitBootstrapRoute(env: DownstreamAdapterEnv, serviceId: string, route: string): Promise<void> {
  if (env.BOOTSTRAP === undefined) {
    if (env.G38_DOORBELL_DELIVERY_ROLE === "receiver") {
      const error = new Error(`bootstrap_route_binding_missing:${route}`);
      error.name = "BootstrapRouteBindingMissingError";
      throw error;
    }
    return;
  }
  const url = new URL("https://downstream.internal/route/check");
  url.searchParams.set("__serviceId", serviceId);
  const admitted = await env.BOOTSTRAP.get(scopeIdFor(env.BOOTSTRAP, {
    serviceId,
    doClass: "bootstrap",
    identity: "coordinator",
  })).fetch(new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ route }),
  }));
  if (!admitted.ok) throw new Error(`bootstrap_route_rejected:${route}`);
}

async function withStore<T>(
  env: DownstreamAdapterEnv,
  options: AdapterOptions,
  operation: (store: PipelineStore, clock: PipelineClock) => Promise<T>,
): Promise<T> {
  if (options.store === undefined && options.storeProvider === undefined) {
    throw new Error("A downstream store provider is not configured");
  }
  const store = options.store ?? sharedStore(env, options.storeProvider!);
  await store.initialize();
  return operation(store, options.clock ?? systemPipelineClock);
}

/**
 * Processes one direct delivery through the shared core. The caller receives a
 * typed result; this function never acknowledges, retries, or marks an
 * outbox row.
 */
export async function processDownstreamDoorbell(
  message: unknown,
  env: DownstreamAdapterEnv,
  options: AdapterOptions = {},
): Promise<DeliveryCoreResult> {
  if (!isDownstreamOutboxMessage(message)) {
    throw new Error("Doorbell contained an invalid outbox message");
  }
  options.durableHopObserver?.observe({
    stage: "consumer-invocation-started",
    serviceId: message.serviceId,
    eventId: message.eventId,
    suid: message.suid,
    attemptId: message.attemptId,
    partitionTag: message.tag,
    transport: "fast",
    observedAt: Date.now(),
  });
  await admitBootstrapRoute(env, message.serviceId, "fast");
  return processDeliveryCore(message, "fast", env, sourceAcknowledgementOptions(env, options));
}

/** Processes one Queue delivery without exposing Queue state to the core. */
export async function processDownstreamDelivery(
  message: unknown,
  env: DownstreamAdapterEnv,
  options: AdapterOptions = {},
): Promise<void> {
  if (!isDownstreamOutboxMessage(message)) {
    throw new Error("Downstream Queue contained an invalid outbox message");
  }
  options.durableHopObserver?.observe({
    stage: "consumer-invocation-started",
    serviceId: message.serviceId,
    eventId: message.eventId,
    suid: message.suid,
    attemptId: message.attemptId,
    partitionTag: message.tag,
    transport: "queue",
    observedAt: Date.now(),
  });
  await admitBootstrapRoute(env, message.serviceId, "queue");
  const outcome = await processDeliveryCore(message, "queue", env, sourceAcknowledgementOptions(env, options));
  if (outcome.queueDisposition !== "ack") {
    throw new Error(`downstream_delivery_retry:${outcome.correlationId}`);
  }
}


/** Exact Cloudflare Worker per-invocation API-request budget sentence (SDT-G176 / #380). */
const WORKER_API_REQUEST_BUDGET_SUBSTRING = "Too many API requests by single Worker invocation";

type QueuePlatformErrorClass = "budget" | "timeout" | "other";

function flattenErrorTexts(error: unknown): string[] {
  const out: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== undefined && current !== null && !seen.has(current)) {
    seen.add(current);
    if (typeof current === "string") {
      out.push(current);
      break;
    }
    if (current instanceof Error) {
      out.push(current.message);
      current = current.cause;
      continue;
    }
    if (typeof current === "object" && "message" in current && typeof (current as { message: unknown }).message === "string") {
      out.push((current as { message: string }).message);
      current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
      continue;
    }
    out.push(String(current));
    break;
  }
  return out;
}

function classifyQueuePlatformError(error: unknown): QueuePlatformErrorClass {
  for (const text of flattenErrorTexts(error)) {
    if (text.includes(WORKER_API_REQUEST_BUDGET_SUBSTRING)) return "budget";
  }
  return "other";
}

function failuresIncludeBudget(failures: ReadonlyArray<{ readonly error: string }>): boolean {
  return failures.some((failure) => failure.error.includes(WORKER_API_REQUEST_BUDGET_SUBSTRING));
}

function retryRemainingQueueMessages(
  messages: ReadonlyArray<Message<DownstreamOutboxMessage>>,
  fromIndex: number,
): void {
  for (let index = fromIndex; index < messages.length; index += 1) {
    messages[index]!.retry();
  }
}

/**
 * Queue policy is deliberately limited to the wrapper: the shared core
 * returns a disposition, and this is the only place that calls ack/retry.
 */
export async function handleDownstreamQueue(
  batch: MessageBatch<unknown>,
  env: DownstreamAdapterEnv,
  options: AdapterOptions = {},
): Promise<void> {
  // Validate each Queue ingress before acquiring a provider. In particular a
  // non-G32 SUID must not even initialize the downstream store; this keeps
  // the cutover's abort-before-write guarantee observable for Queue traffic.
  const valid: Array<Message<DownstreamOutboxMessage>> = [];
  for (const queued of batch.messages) {
    if (!isDownstreamOutboxMessage(queued.body)) {
      console.warn("downstream_queue_delivery", { disposition: "retry-to-dlq" });
      queued.retry();
      continue;
    }
    valid.push(queued as Message<DownstreamOutboxMessage>);
  }
  if (valid.length === 0) return;
  await withStore(env, options, async (store, clock) => {
    for (let index = 0; index < valid.length; index += 1) {
      const queued = valid[index]!;
      try {
        options.durableHopObserver?.observe({
          stage: "consumer-invocation-started",
          serviceId: queued.body.serviceId,
          eventId: queued.body.eventId,
          suid: queued.body.suid,
          attemptId: queued.body.attemptId,
          partitionTag: queued.body.tag,
          transport: "queue",
          observedAt: Date.now(),
        });
        await admitBootstrapRoute(env, queued.body.serviceId, "queue");
        const outcome = await processDeliveryCore(queued.body, "queue", env, {
          ...sourceAcknowledgementOptions(env, options),
          store,
          clock,
          g69AdmissionAttempt: {
            queueMessageId: queued.id,
            waitUntil: options.g69AdmissionAttemptWaitUntil,
          },
        });
        const budgetHit = failuresIncludeBudget(outcome.failures);
        console.log("downstream_queue_delivery", {
          correlationId: outcome.correlationId,
          coreDurationMs: outcome.coreDurationMs,
          viewDurationsMs: outcome.views.map((view) => ({ id: view.id, durationMs: view.durationMs, status: view.status })),
          disposition: outcome.queueDisposition,
          failures: outcome.failures.map((failure) => ({ phase: failure.phase, class: failure.class, viewId: failure.viewId, error: failure.error })),
        });
        if (outcome.queueDisposition === "ack") queued.ack();
        else if (outcome.queueDisposition === "retry-once") queued.retry();
        else queued.retry();
        // Budget short-circuit (SDT-G176 / #380): do not spend the rest of this
        // invocation's API-request budget on further deliveries. Skip the
        // stored-delivery kick for budget outcomes only; completeness BLOCK and
        // other stored paths still notify.
        if (budgetHit) {
          retryRemainingQueueMessages(valid, index + 1);
          return;
        }
        // A committed event still needs an event-driven safe-lane kick when
        // G44 deliberately holds the ordinary views. A stored recordDelivery
        // result includes idempotent Queue replays; each successful batch is
        // eligible, while a recordDelivery failure is not. The hook is
        // notification-only: it is never awaited, so its caller must
        // register work through waitUntil and return.
        if (outcome.outcome === "stored" && !outcome.failures.some((failure) => failure.phase === "recordDelivery")) {
          try {
            options.afterStoredQueueDelivery?.({ message: queued.body, result: outcome });
          } catch (error) {
            // A lost kick is recoverable by cron and must never change the
            // durable Queue ack/retry decision already made above.
            console.warn("safe_lane_kick", {
              status: "failed-to-schedule",
              error: error instanceof Error ? error.message : String(error),
              serviceId: queued.body.serviceId,
              eventId: queued.body.eventId,
              attemptId: queued.body.attemptId,
            });
          }
        }
      } catch (error) {
        const errorClass = classifyQueuePlatformError(error);
        console.warn("downstream_queue_delivery", {
          disposition: "retry-to-dlq",
          errorClass,
          correlationId: deliveryCorrelationId(queued.body, "queue"),
        });
        queued.retry();
        if (errorClass === "budget") {
          retryRemainingQueueMessages(valid, index + 1);
          return;
        }
      }
    }
  });
}

/** A scheduled/operator invocation can evaluate a stable pending record without new traffic. */
export const DEFAULT_STABILIZE_PENDING_BUDGET = 32;

export async function stabilizeDownstream(
  env: DownstreamAdapterEnv,
  options: AdapterOptions = {},
  serviceId?: string,
  serviceIdentityProvider?: ServiceIdentityProvider,
  stabilizeOptions: { readonly pendingBudget?: number } = {},
): Promise<void> {
  await admitBootstrapRoute(env, serviceId ?? requireServiceIdentity(serviceIdentityProvider ?? envServiceIdentity(env)), "scheduled");
  await withStore(env, options, async (store, clock) => {
    const detector = new InconsistencyDetector(store, new BindingExclusionLedgerClient(env.REPAIR_EXCLUSION_LOOKUP));
    await detector.stabilize(clock, serviceId, stabilizeOptions);
  });
}

export { processDeliveryCore } from "./DeliveryCore";
export type {
  DeliveryCoreEnvironment,
  DeliveryCoreFailure,
  DeliveryCoreOptions,
  DeliveryCoreResult,
  DeliverySource,
  DeliveryViewApplyResult,
  DeliveryViewFailureClass,
  DeliveryViewHandler,
  DeliveryViewInput,
  DeliveryViewResult,
} from "./DeliveryCore";
