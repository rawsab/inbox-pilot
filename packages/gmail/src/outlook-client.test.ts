import { describe, expect, it, vi } from "vitest";
import { discoverHistorical, discoverIncremental } from "./discovery.js";
import { OutlookGraphClient } from "./outlook-client.js";
import { MicrosoftTokenSource } from "./outlook-oauth.js";

const G = "https://graph.microsoft.com/v1.0";

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const FOLDERS: Record<string, string> = {
  inbox: "F_INBOX",
  sentitems: "F_SENT",
  drafts: "F_DRAFTS",
  junkemail: "F_JUNK",
  deleteditems: "F_TRASH",
};

/** Tiny Graph fake: routes by URL prefix, falls back to 404. */
function fakeGraph(routes: Record<string, (url: string) => Response>) {
  const calls: string[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    const url = String(input);
    calls.push(url);
    for (const [name, id] of Object.entries(FOLDERS)) {
      if (url === `${G}/me/mailFolders/${name}?$select=id`) return json({ id });
    }
    const match = Object.keys(routes)
      .sort((a, b) => b.length - a.length)
      .find((prefix) => url.startsWith(prefix));
    if (match) return routes[match]!(url);
    return json({ error: { code: "ErrorItemNotFound" } }, 404);
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, calls };
}

const staticTokens = { getAccessToken: async () => "at" };

