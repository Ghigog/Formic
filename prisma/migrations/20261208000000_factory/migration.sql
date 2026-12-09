-- One person's factory map, kept whole.
CREATE TABLE "factory" (
    "ownerId" TEXT NOT NULL,
    "layout" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "factory_pkey" PRIMARY KEY ("ownerId")
);

ALTER TABLE "factory" ADD CONSTRAINT "factory_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "user"("id") ON DELETE CASCADE ON UPDATE CASCADE;
