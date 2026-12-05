-- Migration: Support posts belonging to either an Event or a Community (mutually exclusive)
ALTER TABLE "posts" ALTER COLUMN "community_id" DROP NOT NULL;
ALTER TABLE "posts" ADD COLUMN IF NOT EXISTS "event_id" UUID;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'posts_event_id_fkey'
  ) THEN
    ALTER TABLE "posts"
      ADD CONSTRAINT "posts_event_id_fkey"
      FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "idx_posts_event" ON "posts"("event_id");

ALTER TABLE "posts" DROP CONSTRAINT IF EXISTS "chk_posts_parent";
ALTER TABLE "posts"
  ADD CONSTRAINT "chk_posts_parent" CHECK (
    ("community_id" IS NOT NULL AND "event_id" IS NULL)
    OR ("community_id" IS NULL AND "event_id" IS NOT NULL)
  );
