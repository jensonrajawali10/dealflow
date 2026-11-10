ALTER TABLE "draft" ADD COLUMN "not_scorable_reason" text;--> statement-breakpoint
ALTER TABLE "draft" ADD COLUMN "claim_topic" text;--> statement-breakpoint
ALTER TABLE "draft" ADD COLUMN "call_id" integer;--> statement-breakpoint
ALTER TABLE "draft" ADD CONSTRAINT "draft_call_id_call_id_fk" FOREIGN KEY ("call_id") REFERENCES "public"."call"("id") ON DELETE no action ON UPDATE no action;