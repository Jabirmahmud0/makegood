CREATE TABLE "affected_lines" (
	"id" text PRIMARY KEY NOT NULL,
	"store_id" text NOT NULL,
	"incident_id" text NOT NULL,
	"order_id" text NOT NULL,
	"order_line_id" text NOT NULL,
	"variant_id" text NOT NULL,
	"placed_at" timestamp with time zone NOT NULL,
	"confidence" text NOT NULL,
	"reason_code" text NOT NULL,
	"reason" text NOT NULL,
	"quantity" integer NOT NULL,
	"effective_quantity" integer NOT NULL,
	"unit_price_charged_amount" bigint NOT NULL,
	"intended_unit_price_amount" bigint NOT NULL,
	"owed_amount" bigint NOT NULL,
	"merchant_loss_amount" bigint NOT NULL,
	"currency" text NOT NULL,
	"needs_review" boolean DEFAULT false NOT NULL,
	"evidence_json" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "affected_lines_currency_iso_chk" CHECK ("affected_lines"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "affected_lines_confidence_chk" CHECK ("affected_lines"."confidence" IN ('confirmed', 'possible')),
	CONSTRAINT "affected_lines_qty_chk" CHECK ("affected_lines"."quantity" >= 0 AND "affected_lines"."effective_quantity" >= 0),
	CONSTRAINT "affected_lines_amounts_non_negative_chk" CHECK ("affected_lines"."unit_price_charged_amount" >= 0 AND "affected_lines"."intended_unit_price_amount" >= 0 AND "affected_lines"."owed_amount" >= 0 AND "affected_lines"."merchant_loss_amount" >= 0)
);
--> statement-breakpoint
CREATE TABLE "audit_events" (
	"id" text PRIMARY KEY NOT NULL,
	"store_id" text NOT NULL,
	"incident_id" text,
	"actor_type" text NOT NULL,
	"actor_id" text NOT NULL,
	"event_type" text NOT NULL,
	"details_json" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "audit_events_actor_type_chk" CHECK ("audit_events"."actor_type" IN ('human', 'system', 'agent'))
);
--> statement-breakpoint
CREATE TABLE "changes" (
	"id" text PRIMARY KEY NOT NULL,
	"store_id" text NOT NULL,
	"variant_id" text NOT NULL,
	"previous_price_amount" bigint,
	"new_price_amount" bigint NOT NULL,
	"currency" text NOT NULL,
	"earliest_changed_at" timestamp with time zone NOT NULL,
	"latest_changed_at" timestamp with time zone NOT NULL,
	"source" text NOT NULL,
	"source_event_id" text,
	"agent_name" text,
	"agent_session_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "changes_currency_iso_chk" CHECK ("changes"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "changes_new_price_non_negative_chk" CHECK ("changes"."new_price_amount" >= 0),
	CONSTRAINT "changes_prev_price_non_negative_chk" CHECK ("changes"."previous_price_amount" IS NULL OR "changes"."previous_price_amount" >= 0),
	CONSTRAINT "changes_bounds_order_chk" CHECK ("changes"."earliest_changed_at" <= "changes"."latest_changed_at")
);
--> statement-breakpoint
CREATE TABLE "incidents" (
	"id" text PRIMARY KEY NOT NULL,
	"store_id" text NOT NULL,
	"status" text NOT NULL,
	"kind" text NOT NULL,
	"title" text NOT NULL,
	"currency" text NOT NULL,
	"grace_period_ms" integer NOT NULL,
	"intended_prices_json" jsonb NOT NULL,
	"exposure_windows_json" jsonb NOT NULL,
	"confirmed_by" text,
	"confirmed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "incidents_currency_iso_chk" CHECK ("incidents"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "incidents_grace_period_non_negative_chk" CHECK ("incidents"."grace_period_ms" >= 0),
	CONSTRAINT "incidents_status_chk" CHECK ("incidents"."status" IN ('suggested', 'confirmed', 'approved', 'recovering', 'completed', 'dismissed')),
	CONSTRAINT "incidents_kind_chk" CHECK ("incidents"."kind" IN ('overcharge', 'undercharge', 'mixed'))
);
--> statement-breakpoint
CREATE TABLE "jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"store_id" text NOT NULL,
	"job_type" text NOT NULL,
	"dedupe_key" text,
	"payload_json" jsonb NOT NULL,
	"status" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"max_attempts" integer DEFAULT 5 NOT NULL,
	"run_after" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_owner" text,
	"lease_expires_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "jobs_status_chk" CHECK ("jobs"."status" IN ('queued', 'leased', 'done', 'failed', 'dead')),
	CONSTRAINT "jobs_attempts_chk" CHECK ("jobs"."attempts" >= 0 AND "jobs"."max_attempts" >= 1)
);
--> statement-breakpoint
CREATE TABLE "price_intervals" (
	"id" text PRIMARY KEY NOT NULL,
	"store_id" text NOT NULL,
	"variant_id" text NOT NULL,
	"price_amount" bigint NOT NULL,
	"currency" text NOT NULL,
	"valid_from_earliest" timestamp with time zone NOT NULL,
	"valid_from_latest" timestamp with time zone NOT NULL,
	"valid_to_earliest" timestamp with time zone,
	"valid_to_latest" timestamp with time zone,
	"source_change_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "price_intervals_currency_iso_chk" CHECK ("price_intervals"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "price_intervals_price_non_negative_chk" CHECK ("price_intervals"."price_amount" >= 0),
	CONSTRAINT "price_intervals_from_bounds_chk" CHECK ("price_intervals"."valid_from_earliest" <= "price_intervals"."valid_from_latest"),
	CONSTRAINT "price_intervals_to_bounds_chk" CHECK (("price_intervals"."valid_to_earliest" IS NULL AND "price_intervals"."valid_to_latest" IS NULL) OR ("price_intervals"."valid_to_earliest" IS NOT NULL AND "price_intervals"."valid_to_latest" IS NOT NULL AND "price_intervals"."valid_to_earliest" <= "price_intervals"."valid_to_latest"))
);
--> statement-breakpoint
CREATE TABLE "recovery_actions" (
	"id" text PRIMARY KEY NOT NULL,
	"store_id" text NOT NULL,
	"incident_id" text NOT NULL,
	"plan_id" text NOT NULL,
	"action_type" text NOT NULL,
	"target_id" text NOT NULL,
	"idempotency_key" text NOT NULL,
	"status" text NOT NULL,
	"amount" bigint NOT NULL,
	"currency" text NOT NULL,
	"payload_json" jsonb NOT NULL,
	"external_ref" text,
	"last_error" text,
	"intent_recorded_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recovery_actions_currency_iso_chk" CHECK ("recovery_actions"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "recovery_actions_type_chk" CHECK ("recovery_actions"."action_type" IN ('restore_price', 'refund_order')),
	CONSTRAINT "recovery_actions_status_chk" CHECK ("recovery_actions"."status" IN ('pending', 'in_progress', 'done', 'failed', 'needs_review', 'conflict', 'skipped')),
	CONSTRAINT "recovery_actions_amount_non_negative_chk" CHECK ("recovery_actions"."amount" >= 0)
);
--> statement-breakpoint
CREATE TABLE "recovery_plans" (
	"id" text PRIMARY KEY NOT NULL,
	"store_id" text NOT NULL,
	"incident_id" text NOT NULL,
	"status" text NOT NULL,
	"currency" text NOT NULL,
	"total_refund_amount" bigint NOT NULL,
	"action_count" integer NOT NULL,
	"frozen_plan_json" jsonb NOT NULL,
	"approved_by" text,
	"approved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "recovery_plans_currency_iso_chk" CHECK ("recovery_plans"."currency" ~ '^[A-Z]{3}$'),
	CONSTRAINT "recovery_plans_status_chk" CHECK ("recovery_plans"."status" IN ('draft', 'approved', 'executing', 'completed', 'cancelled')),
	CONSTRAINT "recovery_plans_non_negative_chk" CHECK ("recovery_plans"."total_refund_amount" >= 0 AND "recovery_plans"."action_count" >= 0),
	CONSTRAINT "recovery_plans_approval_required_chk" CHECK ("recovery_plans"."status" IN ('draft', 'cancelled') OR ("recovery_plans"."approved_by" IS NOT NULL AND "recovery_plans"."approved_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "stores" (
	"id" text PRIMARY KEY NOT NULL,
	"shop_domain" text NOT NULL,
	"currency" text NOT NULL,
	"encrypted_access_token" text,
	"settings_json" jsonb NOT NULL,
	"connected_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "stores_currency_iso_chk" CHECK ("stores"."currency" ~ '^[A-Z]{3}$')
);
--> statement-breakpoint
ALTER TABLE "affected_lines" ADD CONSTRAINT "affected_lines_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "affected_lines" ADD CONSTRAINT "affected_lines_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "audit_events" ADD CONSTRAINT "audit_events_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "changes" ADD CONSTRAINT "changes_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "incidents" ADD CONSTRAINT "incidents_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "jobs" ADD CONSTRAINT "jobs_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "price_intervals" ADD CONSTRAINT "price_intervals_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "price_intervals" ADD CONSTRAINT "price_intervals_source_change_id_changes_id_fk" FOREIGN KEY ("source_change_id") REFERENCES "public"."changes"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recovery_actions" ADD CONSTRAINT "recovery_actions_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recovery_actions" ADD CONSTRAINT "recovery_actions_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recovery_actions" ADD CONSTRAINT "recovery_actions_plan_id_recovery_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."recovery_plans"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recovery_plans" ADD CONSTRAINT "recovery_plans_store_id_stores_id_fk" FOREIGN KEY ("store_id") REFERENCES "public"."stores"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "recovery_plans" ADD CONSTRAINT "recovery_plans_incident_id_incidents_id_fk" FOREIGN KEY ("incident_id") REFERENCES "public"."incidents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "affected_lines_store_incident_line_uidx" ON "affected_lines" USING btree ("store_id","incident_id","order_line_id");--> statement-breakpoint
CREATE INDEX "affected_lines_store_incident_order_idx" ON "affected_lines" USING btree ("store_id","incident_id","order_id");--> statement-breakpoint
CREATE INDEX "audit_events_store_created_idx" ON "audit_events" USING btree ("store_id","created_at");--> statement-breakpoint
CREATE INDEX "audit_events_store_incident_created_idx" ON "audit_events" USING btree ("store_id","incident_id","created_at");--> statement-breakpoint
CREATE INDEX "changes_store_variant_latest_idx" ON "changes" USING btree ("store_id","variant_id","latest_changed_at");--> statement-breakpoint
CREATE UNIQUE INDEX "changes_store_source_event_uidx" ON "changes" USING btree ("store_id","source_event_id") WHERE "changes"."source_event_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "incidents_store_status_created_idx" ON "incidents" USING btree ("store_id","status","created_at");--> statement-breakpoint
CREATE INDEX "jobs_claim_idx" ON "jobs" USING btree ("status","run_after");--> statement-breakpoint
CREATE INDEX "jobs_store_status_idx" ON "jobs" USING btree ("store_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "jobs_store_dedupe_uidx" ON "jobs" USING btree ("store_id","dedupe_key") WHERE "jobs"."dedupe_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "price_intervals_store_variant_from_idx" ON "price_intervals" USING btree ("store_id","variant_id","valid_from_latest");--> statement-breakpoint
CREATE UNIQUE INDEX "recovery_actions_once_per_incident_uidx" ON "recovery_actions" USING btree ("store_id","incident_id","target_id","action_type");--> statement-breakpoint
CREATE UNIQUE INDEX "recovery_actions_idempotency_key_uidx" ON "recovery_actions" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "recovery_actions_store_plan_status_idx" ON "recovery_actions" USING btree ("store_id","plan_id","status");--> statement-breakpoint
CREATE INDEX "recovery_plans_store_incident_idx" ON "recovery_plans" USING btree ("store_id","incident_id");--> statement-breakpoint
CREATE UNIQUE INDEX "stores_shop_domain_uidx" ON "stores" USING btree ("shop_domain");