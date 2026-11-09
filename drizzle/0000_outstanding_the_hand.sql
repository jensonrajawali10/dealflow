CREATE TABLE "asset" (
	"id" serial PRIMARY KEY NOT NULL,
	"ticker" text,
	"name" text NOT NULL,
	"type" text NOT NULL,
	"level_symbol" text,
	"return_symbol" text,
	"return_proxy_asset_id" integer,
	"delisted_on" date
);
--> statement-breakpoint
CREATE TABLE "asset_ticker" (
	"id" serial PRIMARY KEY NOT NULL,
	"asset_id" integer NOT NULL,
	"ticker" text NOT NULL,
	"valid_from" date,
	"valid_to" date
);
--> statement-breakpoint
CREATE TABLE "call" (
	"id" serial PRIMARY KEY NOT NULL,
	"external_id" text,
	"person_id" integer NOT NULL,
	"asset_id" integer,
	"made_at" timestamp with time zone NOT NULL,
	"type" text NOT NULL,
	"direction" text,
	"target_value" double precision,
	"deadline" date,
	"claim_text" text,
	"resolution_test" text,
	"resolution" boolean,
	"deadline_moved" boolean DEFAULT false NOT NULL,
	"source_id" integer,
	"thread_id" integer,
	"previous_call_id" integer,
	"status" text DEFAULT 'open' NOT NULL,
	"not_scorable_reason" text,
	"trade_date" date,
	"trade_role" text,
	"reaffirms_call_id" integer,
	CONSTRAINT "call_external_id_unique" UNIQUE("external_id")
);
--> statement-breakpoint
CREATE TABLE "change_log" (
	"id" serial PRIMARY KEY NOT NULL,
	"call_id" integer NOT NULL,
	"changed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"field" text NOT NULL,
	"old_value" text,
	"new_value" text,
	"reason" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "draft" (
	"id" serial PRIMARY KEY NOT NULL,
	"job_id" integer,
	"person_id" integer,
	"asset_id" integer,
	"made_at" timestamp with time zone,
	"type" text,
	"direction" text,
	"target_value" double precision,
	"deadline" date,
	"claim_text" text,
	"resolution_test" text,
	"source_id" integer,
	"previous_call_id" integer,
	"confidence" text,
	"agent_notes" text
);
--> statement-breakpoint
CREATE TABLE "flag" (
	"id" serial PRIMARY KEY NOT NULL,
	"call_id" integer NOT NULL,
	"email" text,
	"reason" text NOT NULL,
	"status" text DEFAULT 'open' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "job" (
	"id" serial PRIMARY KEY NOT NULL,
	"feed" text NOT NULL,
	"year" integer,
	"status" text DEFAULT 'pending' NOT NULL,
	"cost_so_far" double precision DEFAULT 0 NOT NULL,
	"cost_cap" double precision,
	"error_rate" double precision
);
--> statement-breakpoint
CREATE TABLE "outcome" (
	"id" serial PRIMARY KEY NOT NULL,
	"call_id" integer NOT NULL,
	"rule" integer,
	"verdict" text NOT NULL,
	"not_scorable_reason" text,
	"entry_date" date,
	"entry_price" double precision,
	"exit_date" date,
	"exit_price" double precision,
	"asset_return" double precision,
	"benchmark_return" double precision,
	"excess_return" double precision,
	"miss_pct" double precision,
	"ret_1m" double precision,
	"ret_3m" double precision,
	"benchmark_1m" double precision,
	"benchmark_3m" double precision,
	CONSTRAINT "outcome_call_id_unique" UNIQUE("call_id")
);
--> statement-breakpoint
CREATE TABLE "person" (
	"id" serial PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"group" text NOT NULL,
	"role" text,
	"organization" text,
	CONSTRAINT "person_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "person_stats" (
	"person_id" integer PRIMARY KEY NOT NULL,
	"group" text NOT NULL,
	"cagr" double precision,
	"benchmark_cagr" double precision,
	"gap" double precision,
	"inverse_gap" double precision,
	"hit_rate" double precision,
	"closed_scored" integer DEFAULT 0 NOT NULL,
	"scorable_calls" integer DEFAULT 0 NOT NULL,
	"all_calls" integer DEFAULT 0 NOT NULL,
	"scorable_share" double precision,
	"avg_miss_pct" double precision,
	"deadlines_moved" integer DEFAULT 0 NOT NULL,
	"resolved_claims" integer DEFAULT 0 NOT NULL,
	"claim_wilson" double precision,
	"span_days" integer,
	"eligible" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "portfolio_daily" (
	"id" serial PRIMARY KEY NOT NULL,
	"person_id" integer NOT NULL,
	"date" date NOT NULL,
	"value" double precision NOT NULL,
	"benchmark_value" double precision NOT NULL,
	"inverse_value" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "price_gap_log" (
	"id" serial PRIMARY KEY NOT NULL,
	"asset_id" integer NOT NULL,
	"date" date NOT NULL,
	"used_date" date NOT NULL
);
--> statement-breakpoint
CREATE TABLE "prices" (
	"id" serial PRIMARY KEY NOT NULL,
	"asset_id" integer NOT NULL,
	"date" date NOT NULL,
	"close" double precision NOT NULL,
	"adj_close" double precision NOT NULL
);
--> statement-breakpoint
CREATE TABLE "review_log" (
	"id" serial PRIMARY KEY NOT NULL,
	"draft_id" integer NOT NULL,
	"reviewer" text NOT NULL,
	"decision" text NOT NULL,
	"changed_fields" jsonb,
	"at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "source" (
	"id" serial PRIMARY KEY NOT NULL,
	"url" text NOT NULL,
	"archived_url" text,
	"outlet" text,
	"published_at" timestamp with time zone,
	"excerpt" text,
	"link_ok" boolean DEFAULT true NOT NULL,
	"checked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "thread" (
	"id" serial PRIMARY KEY NOT NULL,
	"person_id" integer NOT NULL,
	"asset_id" integer,
	"topic" text
);
--> statement-breakpoint
ALTER TABLE "asset_ticker" ADD CONSTRAINT "asset_ticker_asset_id_asset_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."asset"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "call" ADD CONSTRAINT "call_person_id_person_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."person"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "call" ADD CONSTRAINT "call_asset_id_asset_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."asset"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "call" ADD CONSTRAINT "call_source_id_source_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."source"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "call" ADD CONSTRAINT "call_thread_id_thread_id_fk" FOREIGN KEY ("thread_id") REFERENCES "public"."thread"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "change_log" ADD CONSTRAINT "change_log_call_id_call_id_fk" FOREIGN KEY ("call_id") REFERENCES "public"."call"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "draft" ADD CONSTRAINT "draft_job_id_job_id_fk" FOREIGN KEY ("job_id") REFERENCES "public"."job"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "draft" ADD CONSTRAINT "draft_person_id_person_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."person"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "draft" ADD CONSTRAINT "draft_asset_id_asset_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."asset"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "draft" ADD CONSTRAINT "draft_source_id_source_id_fk" FOREIGN KEY ("source_id") REFERENCES "public"."source"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "flag" ADD CONSTRAINT "flag_call_id_call_id_fk" FOREIGN KEY ("call_id") REFERENCES "public"."call"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outcome" ADD CONSTRAINT "outcome_call_id_call_id_fk" FOREIGN KEY ("call_id") REFERENCES "public"."call"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "person_stats" ADD CONSTRAINT "person_stats_person_id_person_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."person"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "portfolio_daily" ADD CONSTRAINT "portfolio_daily_person_id_person_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."person"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "price_gap_log" ADD CONSTRAINT "price_gap_log_asset_id_asset_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."asset"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "prices" ADD CONSTRAINT "prices_asset_id_asset_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."asset"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "review_log" ADD CONSTRAINT "review_log_draft_id_draft_id_fk" FOREIGN KEY ("draft_id") REFERENCES "public"."draft"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "thread" ADD CONSTRAINT "thread_person_id_person_id_fk" FOREIGN KEY ("person_id") REFERENCES "public"."person"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "thread" ADD CONSTRAINT "thread_asset_id_asset_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."asset"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "call_person_idx" ON "call" USING btree ("person_id");--> statement-breakpoint
CREATE INDEX "call_thread_idx" ON "call" USING btree ("thread_id");--> statement-breakpoint
CREATE UNIQUE INDEX "portfolio_daily_person_date_uq" ON "portfolio_daily" USING btree ("person_id","date");--> statement-breakpoint
CREATE UNIQUE INDEX "prices_asset_date_uq" ON "prices" USING btree ("asset_id","date");