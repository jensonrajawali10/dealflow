ALTER TABLE "draft" ADD COLUMN "sampled" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "draft" ADD COLUMN "wrong" boolean;--> statement-breakpoint
ALTER TABLE "draft" ADD COLUMN "fetched_text_snippet" text;