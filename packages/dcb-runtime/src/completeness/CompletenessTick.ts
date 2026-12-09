import {
  envServiceIdentity,
  requireServiceIdentity,
  type ServiceIdentityEnvironment,
  type ServiceIdentityProvider,
} from "../service/ServiceIdentityProvider";
import { GlobalCompletenessReconciler } from "./GlobalCompletenessReconciler";
import type { GlobalCompletenessTickResult } from "./types";

export interface GlobalCompletenessTickEnvironment extends ServiceIdentityEnvironment {
  readonly D1?: D1Database;
  readonly TAG?: DurableObjectNamespace;
}

export interface GlobalCompletenessTickOptions {
  readonly serviceIdentityProvider?: ServiceIdentityProvider;
  /** Deterministic clock seam; one value drives every age predicate in a tick. */
  readonly clock?: Readonly<{ now(): number }>;
}

/** Run one incremental-with-fallback completeness pass, without invoking scheduled. */
export async function runGlobalCompletenessTick(
  env: GlobalCompletenessTickEnvironment,
  options: GlobalCompletenessTickOptions = {},
): Promise<GlobalCompletenessTickResult> {
  if (env.D1 === undefined || env.TAG === undefined) return { ran: false, reason: "bindings_missing" };
  const serviceId = requireServiceIdentity(options.serviceIdentityProvider ?? envServiceIdentity(env));
  return new GlobalCompletenessReconciler(env.D1, env.TAG, undefined, { clock: options.clock }).runTick(serviceId);
}
