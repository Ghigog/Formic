-- The factory's QA building: the head it is testing, and the head it passed.
ALTER TABLE "ticket" ADD COLUMN "qaHead" TEXT;
ALTER TABLE "ticket" ADD COLUMN "qaSha" TEXT;
