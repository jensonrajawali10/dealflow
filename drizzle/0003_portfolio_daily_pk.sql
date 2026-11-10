-- Reordered by hand: drizzle-kit put DROP COLUMN "id" last, but Postgres refuses a second primary key while the old one exists.
ALTER TABLE "portfolio_daily" DROP COLUMN "id";--> statement-breakpoint
DROP INDEX "portfolio_daily_person_date_uq";--> statement-breakpoint
ALTER TABLE "portfolio_daily" ADD CONSTRAINT "portfolio_daily_person_id_date_pk" PRIMARY KEY("person_id","date");