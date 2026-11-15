ALTER TABLE "flag" ADD COLUMN "decided_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "flag" ADD COLUMN "decision_note" text;--> statement-breakpoint
ALTER TABLE "job" ADD COLUMN "day" date;--> statement-breakpoint
CREATE UNIQUE INDEX "job_feed_day_uq" ON "job" USING btree ("feed","day") WHERE "job"."day" is not null;