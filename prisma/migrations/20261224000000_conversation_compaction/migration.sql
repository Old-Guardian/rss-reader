-- Conversation compaction storage + cached estimatedTokens on context items.
-- Idempotent: safe to re-run on databases that already have some or all objects.

ALTER TABLE "ConversationContextItem" ADD COLUMN IF NOT EXISTS "estimatedTokens" INTEGER;

CREATE TABLE IF NOT EXISTS "ConversationCompaction" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "throughMessageId" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "modelId" TEXT,
    "modelLabel" TEXT,
    "effort" TEXT,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "reasoningTokens" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ConversationCompaction_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ConversationCompaction_conversationId_createdAt_idx" ON "ConversationCompaction"("conversationId", "createdAt");
CREATE INDEX IF NOT EXISTS "ConversationCompaction_throughMessageId_idx" ON "ConversationCompaction"("throughMessageId");
CREATE INDEX IF NOT EXISTS "ConversationCompaction_modelId_idx" ON "ConversationCompaction"("modelId");

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ConversationCompaction_conversationId_fkey') THEN
        ALTER TABLE "ConversationCompaction" ADD CONSTRAINT "ConversationCompaction_conversationId_fkey"
            FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ConversationCompaction_throughMessageId_fkey') THEN
        ALTER TABLE "ConversationCompaction" ADD CONSTRAINT "ConversationCompaction_throughMessageId_fkey"
            FOREIGN KEY ("throughMessageId") REFERENCES "ConversationMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ConversationCompaction_modelId_fkey') THEN
        ALTER TABLE "ConversationCompaction" ADD CONSTRAINT "ConversationCompaction_modelId_fkey"
            FOREIGN KEY ("modelId") REFERENCES "AIModel"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;
