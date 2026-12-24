-- Add tool-loop metadata fields to ConversationMessage (idempotent).
ALTER TABLE "ConversationMessage"
  ADD COLUMN IF NOT EXISTS "lastStepInputTokens" INTEGER,
  ADD COLUMN IF NOT EXISTS "toolStepLimitReached" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "budgetLimitReached" BOOLEAN NOT NULL DEFAULT false;
