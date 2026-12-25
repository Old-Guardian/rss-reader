-- ChatGPT plan connection (plan connection): one per user, provider-side tokens
-- and pending sign-in kept in a separate encrypted row.

ALTER TABLE "AIModel" ADD COLUMN IF NOT EXISTS "available" BOOLEAN NOT NULL DEFAULT true;

CREATE TABLE IF NOT EXISTS "ChatGPTPlanConnection" (
  "id" TEXT NOT NULL,
  "providerId" TEXT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'disconnected',
  "clientId" TEXT,
  "subject" TEXT,
  "hostId" TEXT,
  "accessToken" TEXT,
  "refreshToken" TEXT,
  "idToken" TEXT,
  "accessTokenExpiresAt" TIMESTAMP(3),
  "scopes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  "pendingSignIn" TEXT,
  "pendingExpiresAt" TIMESTAMP(3),
  "revision" INTEGER NOT NULL DEFAULT 0,
  "connectedAt" TIMESTAMP(3),
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "ChatGPTPlanConnection_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ChatGPTPlanConnection_providerId_key"
  ON "ChatGPTPlanConnection"("providerId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'ChatGPTPlanConnection_providerId_fkey'
      AND conrelid = '"ChatGPTPlanConnection"'::regclass
  ) THEN
    ALTER TABLE "ChatGPTPlanConnection"
      ADD CONSTRAINT "ChatGPTPlanConnection_providerId_fkey"
      FOREIGN KEY ("providerId") REFERENCES "AIProvider"("id")
      ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END
$$;

-- At most one "ChatGPT plan" provider per user, enforced by the database.
CREATE UNIQUE INDEX IF NOT EXISTS "AIProvider_one_chatgpt_plan_per_user"
  ON "AIProvider"("userId")
  WHERE "kind" = 'chatgpt-plan';
