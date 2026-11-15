ALTER TABLE "job_page" ADD COLUMN "skipped" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "job_page_url_idx" ON "job_page" USING btree ("url");--> statement-breakpoint
ALTER TABLE "job" ADD CONSTRAINT "job_year_or_day" CHECK ("job"."year" is null or "job"."day" is null);