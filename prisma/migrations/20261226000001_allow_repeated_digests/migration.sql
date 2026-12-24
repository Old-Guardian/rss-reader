-- Digests are an archive: the same day, hours and source can occur more than
-- once (Regenerate, several scheduled slots a day). schema.prisma has no such
-- constraint, and every reader picks the newest row.
DROP INDEX IF EXISTS "Digest_userId_date_hours_source_key";
