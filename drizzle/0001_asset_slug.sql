ALTER TABLE "asset" ADD COLUMN "slug" text;--> statement-breakpoint
ALTER TABLE "asset" ADD CONSTRAINT "asset_slug_unique" UNIQUE("slug");