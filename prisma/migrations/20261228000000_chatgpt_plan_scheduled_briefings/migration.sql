-- Scheduled briefings on ChatGPT plan: explicit background-use consent,
-- persisted failure notices, failed web slot and incomplete briefing marker.

ALTER TABLE "ChatGPTPlanConnection"
  ADD COLUMN IF NOT EXISTS "scheduledUseAllowedAt" TIMESTAMP(3);

ALTER TABLE "ChatGPTPlanConnection"
  ADD COLUMN IF NOT EXISTS "briefingNoticeReasons" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

ALTER TABLE "AISettings"
  ADD COLUMN IF NOT EXISTS "lastPlanFailedSlot" TEXT;

ALTER TABLE "Digest"
  ADD COLUMN IF NOT EXISTS "incompleteReason" TEXT;
