-- AI provider/model registry, task settings, and persistent assistant conversations.
-- Idempotent: safe to re-run on databases that already have some or all objects.

-- AlterTable: AISettings
ALTER TABLE "AISettings" ADD COLUMN IF NOT EXISTS "registryMigratedAt" TIMESTAMP(3);

-- CreateTable: AIProvider
CREATE TABLE IF NOT EXISTS "AIProvider" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "source" TEXT NOT NULL DEFAULT 'user',
    "baseUrl" TEXT,
    "apiKey" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AIProvider_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "AIProvider_userId_idx" ON "AIProvider"("userId");

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'AIProvider_userId_fkey') THEN
        ALTER TABLE "AIProvider" ADD CONSTRAINT "AIProvider_userId_fkey"
            FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

-- CreateTable: AIModel
CREATE TABLE IF NOT EXISTS "AIModel" (
    "id" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "modelId" TEXT NOT NULL,
    "displayName" TEXT,
    "contextLength" INTEGER,
    "maxOutput" INTEGER,
    "reasoningStyle" TEXT,
    "effortValues" TEXT[] NOT NULL DEFAULT '{}',
    "supportsTools" BOOLEAN NOT NULL DEFAULT false,
    "capabilitySource" TEXT NOT NULL DEFAULT 'catalog',
    "defaultEffort" TEXT NOT NULL DEFAULT 'medium',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "AIModel_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "AIModel_providerId_modelId_key" ON "AIModel"("providerId", "modelId");

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'AIModel_providerId_fkey') THEN
        ALTER TABLE "AIModel" ADD CONSTRAINT "AIModel_providerId_fkey"
            FOREIGN KEY ("providerId") REFERENCES "AIProvider"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

-- CreateTable: AITaskSetting
CREATE TABLE IF NOT EXISTS "AITaskSetting" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "task" TEXT NOT NULL,
    "modelId" TEXT,
    "effort" TEXT,

    CONSTRAINT "AITaskSetting_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "AITaskSetting_userId_task_key" ON "AITaskSetting"("userId", "task");

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'AITaskSetting_userId_fkey') THEN
        ALTER TABLE "AITaskSetting" ADD CONSTRAINT "AITaskSetting_userId_fkey"
            FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'AITaskSetting_modelId_fkey') THEN
        ALTER TABLE "AITaskSetting" ADD CONSTRAINT "AITaskSetting_modelId_fkey"
            FOREIGN KEY ("modelId") REFERENCES "AIModel"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;

-- CreateTable: Conversation
CREATE TABLE IF NOT EXISTS "Conversation" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "title" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "lastMessageAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Conversation_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "Conversation_userId_lastMessageAt_idx" ON "Conversation"("userId", "lastMessageAt");

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'Conversation_userId_fkey') THEN
        ALTER TABLE "Conversation" ADD CONSTRAINT "Conversation_userId_fkey"
            FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

-- CreateTable: ConversationMessage
CREATE TABLE IF NOT EXISTS "ConversationMessage" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "role" TEXT NOT NULL,
    "parts" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'complete',
    "error" TEXT,
    "modelId" TEXT,
    "modelLabel" TEXT,
    "effort" TEXT,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "reasoningTokens" INTEGER,
    "omittedTurns" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ConversationMessage_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "ConversationMessage_conversationId_seq_key" ON "ConversationMessage"("conversationId", "seq");

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ConversationMessage_conversationId_fkey') THEN
        ALTER TABLE "ConversationMessage" ADD CONSTRAINT "ConversationMessage_conversationId_fkey"
            FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ConversationMessage_modelId_fkey') THEN
        ALTER TABLE "ConversationMessage" ADD CONSTRAINT "ConversationMessage_modelId_fkey"
            FOREIGN KEY ("modelId") REFERENCES "AIModel"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;

-- CreateTable: ConversationContextItem
CREATE TABLE IF NOT EXISTS "ConversationContextItem" (
    "id" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "articleId" TEXT,
    "title" TEXT NOT NULL,
    "url" TEXT,
    "sourceName" TEXT,
    "content" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ConversationContextItem_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "ConversationContextItem_conversationId_idx" ON "ConversationContextItem"("conversationId");
CREATE INDEX IF NOT EXISTS "ConversationContextItem_articleId_idx" ON "ConversationContextItem"("articleId");

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ConversationContextItem_conversationId_fkey') THEN
        ALTER TABLE "ConversationContextItem" ADD CONSTRAINT "ConversationContextItem_conversationId_fkey"
            FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ConversationContextItem_articleId_fkey') THEN
        ALTER TABLE "ConversationContextItem" ADD CONSTRAINT "ConversationContextItem_articleId_fkey"
            FOREIGN KEY ("articleId") REFERENCES "Article"("id") ON DELETE SET NULL ON UPDATE CASCADE;
    END IF;
END $$;
