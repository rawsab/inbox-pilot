import { MessageState } from "@inbox-pilot/contracts";
import {
  createDb,
  mailboxAccounts,
  messages,
  processingJobs,
  scans,
} from "@inbox-pilot/db";
import {
  connectorForAccount,
  dedupeMessageRefs,
  discoverHistorical,
  discoverIncremental,
  type ScanBoundary,
} from "@inbox-pilot/gmail";
import { and, desc, eq, sql } from "drizzle-orm";
import { env, googleOAuthConfig, microsoftOAuthConfig } from "./env.js";
import { randomUUID } from "node:crypto";

type Db = ReturnType<typeof createDb>["db"];

const LEASE_MS = 120_000;

/** Upper bound for a single backlog scan; larger backlogs can be run in passes. */
export const MAX_BACKLOG_MESSAGES = 5000;

export type ScanKind = "incremental" | "historical" | "reconcile" | "backlog";

export type BacklogOptions = {
  /** Newest N messages to process. */
  maxMessages: number;
  /** Only look this many days back; `null` = no date limit. */
  maxDays: number | null;
};

/** Parse user/scheduler input into bounded backlog options. */
export function parseBacklogOptions(input: {
  max_messages?: unknown;
  max_days?: unknown;
}): BacklogOptions | { error: string } {
  const maxMessages = Number(input.max_messages);
  if (!Number.isInteger(maxMessages) || maxMessages < 1 || maxMessages > MAX_BACKLOG_MESSAGES) {
    return { error: `max_messages must be an integer between 1 and ${MAX_BACKLOG_MESSAGES}` };
  }
  if (input.max_days === undefined || input.max_days === null || input.max_days === "") {
    return { maxMessages, maxDays: null };
  }
  const maxDays = Number(input.max_days);
  if (!Number.isInteger(maxDays) || maxDays < 1 || maxDays > 3650) {
    return { error: "max_days must be an integer between 1 and 3650, or omitted" };
  }
  return { maxMessages, maxDays };
}

