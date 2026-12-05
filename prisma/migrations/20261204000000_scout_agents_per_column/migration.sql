-- Scouts get an agent per column; the board-wide one becomes In Progress's.
ALTER TABLE "project" ADD COLUMN "scoutAgents" JSONB NOT NULL DEFAULT '{}';
UPDATE "project" SET "scoutAgents" = jsonb_build_object('in_progress', "scoutPresetId") WHERE "scoutPresetId" IS NOT NULL;
ALTER TABLE "project" DROP COLUMN "scoutPresetId";
