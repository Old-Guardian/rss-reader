-- Context item ownership by conversation message + truncated item ids on assistant messages.
-- Idempotent: safe to re-run on databases that already have some or all objects.

ALTER TABLE "ConversationContextItem" ADD COLUMN IF NOT EXISTS "messageId" TEXT;

ALTER TABLE "ConversationMessage" ADD COLUMN IF NOT EXISTS "truncatedItemIds" TEXT[] NOT NULL DEFAULT '{}';

-- Backfill each existing item with its conversation's lowest-seq user message.
-- Items in conversations without a user message stay NULL; rows that already
-- have an owner are never touched.
UPDATE "ConversationContextItem" AS ci
SET "messageId" = owner."id"
FROM (
    SELECT DISTINCT ON ("conversationId") "conversationId", "id"
    FROM "ConversationMessage"
    WHERE "role" = 'user'
    ORDER BY "conversationId", "seq" ASC
) AS owner
WHERE ci."conversationId" = owner."conversationId"
  AND ci."messageId" IS NULL;

CREATE INDEX IF NOT EXISTS "ConversationContextItem_messageId_idx" ON "ConversationContextItem"("messageId");

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ConversationContextItem_messageId_fkey') THEN
        ALTER TABLE "ConversationContextItem" ADD CONSTRAINT "ConversationContextItem_messageId_fkey"
            FOREIGN KEY ("messageId") REFERENCES "ConversationMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;
