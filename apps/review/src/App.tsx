import { useEffect, useState } from "react";

type Provider = "gmail" | "outlook";

type Account = {
  id: string;
  provider: Provider;
  gmail_identity: string;
  mode: string;
  paused: boolean;
  cursor_health: string;
  scan_boundary: unknown;
};

type Settings = {
  scope_explanation: string;
  outlook_scope_explanation: string;
  gmail_mode: string;
  outlook_mode: string;
  accounts: Account[];
};

const PROVIDER_NAMES: Record<Provider, string> = { gmail: "Gmail", outlook: "Outlook" };

type ScanStatus = {
  account: { cursorHealth: string; mode: string; paused: boolean } | null;
  recentScans: {
    id: string;
    status: string;
    discoveredCount: number;
    finishedAt: string | null;
    error: string | null;
  }[];
  pendingJobs: number;
  messagesByState: Record<string, number>;
};

export function App() {
  const [password, setPassword] = useState("local-dev-only-change-me");
  const [csrf, setCsrf] = useState<string | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [accountId, setAccountId] = useState<string | null>(null);
  const [backlogCount, setBacklogCount] = useState("500");
  const [backlogDays, setBacklogDays] = useState("");
  const [backlogResult, setBacklogResult] = useState<string | null>(null);
  const [status, setStatus] = useState<ScanStatus | null>(null);
  const [inspectId, setInspectId] = useState("");
  const [inspect, setInspect] = useState<unknown>(null);
  const [error, setError] = useState<string | null>(null);

  async function doLogin() {
    setError(null);
    const res = await fetch("/auth/login", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password }),
    });
    if (!res.ok) {
      setError("Login failed");
      return;
    }
    const data = (await res.json()) as { csrf: string };
    setCsrf(data.csrf);
  }

  async function loadSettings() {
    const res = await fetch("/settings", { credentials: "include" });
    if (!res.ok) {
      setError("Not authenticated");
      return;
    }
    const next = (await res.json()) as Settings;
    setSettings(next);
    setAccountId((current) =>
      current && next.accounts.some((a) => a.id === current)
        ? current
        : (next.accounts[0]?.id ?? null),
    );
  }

  async function connect(provider: Provider) {
    const res = await fetch(`/oauth/${provider}/start?scan_kind=historical&max_messages=200`, {
      credentials: "include",
    });
    if (!res.ok) {
      setError("Connect failed");
      return;
    }
    const data = (await res.json()) as { mock: boolean; auth_url?: string; account_id?: string };
    if (!data.mock && data.auth_url) {
      window.location.assign(data.auth_url);
      return;
    }
    if (data.account_id) setAccountId(data.account_id);
    await loadSettings();
  }

  const account = settings?.accounts.find((a) => a.id === accountId) ?? null;

  async function loadStatus() {
    if (!account) return;
    const res = await fetch(`/status/scan?account_id=${account.id}`, {
      credentials: "include",
    });
    if (!res.ok) return;
    setStatus((await res.json()) as ScanStatus);
  }

  async function triggerScan() {
    if (!account) return;
    const res = await fetch("/internal/scans", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${import.meta.env.VITE_SCHEDULER_TOKEN ?? "local-scheduler-token-change-me"}`,
      },
      body: JSON.stringify({
        account_id: account.id,
        request_id: `ui-${Date.now()}`,
        kind: "historical",
      }),
    });
    if (!res.ok) {
      setError("Scan failed");
      return;
    }
    await loadStatus();
  }

  async function runBacklog() {
    if (!account || !csrf) return;
    setError(null);
    setBacklogResult(null);
    const res = await fetch("/scans/backlog", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json", "X-CSRF-Token": csrf },
      body: JSON.stringify({
        account_id: account.id,
        max_messages: Number(backlogCount),
        max_days: backlogDays.trim() === "" ? null : Number(backlogDays),
      }),
    });
    const data = (await res.json().catch(() => ({}))) as {
      error?: string;
      discovered?: number;
      status?: string;
    };
    if (!res.ok) {
      setError(data.error ?? "Backlog scan failed");
      return;
    }
    setBacklogResult(`${data.status}: queued ${data.discovered} new message(s) for evaluation`);
    await loadStatus();
  }

  async function runInspect() {
    if (!inspectId) return;
    const res = await fetch(`/parser/inspect/${inspectId}`, { credentials: "include" });
    if (!res.ok) {
      setError("Inspect failed");
      return;
    }
    setInspect(await res.json());
  }

  useEffect(() => {
    if (csrf) void loadSettings();
  }, [csrf]);

  return (
    <main className="page">
      <h1>Inbox Pilot</h1>
      <p className="muted">
        Stage 2 — Gmail and Outlook ingestion and deterministic parsing. Dry run is the default; labels are
        per-message. Interview, offer, and rejection always need human approval later.
      </p>

      {error && <p className="error">{error}</p>}

      {!csrf ? (
        <section>
          <h2>Sign in</h2>
          <label>
            Owner password
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
            />
          </label>
          <button type="button" onClick={() => void doLogin()}>
            Continue
          </button>
        </section>
      ) : (
        <>
          <section>
            <h2>Mailboxes</h2>
            {settings && settings.accounts.length > 1 && (
              <div className="row">
                <select
                  value={accountId ?? ""}
                  onChange={(e) => {
                    setAccountId(e.target.value);
                    setStatus(null);
                  }}
                >
                  {settings.accounts.map((a) => (
                    <option key={a.id} value={a.id}>
                      {PROVIDER_NAMES[a.provider]} — {a.gmail_identity}
                    </option>
                  ))}
                </select>
              </div>
            )}
            {account && (
              <>
                <p className="muted">
                  {account.provider === "outlook"
                    ? settings?.outlook_scope_explanation
                    : settings?.scope_explanation}
                </p>
                <ul>
                  <li>Provider: {PROVIDER_NAMES[account.provider]}</li>
                  <li>Identity: {account.gmail_identity}</li>
                  <li>Mode: {account.mode}</li>
                  <li>Paused: {String(account.paused)}</li>
                  <li>Cursor: {account.cursor_health}</li>
                  <li>
                    Connector:{" "}
                    {account.provider === "outlook" ? settings?.outlook_mode : settings?.gmail_mode}
                  </li>
                </ul>
              </>
            )}
            <div className="row">
              {(["gmail", "outlook"] as const)
                .filter((p) => !settings?.accounts.some((a) => a.provider === p))
                .map((p) => {
                  const mode = p === "outlook" ? settings?.outlook_mode : settings?.gmail_mode;
                  return (
                    <button key={p} type="button" onClick={() => void connect(p)}>
                      Connect {mode === "live" ? "" : "mock "}
                      {PROVIDER_NAMES[p]}
                    </button>
                  );
                })}
            </div>
          </section>

          <section>
            <h2>Backlog</h2>
            <p className="muted">
              Process mail that already exists. Takes the newest emails first, up to the count
              you set; leave days blank to go back as far as the count allows. Results follow the
              account mode (dry run proposes only).
            </p>
            <div className="row">
              <label>
                Newest emails
                <input
                  type="number"
                  min={1}
                  max={5000}
                  value={backlogCount}
                  onChange={(e) => setBacklogCount(e.target.value)}
                />
              </label>
              <label>
                Within last N days (optional)
                <input
                  type="number"
                  min={1}
                  placeholder="no limit"
                  value={backlogDays}
                  onChange={(e) => setBacklogDays(e.target.value)}
                />
              </label>
            </div>
            <button type="button" disabled={!account} onClick={() => void runBacklog()}>
              Run backlog scan
            </button>
            {backlogResult && <p>{backlogResult}</p>}
          </section>

          <section>
            <h2>Scan status</h2>
            <div className="row">
              <button type="button" onClick={() => void loadStatus()}>
                Refresh
              </button>
              <button type="button" onClick={() => void triggerScan()}>
                Run historical scan
              </button>
            </div>
            {status && (
              <>
                <p>Pending jobs: {status.pendingJobs}</p>
                <pre>{JSON.stringify(status.messagesByState, null, 2)}</pre>
                <ul>
                  {status.recentScans.map((s) => (
                    <li key={s.id}>
                      {s.status} — discovered {s.discoveredCount}
                      {s.error ? ` — ${s.error}` : ""}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </section>

          <section>
            <h2>Parser inspect</h2>
            <div className="row">
              <input
                placeholder="message uuid"
                value={inspectId}
                onChange={(e) => setInspectId(e.target.value)}
              />
              <button type="button" onClick={() => void runInspect()}>
                Inspect
              </button>
            </div>
            {inspect != null && <pre>{JSON.stringify(inspect, null, 2)}</pre>}
          </section>
        </>
      )}
    </main>
  );
}
