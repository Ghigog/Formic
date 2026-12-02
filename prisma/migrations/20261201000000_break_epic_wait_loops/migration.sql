-- Two Epics that wait for each other freeze every ticket in both. Of each
-- pair, drop the wait held by the earlier Epic (number, then creation time),
-- so the later one keeps waiting for the earlier one.
DELETE FROM "epic_dependency" d
USING "epic" a, "epic" b, "epic_dependency" r
WHERE d."epicId" = a."id"
  AND d."waitsForEpicId" = b."id"
  AND r."epicId" = d."waitsForEpicId"
  AND r."waitsForEpicId" = d."epicId"
  AND (
    COALESCE(a."number", 2147483647) < COALESCE(b."number", 2147483647)
    OR (
      COALESCE(a."number", 2147483647) = COALESCE(b."number", 2147483647)
      AND (a."createdAt" < b."createdAt" OR (a."createdAt" = b."createdAt" AND a."id" < b."id"))
    )
  );
