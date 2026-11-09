ALTER TABLE "person" ADD COLUMN "bioguide_id" text;--> statement-breakpoint
ALTER TABLE "person" ADD COLUMN "terms" jsonb;--> statement-breakpoint
ALTER TABLE "person" ADD CONSTRAINT "person_bioguide_id_unique" UNIQUE("bioguide_id");