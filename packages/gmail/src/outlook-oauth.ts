/**
 * Microsoft identity platform (v2) OAuth for Outlook / Microsoft Graph.
 * Plain fetch — no MSAL dependency. PKCE + confidential client.
 */

export const OUTLOOK_SCOPES = [
  "offline_access",
  "User.Read",
  "Mail.ReadWrite",
  "MailboxSettings.Read",
] as const;

export type MicrosoftOAuthConfig = {
  clientId: string;
  clientSecret: string;
  redirectUri: string;
  /** "common", "consumers", "organizations", or a tenant id. */
  tenant: string;
};

type FetchLike = typeof fetch;

type TokenResponse = {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
};

function authority(cfg: MicrosoftOAuthConfig): string {
  return `https://login.microsoftonline.com/${encodeURIComponent(cfg.tenant || "common")}/oauth2/v2.0`;
}

export function buildMicrosoftAuthUrl(
  cfg: MicrosoftOAuthConfig,
  opts: { state: string; codeChallenge: string },
): string {
  const params = new URLSearchParams({
    client_id: cfg.clientId,
    response_type: "code",
    redirect_uri: cfg.redirectUri,
    response_mode: "query",
    scope: OUTLOOK_SCOPES.join(" "),
    state: opts.state,
    code_challenge: opts.codeChallenge,
    code_challenge_method: "S256",
    prompt: "select_account",
  });
  return `${authority(cfg)}/authorize?${params.toString()}`;
}

async function postToken(
  cfg: MicrosoftOAuthConfig,
  body: Record<string, string>,
  fetchImpl: FetchLike,
): Promise<TokenResponse> {
  const res = await fetchImpl(`${authority(cfg)}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      scope: OUTLOOK_SCOPES.join(" "),
      ...body,
    }).toString(),
  });
  const json = (await res.json().catch(() => ({}))) as TokenResponse;
  if (!res.ok || json.error) {
    // Never include tokens or descriptions that may echo request data.
    throw new Error(`microsoft_token_error:${json.error ?? res.status}`);
  }
  return json;
}

export async function exchangeMicrosoftCode(
  cfg: MicrosoftOAuthConfig,
  opts: { code: string; codeVerifier: string; fetch?: FetchLike },
): Promise<{ refreshToken: string; accessToken: string; email?: string }> {
  const fetchImpl = opts.fetch ?? fetch;
  const tokens = await postToken(
    cfg,
    {
      grant_type: "authorization_code",
      code: opts.code,
      redirect_uri: cfg.redirectUri,
      code_verifier: opts.codeVerifier,
    },
    fetchImpl,
  );
  if (!tokens.refresh_token) {
    throw new Error("oauth_missing_refresh_token");
  }
  if (!tokens.access_token) {
    throw new Error("oauth_missing_access_token");
  }
  const me = await fetchImpl("https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName", {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  const profile = (await me.json().catch(() => ({}))) as {
    mail?: string | null;
    userPrincipalName?: string | null;
  };
  return {
    refreshToken: tokens.refresh_token,
    accessToken: tokens.access_token,
    email: profile.mail ?? profile.userPrincipalName ?? undefined,
  };
}

/**
 * Caches an access token and refreshes it on demand. Microsoft rotates refresh
 * tokens on every redemption, so callers should persist `onRefreshToken` values.
 */
export class MicrosoftTokenSource {
  private accessToken: string | undefined;
  private expiresAt = 0;
  private refreshToken: string;
  private readonly fetchImpl: FetchLike;
  private readonly onRefreshToken?: (refreshToken: string) => Promise<void> | void;

  constructor(
    private readonly cfg: MicrosoftOAuthConfig,
    refreshToken: string,
    opts?: {
      fetch?: FetchLike;
      onRefreshToken?: (refreshToken: string) => Promise<void> | void;
    },
  ) {
    this.refreshToken = refreshToken;
    this.fetchImpl = opts?.fetch ?? fetch;
    this.onRefreshToken = opts?.onRefreshToken;
  }

  async getAccessToken(opts?: { forceRefresh?: boolean }): Promise<string> {
    // Refresh a minute early to avoid racing expiry mid-request.
    if (!opts?.forceRefresh && this.accessToken && Date.now() < this.expiresAt - 60_000) {
      return this.accessToken;
    }
    const tokens = await postToken(
      this.cfg,
      { grant_type: "refresh_token", refresh_token: this.refreshToken },
      this.fetchImpl,
    );
    if (!tokens.access_token) throw new Error("microsoft_token_error:missing_access_token");
    this.accessToken = tokens.access_token;
    this.expiresAt = Date.now() + (tokens.expires_in ?? 3600) * 1000;
    if (tokens.refresh_token && tokens.refresh_token !== this.refreshToken) {
      this.refreshToken = tokens.refresh_token;
      await this.onRefreshToken?.(tokens.refresh_token);
    }
    return this.accessToken;
  }
}

export function outlookScopeExplanation(): string {
  return (
    "Inbox Pilot requests Microsoft Graph Mail.ReadWrite so it can read messages and add " +
    "app-owned Recruiting/* categories, plus MailboxSettings.Read to detect existing " +
    "categories. It will not move, delete, send, or mark messages read. Backend " +
    "allowlists further restrict every write."
  );
}
