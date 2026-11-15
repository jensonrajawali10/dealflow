CREATE TABLE "job_page" (
	"id" serial PRIMARY KEY NOT NULL,
	"job_id" integer NOT NULL,
	"unit" text NOT NULL,
	"url" text NOT NULL,
	"published_at" date,
	"text" text,
	"title" text,
	"outlet" text,
	"done" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "model_usage" (
	"day" date PRIMARY KEY NOT NULL,
	"requests" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "job_page" ADD CONSTRAINT "job_page_job_id_job_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."job"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "job_page_job_unit_url_uq" ON "job_page" USING btree ("job_id","unit","url");--> statement-breakpoint
CREATE UNIQUE INDEX "job_feed_year_uq" ON "job" USING btree ("feed","year") WHERE "job"."year" is not null;