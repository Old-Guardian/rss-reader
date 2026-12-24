-- Tool approvals/actions: conversation tool allowances, streaming segment start,
-- and the durable approval/action record table. Idempotent and re-runnable.

ALTER TABLE "Conversation"
    ADD COLUMN IF NOT EXISTS "allowedTools" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

ALTER TABLE "ConversationMessage"
    ADD COLUMN IF NOT EXISTS "streamingStartedAt" TIMESTAMP(3);

CREATE TABLE IF NOT EXISTS "ConversationToolApproval" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "messageId" TEXT NOT NULL,
    "toolCallId" TEXT NOT NULL,
    "toolName" TEXT NOT NULL,
    "input" JSONB NOT NULL,
    "preview" JSONB NOT NULL,
    "order" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "result" JSONB,
    "error" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "answeredAt" TIMESTAMP(3),

    CONSTRAINT "ConversationToolApproval_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ConversationToolApproval_messageId_toolCallId_key"
    ON "ConversationToolApproval"("messageId", "toolCallId");
CREATE INDEX IF NOT EXISTS "ConversationToolApproval_conversationId_idx"
    ON "ConversationToolApproval"("conversationId");
CREATE INDEX IF NOT EXISTS "ConversationToolApproval_messageId_status_idx"
    ON "ConversationToolApproval"("messageId", "status");

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ConversationToolApproval_conversationId_fkey') THEN
        ALTER TABLE "ConversationToolApproval" ADD CONSTRAINT "ConversationToolApproval_conversationId_fkey"
            FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ConversationToolApproval_messageId_fkey') THEN
        ALTER TABLE "ConversationToolApproval" ADD CONSTRAINT "ConversationToolApproval_messageId_fkey"
            FOREIGN KEY ("messageId") REFERENCES "ConversationMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;
