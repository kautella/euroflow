ALTER TABLE "Member" ADD COLUMN "emailVerified" BOOLEAN NOT NULL DEFAULT false;

-- Successful email-code verification opens a session. Its audit entry survives session expiry.
UPDATE "Member" AS member
SET "emailVerified" = true
WHERE EXISTS (
    SELECT 1 FROM "AuditEntry" AS entry
    WHERE entry."actorId" = member."id" AND entry."event" = 'session.opened'
);
