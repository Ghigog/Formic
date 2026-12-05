-- Scouts get an agent per column; the board-wide one becomes In Progress's.
ALTER TABLE "project" ADD COLUMN "scoutAgents" JSONB NOT NULL DEFAULT '{}';
UPDATE "project" SET "scoutAgents" = jsonb_build_object('in_progress', "scoutPresetId") WHERE "scoutPresetId" IS NOT NULL;
ALTER TABLE "project" DROP COLUMN "scoutPresetId";

-- A scout's second opinion in a card's chat.
ALTER TABLE "card_chat_message" ADD COLUMN "scout" BOOLEAN NOT NULL DEFAULT false;
