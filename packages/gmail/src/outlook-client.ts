import type { MicrosoftTokenSource } from "./outlook-oauth.js";
import type {
  DiscoveredMessageRef,
  FetchedMessage,
  GmailConnector,
  GmailLabel,
  HistoryPage,
  ListPage,
  Profile,
} from "./types.js";

const GRAPH_BASE = "https://graph.microsoft.com/v1.0";
const MESSAGE_FIELDS = "id,conversationId,receivedDateTime,parentFolderId,isRead,categories";
/** Overlap when starting a delta cursor so mail arriving mid-scan is not missed. */
const DELTA_START_OVERLAP_MS = 15 * 60_000;
const MAX_RETRY_AFTER_MS = 30_000;

/**
 * Well-known folders mapped to the Gmail system label ids discovery already
 * understands, so SENT/DRAFT/SPAM/TRASH exclusion works unchanged.
 */
const WELL_KNOWN_FOLDER_LABELS = {
  inbox: "INBOX",
  sentitems: "SENT",
  drafts: "DRAFT",
  junkemail: "SPAM",
  deleteditems: "TRASH",
} as const;

type GraphMessage = {
  id?: string;
  conversationId?: string;
  receivedDateTime?: string;
  parentFolderId?: string;
  isRead?: boolean;
  categories?: string[];
  subject?: string;
  bodyPreview?: string;
  from?: { emailAddress?: { address?: string; name?: string } };
  "@removed"?: unknown;
};

type GraphCollection<T> = {
  value?: T[];
  "@odata.nextLink"?: string;
  "@odata.deltaLink"?: string;
};

export class GraphError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`graph_error:${status}:${code}`);
  }
}

function parseDate(iso: string | undefined): Date {
  const d = iso ? new Date(iso) : new Date();
  return Number.isNaN(d.getTime()) ? new Date() : d;
}

/**
 * Microsoft Graph implementation of the mailbox connector.
 *
 * - Message ids are immutable ids, so moves between folders keep the same id.
 * - Thread id is the Graph conversationId.
 * - The "history id" is a Graph delta link on the Inbox folder.
 * - Labels are Outlook categories (id == display name).
 */
export class OutlookGraphClient implements GmailConnector {
  private readonly fetchImpl: typeof fetch;
  private folderLabels: Map<string, string> | null = null;

  constructor(
    private readonly tokens: Pick<MicrosoftTokenSource, "getAccessToken">,
    opts?: { fetch?: typeof fetch },
  ) {
    this.fetchImpl = opts?.fetch ?? fetch;
  }

  private async request(
    pathOrUrl: string,
    opts?: { raw?: boolean; maxPageSize?: number },
  ): Promise<Response> {
    const url = pathOrUrl.startsWith("https://") ? pathOrUrl : `${GRAPH_BASE}${pathOrUrl}`;
    // Paging/delta links come from Graph; refuse anything else so tokens never leave Graph.
    if (!url.startsWith(`${GRAPH_BASE}/`)) throw new Error("graph_unexpected_url");

    const prefer = ['IdType="ImmutableId"'];
    if (opts?.maxPageSize) prefer.push(`odata.maxpagesize=${opts.maxPageSize}`);

    let forcedRefresh = false;
    let retried = false;
    while (true) {
      const token = await this.tokens.getAccessToken({ forceRefresh: forcedRefresh });
      const res = await this.fetchImpl(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: opts?.raw ? "text/plain" : "application/json",
          Prefer: prefer.join(", "),
        },
      });
      if (res.ok) return res;

