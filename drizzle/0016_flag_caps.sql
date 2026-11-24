ALTER TABLE "flag" ADD COLUMN "visitor" text;--> statement-breakpoint
ALTER TABLE "flag" ADD COLUMN "created_at" timestamp with time zone DEFAULT now() NOT NULL;