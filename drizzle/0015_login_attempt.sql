CREATE TABLE "login_attempt" (
	"id" serial PRIMARY KEY NOT NULL,
	"visitor" text NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "login_attempt_at_idx" ON "login_attempt" USING btree ("at");