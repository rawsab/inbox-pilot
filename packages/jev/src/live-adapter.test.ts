import { randomUUID } from "node:crypto";
import { SCHEMA_VERSION, type ClassifyAndVerifyInput } from "@inbox-pilot/contracts";
import { describe, expect, it, vi } from "vitest";
import { CATEGORY_DEFINITIONS } from "./category-definitions.js";
import { selectJevAdapter } from "./factory.js";
import { SystemOneClient, SystemOneError, type SystemOneRequest } from "./http-client.js";
import { LiveJevAdapter } from "./live-adapter.js";

function input(overrides: Partial<ClassifyAndVerifyInput> = {}): ClassifyAndVerifyInput {
  return {
    request_id: randomUUID(),
    account_id: randomUUID(),
    normalized_content_hash: "h",
    schema_version: SCHEMA_VERSION,
    newest_message_text: "Thanks for applying to Acme for Software Engineer.",
    subject: "Application received",
    sender: { email: "jobs@acme.test", domain: "acme.test" },
    category_definitions: CATEGORY_DEFINITIONS,
    candidates: [
      {
        candidate_id: "c-company",
        field_type: "company",
        normalized_value: "Acme",
        original_value: "Acme",
        source_segment: "body",
        start: 20,
        end: 24,
        rule_id: "r1",
        parser_version: "0.1.0",
        rank: 1,
      },
    ],
    truncation_forced_review: false,
    ...overrides,
  };
}

function fakeClient(answers: Record<string, unknown>, usage = { input_tokens: 1000 }) {
  const calls: SystemOneRequest[] = [];
  return {
    calls,
    client: {
      systemOne: vi.fn(async (body: SystemOneRequest) => {
        calls.push(body);
        return { model: "jev-1.14.0", answers, usage } as never;
      }),
    },
  };
}

const confident = (choice: string, p = 0.95) => ({
  type: "choice",
  choice,
  confidence: p,
  probabilities: { [choice]: p, unknown: 1 - p },
});

describe("LiveJevAdapter", () => {
  it("sends one request with category choice, injection check, and candidate nouls", async () => {
    const { client, calls } = fakeClient({
      category: confident("application_confirmation"),
      suspicious_instruction: { type: "noul", noul: 0.01 },
      candidate_0: { type: "noul", noul: 0.93 },
    });
    const out = await new LiveJevAdapter(client, { model: "jev-latest" }).classifyAndVerify(input());

    expect(calls).toHaveLength(1);
    const q = calls[0]!.questions;
    expect(q.category).toMatchObject({ type: "choice", criteria: CATEGORY_DEFINITIONS });
    expect(q.suspicious_instruction?.type).toBe("noul");
    expect(q.candidate_0?.type).toBe("noul");
    expect(calls[0]!.model).toBe("jev-latest");

    expect(out.primary_category).toBe("application_confirmation");
    expect(out.ambiguity_flags).toEqual([]);
    expect(out.raw_score).toBe(0.95);
    expect(out.score_kind).toBe("choice_probability");
    expect(out.provider_model).toBe("jev-1.14.0");
    expect(out.candidate_verdicts).toEqual([{ candidate_id: "c-company", verdict: "SUPPORTED" }]);
    expect(out.usage?.input_tokens).toBe(1000);
    expect(out.usage?.estimated_cost_usd).toBeCloseTo(0.000042);
  });

  it("classifies confident non-recruiting mail as not_recruiting", async () => {
    const { client } = fakeClient({
      category: confident("not_recruiting", 0.97),
      suspicious_instruction: { type: "noul", noul: 0.02 },
      candidate_0: { type: "noul", noul: 0.05 },
    });
    const out = await new LiveJevAdapter(client, { model: "m" }).classifyAndVerify(input());
    expect(out.primary_category).toBe("not_recruiting");
    expect(out.ambiguity_flags).toEqual([]);
    expect(out.candidate_verdicts[0]!.verdict).toBe("REJECTED");
  });

  it("flags low-confidence and near-tie categories for review", async () => {
    const { client } = fakeClient({
      category: {
        type: "choice",
        choice: "update",
        confidence: 0.4,
        probabilities: { update: 0.45, interview: 0.4, unknown: 0.15 },
      },
      suspicious_instruction: { type: "noul", noul: 0.1 },
    });
    const out = await new LiveJevAdapter(client, { model: "m" }).classifyAndVerify(
      input({ candidates: [] }),
    );
    expect(out.ambiguity_flags).toContain("insufficient_evidence");
    expect(out.ambiguity_flags).toContain("conflicting_categories");
  });

  it("flags prompt injection and missing answers", async () => {
    const { client } = fakeClient({ suspicious_instruction: { type: "noul", noul: 0.9 } });
    const out = await new LiveJevAdapter(client, { model: "m" }).classifyAndVerify(input());
    expect(out.primary_category).toBe("unknown");
    expect(out.ambiguity_flags).toEqual(
      expect.arrayContaining(["insufficient_evidence", "suspicious_instruction"]),
    );
    expect(out.candidate_verdicts[0]!.verdict).toBe("INSUFFICIENT");
  });

  it("treats an unexpected category name as unknown", async () => {
    const { client } = fakeClient({ category: confident("spam") });
    const out = await new LiveJevAdapter(client, { model: "m" }).classifyAndVerify(input());
    expect(out.primary_category).toBe("unknown");
    expect(out.ambiguity_flags).toContain("insufficient_evidence");
  });
});

describe("SystemOneClient", () => {
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers });

  it("posts with a bearer token and retries 429 using Retry-After", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(json({ detail: "rate_limited" }, 429, { "retry-after": "0.01" }))
      .mockResolvedValueOnce(json({ model: "jev", answers: {} }));
    const client = new SystemOneClient({ apiKey: "tsk_x", fetchImpl });
    const res = await client.systemOne({ model: "jev", state: "s", questions: {} });
    expect(res.model).toBe("jev");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://api.typesafe.ai/v1/systemone");
    expect((init as RequestInit).headers).toMatchObject({ Authorization: "Bearer tsk_x" });
  });

  it("fails fast on 401 and never echoes the response body", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json({ detail: "Your mail said: secret" }, 401));
    const client = new SystemOneClient({ apiKey: "bad", fetchImpl });
    const err = await client
      .systemOne({ model: "jev", state: "s", questions: {} })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SystemOneError);
    expect((err as SystemOneError).isAuth).toBe(true);
    expect((err as Error).message).not.toContain("secret");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("surfaces max_tokens_exceeded as a non-retryable code", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json({ detail: "max_tokens_exceeded" }, 400));
    const client = new SystemOneClient({ apiKey: "k", fetchImpl });
    await expect(
      client.systemOne({ model: "jev", state: "s", questions: {} }),
    ).rejects.toThrow("systemone_http_400:max_tokens_exceeded");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("selectJevAdapter", () => {
  it("stays on the mock unless a key is set and real mail is opted in", () => {
    expect(selectJevAdapter({}).live).toBe(false);
    expect(selectJevAdapter({ TYPESAFE_API_KEY: "k" }).live).toBe(false);
    const live = selectJevAdapter({ TYPESAFE_API_KEY: "k", REAL_MAIL_TO_JEV_ENABLED: "true" });
    expect(live.live).toBe(true);
    expect(live.model).toBe("jev-latest");
  });
});
