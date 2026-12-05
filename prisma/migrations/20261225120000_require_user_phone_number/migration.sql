-- Enforce non-empty phone_number on all newly created user accounts at PostgreSQL level
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_users_phone_required'
  ) THEN
    ALTER TABLE "users"
      ADD CONSTRAINT "chk_users_phone_required"
      CHECK ("phone_number" IS NOT NULL AND length(btrim("phone_number")) > 0);
  END IF;
END $$;
