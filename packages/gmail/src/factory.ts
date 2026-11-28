import { OAuth2Client } from "google-auth-library";
import { decryptSecret, encryptSecret } from "./crypto.js";
import { createOAuthClient, type OAuthConfig } from "./oauth.js";
import { OutlookGraphClient } from "./outlook-client.js";
import { MicrosoftTokenSource, type MicrosoftOAuthConfig } from "./outlook-oauth.js";
import { RealGmailClient } from "./real-client.js";
import { SyntheticMailbox } from "./synthetic-mailbox.js";
import type { GmailConnector } from "./types.js";

export type GmailMode = "mock" | "live";

export type MailProvider = "gmail" | "outlook";

export const MAIL_PROVIDERS: readonly MailProvider[] = ["gmail", "outlook"];

export function isMailProvider(value: unknown): value is MailProvider {
  return value === "gmail" || value === "outlook";
}

let sharedMock: SyntheticMailbox | null = null;

export function getSharedMockMailbox(): SyntheticMailbox {
  if (!sharedMock) {
    sharedMock = new SyntheticMailbox(
      [
        {
          id: "seed",
          subject: "Application received",
          body: "Thank you for your application for Engineer at SeedCo. We received your application.",
          from: "careers@seedco.example",
        },
      ],
      { replicateTo: 1 },
    );
  }
  return sharedMock;
}

export function setSharedMockMailbox(mailbox: SyntheticMailbox) {
  sharedMock = mailbox;
}

export function createGmailConnector(opts: {
  mode: GmailMode;
  refreshToken?: string;
  oauth?: OAuthConfig;
}): GmailConnector {
  if (opts.mode === "mock" || !opts.refreshToken || !opts.oauth) {
    return getSharedMockMailbox();
  }
  const client = createOAuthClient(opts.oauth);
  client.setCredentials({ refresh_token: opts.refreshToken });
  return new RealGmailClient(client as OAuth2Client);
}

export function createOutlookConnector(opts: {
  mode: GmailMode;
  refreshToken?: string;
  oauth?: MicrosoftOAuthConfig;
  onRefreshToken?: (refreshToken: string) => Promise<void> | void;
}): GmailConnector {
  if (opts.mode === "mock" || !opts.refreshToken || !opts.oauth) {
    return getSharedMockMailbox();
  }
  const tokens = new MicrosoftTokenSource(opts.oauth, opts.refreshToken, {
    onRefreshToken: opts.onRefreshToken,
  });
  return new OutlookGraphClient(tokens);
}

export type ConnectorConfig = {
  tokenEncryptionKey: string;
  gmailMode: GmailMode;
  outlookMode: GmailMode;
  google?: OAuthConfig;
  microsoft?: MicrosoftOAuthConfig;
};

/**
 * Build the connector for a stored mailbox account. Rotated refresh tokens
 * (Microsoft issues a new one on each redemption) are re-encrypted and handed
 * to `persistEncryptedRefreshToken`.
 */
export function connectorForAccount(
  account: { provider: string; encryptedRefreshToken: string | null },
  cfg: ConnectorConfig,
  persistEncryptedRefreshToken?: (encrypted: string) => Promise<void>,
): GmailConnector {
  const refreshToken = account.encryptedRefreshToken
    ? decryptSecret(account.encryptedRefreshToken, cfg.tokenEncryptionKey)
    : undefined;
  if (account.provider === "outlook") {
    return createOutlookConnector({
      mode: cfg.outlookMode,
      refreshToken,
      oauth: cfg.microsoft,
      onRefreshToken: persistEncryptedRefreshToken
        ? (next) => persistEncryptedRefreshToken(encryptSecret(next, cfg.tokenEncryptionKey))
        : undefined,
    });
  }
  return createGmailConnector({ mode: cfg.gmailMode, refreshToken, oauth: cfg.google });
}
