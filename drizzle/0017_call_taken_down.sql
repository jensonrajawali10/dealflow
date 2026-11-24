ALTER TABLE "call" ADD COLUMN "taken_down_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "call" ADD COLUMN "taken_down_reason" text;