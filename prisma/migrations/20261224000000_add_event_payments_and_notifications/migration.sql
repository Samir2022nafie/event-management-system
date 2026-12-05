-- Add notification types for event payments and gate check-ins
ALTER TYPE "notification_type" ADD VALUE IF NOT EXISTS 'event_payment';
ALTER TYPE "notification_type" ADD VALUE IF NOT EXISTS 'event_checked_in';

-- Create payment status enum
CREATE TYPE "payment_status" AS ENUM ('pending', 'paid', 'failed', 'canceled');

-- Create event_payments table tying payments, events, users, and QR check-in state
CREATE TABLE "event_payments" (
    "id" UUID NOT NULL,
    "event_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "tx_ref" VARCHAR(120) NOT NULL,
    "provider" VARCHAR(30) NOT NULL DEFAULT 'chapa',
    "provider_ref" VARCHAR(255),
    "checkout_url" TEXT,
    "amount" DECIMAL(10,2) NOT NULL,
    "currency" VARCHAR(3) NOT NULL DEFAULT 'ETB',
    "status" "payment_status" NOT NULL DEFAULT 'pending',
    "qr_token" VARCHAR(512),
    "paid_at" TIMESTAMPTZ(6),
    "checked_in_at" TIMESTAMPTZ(6),
    "checked_in_by" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "event_payments_pkey" PRIMARY KEY ("id")
);

ALTER TABLE "event_payments"
  ADD CONSTRAINT "chk_event_payments_amount"
  CHECK (amount > 0);

CREATE UNIQUE INDEX "event_payments_tx_ref_key" ON "event_payments"("tx_ref");
CREATE UNIQUE INDEX "event_payments_qr_token_key" ON "event_payments"("qr_token");
CREATE INDEX "idx_event_payments_event_user" ON "event_payments"("event_id", "user_id");
CREATE INDEX "idx_event_payments_status" ON "event_payments"("status");

ALTER TABLE "event_payments"
  ADD CONSTRAINT "event_payments_event_id_fkey"
  FOREIGN KEY ("event_id") REFERENCES "events"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "event_payments"
  ADD CONSTRAINT "event_payments_user_id_fkey"
  FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "event_payments"
  ADD CONSTRAINT "event_payments_checked_in_by_fkey"
  FOREIGN KEY ("checked_in_by") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Prevent duplicate push tokens per user
CREATE UNIQUE INDEX IF NOT EXISTS "uq_user_devices_user_token" ON "user_devices"("user_id", "device_token");
