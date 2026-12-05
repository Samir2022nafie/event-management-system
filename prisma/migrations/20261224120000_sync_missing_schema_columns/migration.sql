-- Sync columns, enums, and constraints that were present in schema.prisma before V2 payment changes
ALTER TYPE "notification_type" ADD VALUE IF NOT EXISTS 'event_update';
ALTER TYPE "notification_type" ADD VALUE IF NOT EXISTS 'event_deleted';
ALTER TYPE "notification_type" ADD VALUE IF NOT EXISTS 'event_join';
ALTER TYPE "notification_type" ADD VALUE IF NOT EXISTS 'event_leave';
ALTER TYPE "notification_type" ADD VALUE IF NOT EXISTS 'event_ended';
ALTER TYPE "notification_type" ADD VALUE IF NOT EXISTS 'hangout_update';
ALTER TYPE "notification_type" ADD VALUE IF NOT EXISTS 'hangout_deleted';
ALTER TYPE "notification_type" ADD VALUE IF NOT EXISTS 'hangout_join';
ALTER TYPE "notification_type" ADD VALUE IF NOT EXISTS 'hangout_leave';
ALTER TYPE "notification_type" ADD VALUE IF NOT EXISTS 'hangout_ended';
ALTER TYPE "notification_type" ADD VALUE IF NOT EXISTS 'community_new_event';

ALTER TABLE "hangouts" ADD COLUMN IF NOT EXISTS "category_id" UUID;

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "is_location_private" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "location_id" UUID;
ALTER TABLE "users" ALTER COLUMN "last_name" DROP NOT NULL;

CREATE INDEX IF NOT EXISTS "idx_hangouts_category" ON "hangouts"("category_id");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'users_location_id_fkey') THEN
    ALTER TABLE "users" ADD CONSTRAINT "users_location_id_fkey"
      FOREIGN KEY ("location_id") REFERENCES "locations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'hangouts_category_id_fkey') THEN
    ALTER TABLE "hangouts" ADD CONSTRAINT "hangouts_category_id_fkey"
      FOREIGN KEY ("category_id") REFERENCES "categories"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
