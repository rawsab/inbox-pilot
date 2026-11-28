import type { ClassifyAndVerifyAdapter } from "@inbox-pilot/contracts";
import { SystemOneClient } from "./http-client.js";
import { LiveJevAdapter } from "./live-adapter.js";
import { MockJevAdapter } from "./mock-adapter.js";

export type JevSelection = {
  adapter: ClassifyAndVerifyAdapter;
  live: boolean;
  model: string;
  reason: string;
};

/**
 * Pick the classifier from env. Real mail only goes to Jev when an API key is
 * set AND the owner has opted in with REAL_MAIL_TO_JEV_ENABLED=true.
 */
export function selectJevAdapter(env: NodeJS.ProcessEnv = process.env): JevSelection {
  const model = env.TYPESAFE_MODEL || "jev-latest";
  if (!env.TYPESAFE_API_KEY) {
    return { adapter: new MockJevAdapter(), live: false, model: "mock-jev", reason: "TYPESAFE_API_KEY unset" };
  }
  if (env.REAL_MAIL_TO_JEV_ENABLED !== "true") {
    return {
      adapter: new MockJevAdapter(),
      live: false,
      model: "mock-jev",
      reason: "REAL_MAIL_TO_JEV_ENABLED is not true",
    };
  }
  const client = new SystemOneClient({
    apiKey: env.TYPESAFE_API_KEY,
    baseUrl: env.TYPESAFE_BASE_URL || undefined,
    timeoutMs: 30_000,
  });
  return { adapter: new LiveJevAdapter(client, { model }), live: true, model, reason: "configured" };
}
