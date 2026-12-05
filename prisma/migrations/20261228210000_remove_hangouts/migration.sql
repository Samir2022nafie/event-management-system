-- Remove all Hangouts notifications, moderation actions/reports, constraints, tables, and enums
DELETE FROM "notifications"
WHERE "related_entity_type" = 'hangout'
   OR "type"::text LIKE 'hangout_%';

DELETE FROM "moderation_actions"
WHERE "report_id" IN (
  SELECT "id" FROM "reports" WHERE "reported_hangout_id" IS NOT NULL
);

DELETE FROM "reports"
WHERE "reported_hangout_id" IS NOT NULL;

ALTER TABLE "reports" DROP CONSTRAINT IF EXISTS "chk_reports_target";
ALTER TABLE "reports" DROP COLUMN IF EXISTS "reported_hangout_id";
ALTER TABLE "reports"
  ADD CONSTRAINT "chk_reports_target"
  CHECK (
    (
      (reported_user_id IS NOT NULL)::int +
      (reported_post_id IS NOT NULL)::int +
      (reported_comment_id IS NOT NULL)::int +
      (reported_event_id IS NOT NULL)::int
    ) = 1
  );

DROP TABLE IF EXISTS "saved_hangouts" CASCADE;
DROP TABLE IF EXISTS "hangout_bans" CASCADE;
DROP TABLE IF EXISTS "hangout_join_requests" CASCADE;
DROP TABLE IF EXISTS "hangout_participants" CASCADE;
DROP TABLE IF EXISTS "hangout_allowed_subcommunities" CASCADE;
DROP TABLE IF EXISTS "hangout_allowed_communities" CASCADE;
DROP TABLE IF EXISTS "hangouts" CASCADE;

DROP TYPE IF EXISTS "hangout_join_type" CASCADE;
DROP TYPE IF EXISTS "hangout_request_status" CASCADE;
