ALTER TYPE "public"."resale_payout_status" ADD VALUE 'sending' BEFORE 'disputed';--> statement-breakpoint
ALTER TYPE "public"."resale_payout_status" ADD VALUE 'failed' BEFORE 'disputed';--> statement-breakpoint
ALTER TABLE "resale_payouts" ADD COLUMN "dispute_resolved_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "resale_payouts" ADD COLUMN "payout_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "resale_payouts" ADD COLUMN "payout_requested_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "resale_payouts" ADD COLUMN "b2c_originator_id" text;--> statement-breakpoint
ALTER TABLE "resale_payouts" ADD COLUMN "b2c_conversation_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "resale_payouts_b2c_originator_uq" ON "resale_payouts" USING btree ("b2c_originator_id");--> statement-breakpoint
CREATE INDEX "resale_payouts_b2c_conversation_idx" ON "resale_payouts" USING btree ("b2c_conversation_id");