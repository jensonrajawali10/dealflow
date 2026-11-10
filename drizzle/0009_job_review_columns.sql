ALTER TABLE "job" ALTER COLUMN "status" SET DEFAULT 'queued';--> statement-breakpoint
ALTER TABLE "job" ADD COLUMN "cursor" jsonb;--> statement-breakpoint
ALTER TABLE "job" ADD COLUMN "mistakes" jsonb;--> statement-breakpoint
-- Hand-added: the old default was "pending"; any such job (nothing is deployed) becomes "queued", the new first status.
UPDATE "job" SET "status" = 'queued' WHERE "status" = 'pending';