export async function runScan(opts: {
  db: Db;
  accountId: string;
  requestId: string;
  kind?: ScanKind;
  /** Required when kind is "backlog". */
  backlog?: BacklogOptions;
}): Promise<{
  scanId: string;
  status: string;
  discovered: number;
  coverageGap?: boolean;
}> {
  const { db, accountId, requestId } = opts;
  const kind = opts.kind ?? "incremental";
  if (kind === "backlog" && !opts.backlog) {
    throw new Error("backlog_options_required");
  }

  const existing = await db
    .select()
    .from(scans)
    .where(and(eq(scans.accountId, accountId), eq(scans.requestId, requestId)))
    .limit(1);
  if (existing[0]) {
    return {
      scanId: existing[0].id,
      status: existing[0].status,
      discovered: existing[0].discoveredCount,
    };
  }

  const accounts = await db
    .select()
    .from(mailboxAccounts)
    .where(eq(mailboxAccounts.id, accountId))
    .limit(1);
  const account = accounts[0];
  if (!account) {
    throw new Error("account_not_found");
  }
  if (account.pausedAt) {
    const [scan] = await db
      .insert(scans)
      .values({
        accountId,
        requestId,
        kind,
        status: "skipped_paused",
        finishedAt: new Date(),
      })
      .returning();
    return { scanId: scan!.id, status: scan!.status, discovered: 0 };
  }

  const leaseOwner = `api-${randomUUID()}`;
  const [scan] = await db
    .insert(scans)
    .values({
      accountId,
      requestId,
      kind,
      status: "running",
      leaseOwner,
      leaseExpiresAt: new Date(Date.now() + LEASE_MS),
      startedAt: new Date(),
    })
    .returning();

  try {
    const cfg = env();
    const connector = connectorForAccount(
      account,
      {
        tokenEncryptionKey: cfg.tokenEncryptionKey,
        gmailMode: cfg.gmailMode,
        outlookMode: cfg.outlookMode,
        google: googleOAuthConfig(cfg),
        microsoft: microsoftOAuthConfig(cfg),
      },
      async (encryptedRefreshToken) => {
        await db
          .update(mailboxAccounts)
          .set({ encryptedRefreshToken, updatedAt: new Date() })
          .where(eq(mailboxAccounts.id, accountId));
      },
    );

    const boundary = (account.scanBoundary ?? {
      kind: "new_only",
      maxDays: 30,
      maxMessages: 2000,
    }) as ScanBoundary;

    let discovered;
    let coverageGap = false;

    if (kind === "backlog") {
      discovered = await discoverHistorical(connector, {
        kind: "historical",
        maxDays: opts.backlog!.maxDays,
        maxMessages: opts.backlog!.maxMessages,
      });
    } else if (
      kind === "historical" ||
      kind === "reconcile" ||
      !account.historyId ||
      boundary.kind === "historical"
    ) {
      discovered = await discoverHistorical(connector, {
        ...boundary,
        kind: kind === "historical" || boundary.kind === "historical" ? "historical" : "new_only",
        maxMessages: kind === "reconcile" ? 500 : boundary.maxMessages,
      });
    } else {
      discovered = await discoverIncremental(connector, account.historyId);
      coverageGap = Boolean(discovered.coverageGap);
      if (coverageGap) {
        // Bounded recovery rescan
        discovered = await discoverHistorical(connector, {
          kind: "historical",
          maxDays: Math.min(boundary.maxDays ?? 30, 7),
          maxMessages: 500,
        });
        coverageGap = true;
      }
    }

    const refs = dedupeMessageRefs(discovered.messages);
    let inserted = 0;

    for (const ref of refs) {
      const [row] = await db
        .insert(messages)
        .values({
          accountId,
          gmailMessageId: ref.gmailMessageId,
          gmailThreadId: ref.gmailThreadId,
          internalDate: ref.internalDate,
          state: MessageState.DISCOVERED,
        })
        .onConflictDoNothing()
        .returning();
      if (row) {
        inserted += 1;
        await db
          .insert(processingJobs)
          .values({
            accountId,
            messageId: row.id,
            kind: "evaluate",
            status: "pending",
          })
          .onConflictDoNothing();
      }
    }

    // Advance cursor only after discovered IDs are committed. A backlog scan
    // only looks backwards, so it must not move an existing incremental cursor
    // past mail the cursor has not delivered yet.
    const keepCursor = kind === "backlog" && Boolean(account.historyId);
    await db
      .update(mailboxAccounts)
      .set({
        historyId: keepCursor
          ? account.historyId
          : (discovered.newHistoryId ?? account.historyId),
        cursorHealth: coverageGap ? "coverage_gap" : "healthy",
        coverageGapFrom: coverageGap ? new Date() : account.coverageGapFrom,
        coverageGapTo: coverageGap ? new Date() : account.coverageGapTo,
        updatedAt: new Date(),
      })
      .where(eq(mailboxAccounts.id, accountId));

    await db
      .update(scans)
      .set({
        status: coverageGap ? "completed_with_gap" : "completed",
        discoveredCount: inserted,
        finishedAt: new Date(),
        leaseExpiresAt: null,
      })
      .where(eq(scans.id, scan!.id));

    return {
      scanId: scan!.id,
      status: coverageGap ? "completed_with_gap" : "completed",
      discovered: inserted,
      coverageGap,
    };
  } catch (err) {
    await db
      .update(scans)
      .set({
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
        finishedAt: new Date(),
        leaseExpiresAt: null,
      })
      .where(eq(scans.id, scan!.id));
    throw err;
  }
}

export async function getScanStatus(db: Db, accountId: string) {
  const [account] = await db
    .select()
    .from(mailboxAccounts)
    .where(eq(mailboxAccounts.id, accountId))
    .limit(1);
  const recent = await db
    .select()
    .from(scans)
    .where(eq(scans.accountId, accountId))
    .orderBy(desc(scans.createdAt))
    .limit(10);
  const pendingJobs = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(processingJobs)
    .where(
      and(eq(processingJobs.accountId, accountId), eq(processingJobs.status, "pending")),
    );
  const messageCounts = await db
    .select({
      state: messages.state,
      count: sql<number>`count(*)::int`,
    })
    .from(messages)
    .where(eq(messages.accountId, accountId))
    .groupBy(messages.state);

  return {
    account: account
      ? {
          id: account.id,
          provider: account.provider,
          gmailIdentity: account.gmailIdentity,
          mode: account.mode,
          paused: Boolean(account.pausedAt),
          historyId: account.historyId,
          cursorHealth: account.cursorHealth,
          coverageGapFrom: account.coverageGapFrom,
          coverageGapTo: account.coverageGapTo,
          scanBoundary: account.scanBoundary,
          connectedAt: account.connectedAt,
        }
      : null,
    recentScans: recent.map((s) => ({
      id: s.id,
      requestId: s.requestId,
      kind: s.kind,
      status: s.status,
      discoveredCount: s.discoveredCount,
      startedAt: s.startedAt,
      finishedAt: s.finishedAt,
      error: s.error,
    })),
    pendingJobs: pendingJobs[0]?.count ?? 0,
    messagesByState: Object.fromEntries(messageCounts.map((r) => [r.state, r.count])),
  };
}
