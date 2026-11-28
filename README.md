# Inbox Pilot

Jev-gated inbox autopilot: a personal Gmail and Outlook assistant that organizes recruiting email into namespaced labels, explains every decision, and asks for review when evidence is weak or consequences are sensitive.

## Prerequisites

- Node.js 22 (see `.nvmrc`)
- pnpm 11.9+
- Docker Desktop or compatible engine (optional if you already have PostgreSQL)

## Quick start

Database-only setup (recommended for day-to-day):

```bash
cp .env.example .env
docker compose up -d postgres
pnpm install
pnpm -r run build
pnpm db:migrate
```

`pnpm dev:api` and `pnpm dev:worker` load the repo-root `.env` automatically. Variables already exported in your shell take precedence.

Run API and worker in separate terminals:

```bash
pnpm dev:api
pnpm dev:worker
```

Health check: [http://localhost:3000/health](http://localhost:3000/health)

Replay fixtures (persists decisions, zero Gmail writes):

```bash
pnpm fixtures:replay
```

### Mock Gmail flow

Default `GMAIL_MODE=mock` in `.env`:

1. Start API + worker
2. `pnpm --filter @inbox-pilot/review dev` → sign in with `OWNER_PASSWORD` → Connect mock Gmail → Run historical scan
3. Or `POST /internal/scans` with `Authorization: Bearer $SCHEDULER_BEARER_TOKEN`

### Live Jev classification

Add `TYPESAFE_API_KEY=tsk_...` to `.env` and keep `REAL_MAIL_TO_JEV_ENABLED=true`. When the worker starts, its log line includes `"jev":{"live":true,...}`. Without both settings it uses the keyword mock.

Each message is one System One request with three kinds of questions:
- a category choice over the fixed definitions
- a prompt-injection check
- one yes/no question per parser-extracted company or role candidate

The policy then applies its gates:
- Confident `not_recruiting` mail is ignored and left untouched.
- A top category below 0.6 probability, or within 0.15 of the runner-up, goes to review.
- Interview, offer, and rejection always go to review.

A bad key (401) stops the worker without using up any message's retry budget. Outages (429/529/5xx) are retried up to 5 attempts per message. After that, the message goes to review as `jev_unavailable`. Inference rows record the resolved model and input tokens.

### Outlook

Set `OUTLOOK_MODE=mock` (default) to try the flow with the synthetic mailbox: **Connect mock Outlook** in the review UI, or `GET /oauth/outlook/start`.

For a real mailbox, register an app in Entra ID with a Web redirect URI of `http://localhost:3000/oauth/outlook/callback` and the delegated Graph permissions `offline_access`, `User.Read`, `Mail.ReadWrite`, and `MailboxSettings.Read`. Then set `MICROSOFT_CLIENT_ID`, `MICROSOFT_CLIENT_SECRET`, `MICROSOFT_TENANT` (`common` covers both personal and work accounts), and `OUTLOOK_MODE=live`.

How the Outlook connector maps to the existing pipeline:

| Gmail concept | Outlook (Microsoft Graph) |
| --- | --- |
| Message id | Immutable message id (stable across folder moves) |
| Thread id | `conversationId` |
| History cursor | Inbox delta link; an expired link (410) triggers the same bounded recovery rescan |
| `SENT` / `DRAFT` / `SPAM` / `TRASH` exclusion | Sent Items / Drafts / Junk Email / Deleted Items folders |
| Labels | Categories |

Incremental sync follows the Inbox only. Mail that rules move straight into other folders is picked up by historical, backlog, or reconcile scans. Microsoft rotates refresh tokens, so each new token is re-encrypted and stored when it arrives.

### Backlog scans

To process mail that already exists, set how far back to go: the newest *N* emails (up to 5000), and optionally only those from the last *D* days. Use the **Backlog** panel in the review UI, or:

```bash
# Owner session (cookie + CSRF header)
POST /scans/backlog  {"account_id": "...", "max_messages": 500, "max_days": 90}

# Scheduler
POST /internal/scans {"account_id": "...", "request_id": "...", "kind": "backlog", "max_messages": 500}
```

Leave out `max_days` (or set it to `null`) to go back as far as the count allows. Messages that were already discovered are skipped, so raising the count later only queues the extra ones. A backlog scan never moves the incremental cursor. Results still follow the account mode, so `dry_run` only proposes labels. The scan runs inside the request, so very large live backlogs can be slow; run them in smaller passes if needed.

### Full Compose

```bash
docker compose up --build
```

| Service | URL / port |
| --- | --- |
| API | http://localhost:3000 |
| Review UI (dev) | http://localhost:5173 |
| n8n editor | http://localhost:5678 |
| Postgres | localhost:5432 |

Import sanitized workflows from `workflows/n8n/` into n8n. Set `SCHEDULER_BEARER_TOKEN` and `INBOX_ACCOUNT_ID` in the n8n environment. Do not paste email bodies or tokens into workflow nodes.

### CI parity

```bash
pnpm typecheck
pnpm test
pnpm db:migrate
pnpm fixtures:replay
```

Public CI never receives real Gmail or Jev credentials.

Optional Jev spike (synthetic state only; requires an early-access key):

```bash
export TYPESAFE_API_KEY=tsk_...
pnpm --filter @inbox-pilot/jev spike
```

## Capabilities

- Mock or live Gmail and Outlook connect with a clear scope explanation
- Owner-chosen backlog depth (newest N emails, optionally within D days)
- Paginated discovery, history sync, and coverage-gap recovery
- Deterministic MIME/HTML parsing and ATS-aware company/role candidates (ATS brands are never treated as the employer)
- Jev-backed classification with a backend policy that can abstain or send mail to review
- Dry-run mode that proposes labels without mutating Gmail
- Scan status and parser inspection; n8n schedules scans with account references only

## Modes

| Mode | Behavior |
| --- | --- |
| `dry_run` (default) | Propose labels; never mutate Gmail (including label creation) |
| `labeling` | Add only app-owned labels after policy and/or human approval |

Sensitive categories (interview, offer, rejection) always require human approval.

## Security notes

- Never commit `.env`, OAuth tokens, or real mailbox samples
- n8n workflow exports contain account references only
- Keep Google / Microsoft / TypeSafe keys out of tracked files and workflow JSON
