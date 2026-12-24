-- Agents and global custom instructions. Additive and idempotent.

ALTER TABLE "AISettings"
    ADD COLUMN IF NOT EXISTS "customInstructions" TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS "Agent" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "icon" TEXT NOT NULL,
    "prompt" TEXT NOT NULL DEFAULT '',
    "modelId" TEXT,
    "effort" TEXT,
    "tools" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "starterPrompts" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Agent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "Agent_userId_idx" ON "Agent"("userId");
CREATE INDEX IF NOT EXISTS "Agent_modelId_idx" ON "Agent"("modelId");

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Agent_userId_fkey') THEN
        ALTER TABLE "Agent" ADD CONSTRAINT "Agent_userId_fkey"
            FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Agent_modelId_fkey') THEN
        ALTER TABLE "Agent" ADD CONSTRAINT "Agent_modelId_fkey"
            FOREIGN KEY ("modelId") REFERENCES "AIModel"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;

ALTER TABLE "Conversation"
    ADD COLUMN IF NOT EXISTS "agentId" TEXT,
    ADD COLUMN IF NOT EXISTS "agentName" TEXT;

CREATE INDEX IF NOT EXISTS "Conversation_agentId_idx" ON "Conversation"("agentId");

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Conversation_agentId_fkey') THEN
        ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_agentId_fkey"
            FOREIGN KEY ("agentId") REFERENCES "Agent"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;
