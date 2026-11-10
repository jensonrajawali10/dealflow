ALTER TABLE "call" ADD COLUMN "owner" text;--> statement-breakpoint
ALTER TABLE "call" ADD COLUMN "amount_range" text;--> statement-breakpoint
ALTER TABLE "call" ADD COLUMN "claim_topic" text;--> statement-breakpoint
ALTER TABLE "draft" ADD COLUMN "kind" text DEFAULT 'call' NOT NULL;--> statement-breakpoint
ALTER TABLE "draft" ADD COLUMN "reason" text;--> statement-breakpoint
ALTER TABLE "draft" ADD COLUMN "feed" text;--> statement-breakpoint
ALTER TABLE "draft" ADD COLUMN "status" text DEFAULT 'pending' NOT NULL;--> statement-breakpoint
ALTER TABLE "draft" ADD COLUMN "external_id" text;--> statement-breakpoint
ALTER TABLE "draft" ADD COLUMN "owner" text;--> statement-breakpoint
ALTER TABLE "draft" ADD COLUMN "amount_range" text;--> statement-breakpoint
ALTER TABLE "draft" ADD COLUMN "trade_date" date;--> statement-breakpoint
ALTER TABLE "draft" ADD CONSTRAINT "draft_external_id_unique" UNIQUE("external_id");