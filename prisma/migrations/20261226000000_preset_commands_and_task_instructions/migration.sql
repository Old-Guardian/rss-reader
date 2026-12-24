-- Preset commands and per-task additional instructions. Additive and idempotent.

ALTER TABLE "User"
    ADD COLUMN IF NOT EXISTS "presetCommandsSeededAt" TIMESTAMP(3);

ALTER TABLE "AITaskSetting"
    ADD COLUMN IF NOT EXISTS "instructions" TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS "PresetCommand" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "nameKey" TEXT NOT NULL,
    "prompt" TEXT NOT NULL,
    "position" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PresetCommand_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "PresetCommand_userId_position_idx" ON "PresetCommand"("userId", "position");
CREATE UNIQUE INDEX IF NOT EXISTS "PresetCommand_userId_nameKey_key" ON "PresetCommand"("userId", "nameKey");

DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'PresetCommand_userId_fkey') THEN
        ALTER TABLE "PresetCommand" ADD CONSTRAINT "PresetCommand_userId_fkey"
            FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
    END IF;
END $$;
