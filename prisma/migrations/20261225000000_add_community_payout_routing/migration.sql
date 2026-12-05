-- Add community owner Chapa payout routing columns and payment split ledger columns
ALTER TABLE "communities"
  ADD COLUMN IF NOT EXISTS "payout_account_name" VARCHAR(150),
  ADD COLUMN IF NOT EXISTS "payout_bank_slug" VARCHAR(60),
  ADD COLUMN IF NOT EXISTS "payout_bank_name" VARCHAR(120),
  ADD COLUMN IF NOT EXISTS "payout_account_number" VARCHAR(60),
  ADD COLUMN IF NOT EXISTS "chapa_subaccount_ref" VARCHAR(120),
  ADD COLUMN IF NOT EXISTS "platform_fee_percent" DECIMAL(5, 2) NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS "payout_updated_at" TIMESTAMPTZ(6);

ALTER TABLE "event_payments"
  ADD COLUMN IF NOT EXISTS "recipient_user_id" UUID,
  ADD COLUMN IF NOT EXISTS "chapa_subaccount_ref" VARCHAR(120),
  ADD COLUMN IF NOT EXISTS "owner_share_amount" DECIMAL(10, 2),
  ADD COLUMN IF NOT EXISTS "platform_fee_amount" DECIMAL(10, 2) NOT NULL DEFAULT 0;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'event_payments_recipient_user_id_fkey'
  ) THEN
    ALTER TABLE "event_payments"
      ADD CONSTRAINT "event_payments_recipient_user_id_fkey"
      FOREIGN KEY ("recipient_user_id") REFERENCES "users"("id")
      ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "idx_event_payments_recipient" ON "event_payments"("recipient_user_id");
