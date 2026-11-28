ALTER TABLE "mailbox_accounts" ADD COLUMN IF NOT EXISTS "provider" text DEFAULT 'gmail' NOT NULL;
--> statement-breakpoint
ALTER TABLE "oauth_states" ADD COLUMN IF NOT EXISTS "provider" text DEFAULT 'gmail' NOT NULL;
--> statement-breakpoint
DROP INDEX IF EXISTS "mailbox_accounts_owner_gmail_uidx";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "mailbox_accounts_owner_provider_identity_uidx" ON "mailbox_accounts" USING btree ("owner_id","provider","gmail_identity");