describe("OutlookGraphClient", () => {
  it("paginates /me/messages and excludes sent/drafts/junk/trash via folder labels", async () => {
    const page1 = {
      value: [
        {
          id: "m1",
          conversationId: "c1",
          receivedDateTime: "2026-11-20T10:00:00Z",
          parentFolderId: "F_INBOX",
          isRead: false,
        },
        {
          id: "m2",
          conversationId: "c2",
          receivedDateTime: "2026-11-20T09:00:00Z",
          parentFolderId: "F_SENT",
          isRead: true,
        },
      ],
      "@odata.nextLink": `${G}/me/messages?$skip=2`,
    };
    const page2 = {
      value: [
        {
          id: "m3",
          conversationId: "c3",
          receivedDateTime: "2026-11-19T09:00:00Z",
          parentFolderId: "F_ARCHIVE",
          isRead: true,
          categories: ["Blue"],
        },
        {
          id: "m4",
          conversationId: "c4",
          receivedDateTime: "2026-11-19T08:00:00Z",
          parentFolderId: "F_JUNK",
          isRead: true,
        },
      ],
    };
    const { fetchImpl } = fakeGraph({
      [`${G}/me/messages?$skip=2`]: () => json(page2),
      [`${G}/me/messages?`]: () => json(page1),
      [`${G}/me?`]: () => json({ mail: "me@contoso.test" }),
      [`${G}/me/mailFolders/inbox?$select=totalItemCount`]: () => json({ totalItemCount: 4 }),
      [`${G}/me/mailFolders/inbox/messages/delta`]: () =>
        json({
          value: [],
          "@odata.deltaLink": `${G}/me/mailFolders/inbox/messages/delta?$deltatoken=abc`,
        }),
    });
    const client = new OutlookGraphClient(staticTokens, { fetch: fetchImpl });

    const result = await discoverHistorical(client, {
      kind: "historical",
      maxDays: 30,
      maxMessages: 100,
    });
    expect(result.messages.map((m) => m.gmailMessageId)).toEqual(["m1", "m3"]);
    expect(result.messages[0]!.labelIds).toEqual(["INBOX", "UNREAD"]);
    expect(result.messages[1]!.labelIds).toEqual(["Blue"]);
    expect(result.messages[0]!.gmailThreadId).toBe("c1");
    expect(result.pages).toBe(2);
    expect(result.newHistoryId).toBe(`${G}/me/mailFolders/inbox/messages/delta?$deltatoken=abc`);
  });

  it("applies the date boundary as a receivedDateTime filter", async () => {
    const { fetchImpl, calls } = fakeGraph({ [`${G}/me/messages?`]: () => json({ value: [] }) });
    const client = new OutlookGraphClient(staticTokens, { fetch: fetchImpl });
    await client.listMessages({ maxResults: 10, afterEpochSeconds: 1_790_000_000 });
    const listCall = calls.find((c) => c.startsWith(`${G}/me/messages?`))!;
    expect(listCall).toContain("$filter=receivedDateTime+ge+2026-");
    expect(listCall).toContain("$orderby=receivedDateTime+desc");
    expect(listCall).toContain("$top=10");
  });

  it("follows delta pages, skips @removed tombstones, and returns the new delta link", async () => {
    const start = `${G}/me/mailFolders/inbox/messages/delta?$deltatoken=old`;
    const { fetchImpl } = fakeGraph({
      [start]: () =>
        json({
          value: [
            {
              id: "n1",
              conversationId: "c9",
              receivedDateTime: "2026-11-27T10:00:00Z",
              parentFolderId: "F_INBOX",
            },
            { id: "gone", "@removed": { reason: "deleted" } },
          ],
          "@odata.nextLink": `${G}/me/mailFolders/inbox/messages/delta?$skiptoken=p2`,
        }),
      [`${G}/me/mailFolders/inbox/messages/delta?$skiptoken=p2`]: () =>
        json({
          value: [
            {
              id: "n2",
              conversationId: "c10",
              receivedDateTime: "2026-11-27T11:00:00Z",
              parentFolderId: "F_INBOX",
            },
          ],
          "@odata.deltaLink": `${G}/me/mailFolders/inbox/messages/delta?$deltatoken=new`,
        }),
    });
    const client = new OutlookGraphClient(staticTokens, { fetch: fetchImpl });
    const inc = await discoverIncremental(client, start);
    expect(inc.messages.map((m) => m.gmailMessageId)).toEqual(["n1", "n2"]);
    expect(inc.newHistoryId).toBe(`${G}/me/mailFolders/inbox/messages/delta?$deltatoken=new`);
    expect(inc.coverageGap).toBe(false);
  });

  it("reports a coverage gap when the delta token has expired", async () => {
    const start = `${G}/me/mailFolders/inbox/messages/delta?$deltatoken=stale`;
    const { fetchImpl } = fakeGraph({
      [start]: () => json({ error: { code: "SyncStateNotFound" } }, 410),
    });
    const client = new OutlookGraphClient(staticTokens, { fetch: fetchImpl });
    const inc = await discoverIncremental(client, start);
    expect(inc.coverageGap).toBe(true);
  });

  it("treats a non-Graph cursor as expired instead of fetching it", async () => {
    const { fetchImpl, calls } = fakeGraph({});
    const client = new OutlookGraphClient(staticTokens, { fetch: fetchImpl });
    const page = await client.listHistory({ startHistoryId: "https://evil.test/steal" });
    expect(page.expired).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("fetches raw MIME and sender metadata for a message", async () => {
    const mime = "From: Recruiter <jobs@contoso.test>\r\nSubject: Hello\r\n\r\nBody";
    const { fetchImpl } = fakeGraph({
      [`${G}/me/messages/AAMk%3D%3D/$value`]: () => new Response(mime, { status: 200 }),
      [`${G}/me/messages/AAMk%3D%3D?`]: () =>
        json({
          id: "AAMk==",
          conversationId: "conv",
          receivedDateTime: "2026-11-26T12:00:00Z",
          parentFolderId: "F_INBOX",
          isRead: true,
          subject: "Hello",
          from: { emailAddress: { address: "jobs@contoso.test", name: "Recruiter " } },
          bodyPreview: "Body",
        }),
    });
    const client = new OutlookGraphClient(staticTokens, { fetch: fetchImpl });
    const msg = await client.getMessage("AAMk==");
    expect(msg?.rawMime.toString("utf8")).toBe(mime);
    expect(msg?.from).toBe("jobs@contoso.test");
    expect(msg?.fromName).toBe("Recruiter");
    expect(msg?.gmailThreadId).toBe("conv");
    expect(msg?.labelIds).toEqual(["INBOX"]);
  });

  it("returns null for a message that no longer exists", async () => {
    const { fetchImpl } = fakeGraph({});
    const client = new OutlookGraphClient(staticTokens, { fetch: fetchImpl });
    expect(await client.getMessage("missing")).toBeNull();
  });

  it("maps master categories to labels", async () => {
    const { fetchImpl } = fakeGraph({
      [`${G}/me/outlook/masterCategories`]: () =>
        json({ value: [{ displayName: "Recruiting/Offer" }, { displayName: "Red" }, {}] }),
    });
    const client = new OutlookGraphClient(staticTokens, { fetch: fetchImpl });
    expect(await client.listLabels()).toEqual([
      { id: "Recruiting/Offer", name: "Recruiting/Offer" },
      { id: "Red", name: "Red" },
    ]);
  });

  it("refreshes the access token once on 401", async () => {
    let n = 0;
    const getAccessToken = vi.fn(async (opts?: { forceRefresh?: boolean }) =>
      opts?.forceRefresh ? "fresh" : "stale",
    );
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
      n += 1;
      const auth = (init?.headers as Record<string, string>).Authorization;
      return auth === "Bearer fresh" ? json({ value: [] }) : json({}, 401);
    }) as unknown as typeof fetch;
    const client = new OutlookGraphClient({ getAccessToken }, { fetch: fetchImpl });
    expect(await client.listLabels()).toEqual([]);
    expect(n).toBe(2);
    expect(getAccessToken).toHaveBeenLastCalledWith({ forceRefresh: true });
  });
});

describe("MicrosoftTokenSource", () => {
  const cfg = {
    clientId: "cid",
    clientSecret: "sec",
    redirectUri: "http://x/cb",
    tenant: "common",
  };

  it("caches access tokens and reports rotated refresh tokens", async () => {
    const onRefreshToken = vi.fn();
    const fetchImpl = vi.fn(async () =>
      json({ access_token: "at1", refresh_token: "rt2", expires_in: 3600 }),
    ) as unknown as typeof fetch;
    const source = new MicrosoftTokenSource(cfg, "rt1", { fetch: fetchImpl, onRefreshToken });
    expect(await source.getAccessToken()).toBe("at1");
    expect(await source.getAccessToken()).toBe("at1");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(onRefreshToken).toHaveBeenCalledWith("rt2");
  });

  it("surfaces token errors without leaking the response description", async () => {
    const fetchImpl = vi.fn(async () =>
      json({ error: "invalid_grant", error_description: "secret details" }, 400),
    ) as unknown as typeof fetch;
    const source = new MicrosoftTokenSource(cfg, "rt1", { fetch: fetchImpl });
    await expect(source.getAccessToken()).rejects.toThrow("microsoft_token_error:invalid_grant");
  });
});