      if (res.status === 401 && !forcedRefresh) {
        forcedRefresh = true;
        continue;
      }
      if ((res.status === 429 || res.status === 503) && !retried) {
        retried = true;
        const seconds = Number(res.headers.get("retry-after") ?? "1");
        const waitMs = Math.min(
          Number.isFinite(seconds) ? seconds * 1000 : 1000,
          MAX_RETRY_AFTER_MS,
        );
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }
      const body = (await res.json().catch(() => ({}))) as { error?: { code?: string } };
      throw new GraphError(res.status, body.error?.code ?? "unknown");
    }
  }

  private async json<T>(pathOrUrl: string, opts?: { maxPageSize?: number }): Promise<T> {
    const res = await this.request(pathOrUrl, opts);
    return (await res.json()) as T;
  }

  /** Resolve well-known folder ids once per client instance. */
  private async getFolderLabels(): Promise<Map<string, string>> {
    if (this.folderLabels) return this.folderLabels;
    const map = new Map<string, string>();
    for (const [wellKnown, label] of Object.entries(WELL_KNOWN_FOLDER_LABELS)) {
      try {
        const folder = await this.json<{ id?: string }>(`/me/mailFolders/${wellKnown}?$select=id`);
        if (folder.id) map.set(folder.id, label);
      } catch (err) {
        // Some mailboxes lack junk/drafts; skip missing folders only.
        if (!(err instanceof GraphError && err.status === 404)) throw err;
      }
    }
    this.folderLabels = map;
    return map;
  }

  private labelIdsFor(m: GraphMessage, folderLabels: Map<string, string>): string[] {
    const labels: string[] = [];
    const folderLabel = m.parentFolderId ? folderLabels.get(m.parentFolderId) : undefined;
    if (folderLabel) labels.push(folderLabel);
    if (m.isRead === false) labels.push("UNREAD");
    labels.push(...(m.categories ?? []));
    return labels;
  }

  private toRef(m: GraphMessage & { id: string }, folderLabels: Map<string, string>) {
    return {
      gmailMessageId: m.id,
      gmailThreadId: m.conversationId ?? m.id,
      internalDate: parseDate(m.receivedDateTime),
      labelIds: this.labelIdsFor(m, folderLabels),
    } satisfies DiscoveredMessageRef;
  }

  async getProfile(): Promise<Profile> {
    const me = await this.json<{ mail?: string | null; userPrincipalName?: string | null }>(
      "/me?$select=mail,userPrincipalName",
    );
    const inbox = await this.json<{ totalItemCount?: number }>(
      "/me/mailFolders/inbox?$select=totalItemCount",
    );

    // Start a delta cursor from "now" (with overlap). Graph only hands out a
    // delta link after the initial round is drained, and the filter keeps that small.
    const since = new Date(Date.now() - DELTA_START_OVERLAP_MS).toISOString();
    let next: string | undefined =
      `/me/mailFolders/inbox/messages/delta?$select=id&$filter=receivedDateTime+ge+${since}`;
    let deltaLink: string | undefined;
    while (next) {
      const page: GraphCollection<GraphMessage> = await this.json(next, { maxPageSize: 100 });
      deltaLink = page["@odata.deltaLink"];
      next = page["@odata.nextLink"];
    }

    return {
      emailAddress: me.mail ?? me.userPrincipalName ?? "",
      historyId: deltaLink ?? "",
      messagesTotal: inbox.totalItemCount,
    };
  }

  async listMessages(opts: {
    pageToken?: string;
    maxResults?: number;
    /** Gmail search syntax; not applicable to Graph and ignored. */
    q?: string;
    afterEpochSeconds?: number;
  }): Promise<ListPage> {
    const folderLabels = await this.getFolderLabels();
    let url = opts.pageToken;
    if (!url) {
      const params = [
        `$select=${MESSAGE_FIELDS}`,
        `$top=${Math.min(opts.maxResults ?? 100, 1000)}`,
        "$orderby=receivedDateTime desc",
      ];
      if (opts.afterEpochSeconds) {
        const after = new Date(opts.afterEpochSeconds * 1000).toISOString();
        params.push(`$filter=receivedDateTime ge ${after}`);
      }
      url = `/me/messages?${params.map((p) => p.replace(/ /g, "+")).join("&")}`;
    }
    const page = await this.json<GraphCollection<GraphMessage>>(url);
    const messages: DiscoveredMessageRef[] = [];
    for (const m of page.value ?? []) {
      if (!m.id) continue;
      messages.push(this.toRef(m as GraphMessage & { id: string }, folderLabels));
    }
    return { messages, nextPageToken: page["@odata.nextLink"] };
  }

  async listHistory(opts: {
    startHistoryId: string;
    pageToken?: string;
  }): Promise<HistoryPage> {
    if (!opts.startHistoryId.startsWith(`${GRAPH_BASE}/`)) {
      // Not a delta link (e.g. a Gmail-style id); force a bounded rescan.
      return { messages: [], historyId: opts.startHistoryId, expired: true };
    }
    const folderLabels = await this.getFolderLabels();
    try {
      const page = await this.json<GraphCollection<GraphMessage>>(
        opts.pageToken ?? opts.startHistoryId,
        { maxPageSize: 100 },
      );
      const messages: DiscoveredMessageRef[] = [];
      for (const m of page.value ?? []) {
        // Deletions and moves-out arrive as @removed tombstones.
        if (!m.id || m["@removed"]) continue;
        messages.push(this.toRef(m as GraphMessage & { id: string }, folderLabels));
      }
      return {
        messages,
        historyId: page["@odata.deltaLink"] ?? opts.startHistoryId,
        nextPageToken: page["@odata.nextLink"],
      };
    } catch (err) {
      if (err instanceof GraphError && (err.status === 410 || /syncstate|resync/i.test(err.code))) {
        return { messages: [], historyId: opts.startHistoryId, expired: true };
      }
      throw err;
    }
  }

  async getMessage(gmailMessageId: string): Promise<FetchedMessage | null> {
    const id = encodeURIComponent(gmailMessageId);
    try {
      const folderLabels = await this.getFolderLabels();
      const meta = await this.json<GraphMessage>(
        `/me/messages/${id}?$select=${MESSAGE_FIELDS},subject,from,bodyPreview`,
      );
      const mimeRes = await this.request(`/me/messages/${id}/$value`, { raw: true });
      const rawMime = Buffer.from(await mimeRes.arrayBuffer());
      return {
        gmailMessageId,
        gmailThreadId: meta.conversationId ?? gmailMessageId,
        internalDate: parseDate(meta.receivedDateTime),
        subject: meta.subject ?? "",
        from: meta.from?.emailAddress?.address ?? "",
        fromName: meta.from?.emailAddress?.name?.trim() || undefined,
        labelIds: this.labelIdsFor(meta, folderLabels),
        rawMime,
        snippet: meta.bodyPreview ?? undefined,
      };
    } catch (err) {
      if (err instanceof GraphError && err.status === 404) return null;
      throw err;
    }
  }

  async listLabels(): Promise<GmailLabel[]> {
    const res = await this.json<GraphCollection<{ displayName?: string }>>(
      "/me/outlook/masterCategories",
    );
    return (res.value ?? [])
      .filter((c) => c.displayName)
      .map((c) => ({ id: c.displayName!, name: c.displayName! }));
  }
}
