import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from "drizzle-orm/pg-core";

export interface StoreSettingsRecord {
  readonly gracePeriodMs: number;
  readonly bulkVariantThreshold: number;
  readonly bulkWindowMs: number;
  readonly largePriceMoveBasisPoints: number;
  readonly planSecondConfirmationLimitAmount?: number;
}

export interface StoredMoneyRecord {
  readonly amount: number;
  readonly currency: string;
}

export const stores = pgTable(
  "stores",
  {
    id: text("id").primaryKey(),
    shopDomain: text("shop_domain").notNull(),
    currency: text("currency").notNull(),
    /** Encrypted at rest; never store or log raw tokens. Nullable for local simulated stores. */
    encryptedAccessToken: text("encrypted_access_token"),
    settingsJson: jsonb("settings_json").$type<StoreSettingsRecord>().notNull(),
    connectedAt: timestamp("connected_at", { withTimezone: true, mode: "date" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("stores_shop_domain_uidx").on(table.shopDomain),
    check("stores_currency_iso_chk", sql`${table.currency} ~ '^[A-Z]{3}$'`),
  ],
);

export const changes = pgTable(
  "changes",
  {
    id: text("id").primaryKey(),
    storeId: text("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    variantId: text("variant_id").notNull(),
    previousPriceAmount: bigint("previous_price_amount", { mode: "number" }),
    newPriceAmount: bigint("new_price_amount", { mode: "number" }).notNull(),
    currency: text("currency").notNull(),
    earliestChangedAt: timestamp("earliest_changed_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    latestChangedAt: timestamp("latest_changed_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    source: text("source").notNull(),
    sourceEventId: text("source_event_id"),
    agentName: text("agent_name"),
    agentSessionId: text("agent_session_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    index("changes_store_variant_latest_idx").on(
      table.storeId,
      table.variantId,
      table.latestChangedAt,
    ),
    uniqueIndex("changes_store_source_event_uidx")
      .on(table.storeId, table.sourceEventId)
      .where(sql`${table.sourceEventId} IS NOT NULL`),
    check("changes_currency_iso_chk", sql`${table.currency} ~ '^[A-Z]{3}$'`),
    check("changes_new_price_non_negative_chk", sql`${table.newPriceAmount} >= 0`),
    check(
      "changes_prev_price_non_negative_chk",
      sql`${table.previousPriceAmount} IS NULL OR ${table.previousPriceAmount} >= 0`,
    ),
    check("changes_bounds_order_chk", sql`${table.earliestChangedAt} <= ${table.latestChangedAt}`),
  ],
);

export const priceIntervals = pgTable(
  "price_intervals",
  {
    id: text("id").primaryKey(),
    storeId: text("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    variantId: text("variant_id").notNull(),
    priceAmount: bigint("price_amount", { mode: "number" }).notNull(),
    currency: text("currency").notNull(),
    validFromEarliest: timestamp("valid_from_earliest", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    validFromLatest: timestamp("valid_from_latest", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    validToEarliest: timestamp("valid_to_earliest", { withTimezone: true, mode: "date" }),
    validToLatest: timestamp("valid_to_latest", { withTimezone: true, mode: "date" }),
    sourceChangeId: text("source_change_id").references(() => changes.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    index("price_intervals_store_variant_from_idx").on(
      table.storeId,
      table.variantId,
      table.validFromLatest,
    ),
    check("price_intervals_currency_iso_chk", sql`${table.currency} ~ '^[A-Z]{3}$'`),
    check("price_intervals_price_non_negative_chk", sql`${table.priceAmount} >= 0`),
    check(
      "price_intervals_from_bounds_chk",
      sql`${table.validFromEarliest} <= ${table.validFromLatest}`,
    ),
    check(
      "price_intervals_to_bounds_chk",
      sql`(${table.validToEarliest} IS NULL AND ${table.validToLatest} IS NULL) OR (${table.validToEarliest} IS NOT NULL AND ${table.validToLatest} IS NOT NULL AND ${table.validToEarliest} <= ${table.validToLatest})`,
    ),
  ],
);

export type IncidentStatus =
  "suggested" | "confirmed" | "approved" | "recovering" | "completed" | "dismissed";

export type IncidentKind = "overcharge" | "undercharge" | "mixed";

export const incidents = pgTable(
  "incidents",
  {
    id: text("id").primaryKey(),
    storeId: text("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    status: text("status").$type<IncidentStatus>().notNull(),
    kind: text("kind").$type<IncidentKind>().notNull(),
    title: text("title").notNull(),
    currency: text("currency").notNull(),
    gracePeriodMs: integer("grace_period_ms").notNull(),
    intendedPricesJson: jsonb("intended_prices_json")
      .$type<Readonly<Record<string, StoredMoneyRecord>>>()
      .notNull(),
    exposureWindowsJson: jsonb("exposure_windows_json")
      .$type<readonly Record<string, unknown>[]>()
      .notNull(),
    confirmedBy: text("confirmed_by"),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    index("incidents_store_status_created_idx").on(table.storeId, table.status, table.createdAt),
    check("incidents_currency_iso_chk", sql`${table.currency} ~ '^[A-Z]{3}$'`),
    check("incidents_grace_period_non_negative_chk", sql`${table.gracePeriodMs} >= 0`),
    check(
      "incidents_status_chk",
      sql`${table.status} IN ('suggested', 'confirmed', 'approved', 'recovering', 'completed', 'dismissed')`,
    ),
    check("incidents_kind_chk", sql`${table.kind} IN ('overcharge', 'undercharge', 'mixed')`),
  ],
);

export type AffectedLineConfidence = "confirmed" | "possible";

/**
 * Affected order lines for an incident. Stores order/line IDs and integer amounts only;
 * never stores customer names, emails, or addresses (AGENTS.md Rule 7).
 */
export const affectedLines = pgTable(
  "affected_lines",
  {
    id: text("id").primaryKey(),
    storeId: text("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    incidentId: text("incident_id")
      .notNull()
      .references(() => incidents.id, { onDelete: "cascade" }),
    orderId: text("order_id").notNull(),
    orderLineId: text("order_line_id").notNull(),
    variantId: text("variant_id").notNull(),
    placedAt: timestamp("placed_at", { withTimezone: true, mode: "date" }).notNull(),
    confidence: text("confidence").$type<AffectedLineConfidence>().notNull(),
    reasonCode: text("reason_code").notNull(),
    reason: text("reason").notNull(),
    quantity: integer("quantity").notNull(),
    effectiveQuantity: integer("effective_quantity").notNull(),
    unitPriceChargedAmount: bigint("unit_price_charged_amount", { mode: "number" }).notNull(),
    intendedUnitPriceAmount: bigint("intended_unit_price_amount", { mode: "number" }).notNull(),
    owedAmount: bigint("owed_amount", { mode: "number" }).notNull(),
    merchantLossAmount: bigint("merchant_loss_amount", { mode: "number" }).notNull(),
    currency: text("currency").notNull(),
    needsReview: boolean("needs_review").default(false).notNull(),
    evidenceJson: jsonb("evidence_json").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    uniqueIndex("affected_lines_store_incident_line_uidx").on(
      table.storeId,
      table.incidentId,
      table.orderLineId,
    ),
    index("affected_lines_store_incident_order_idx").on(
      table.storeId,
      table.incidentId,
      table.orderId,
    ),
    check("affected_lines_currency_iso_chk", sql`${table.currency} ~ '^[A-Z]{3}$'`),
    check("affected_lines_confidence_chk", sql`${table.confidence} IN ('confirmed', 'possible')`),
    check(
      "affected_lines_qty_chk",
      sql`${table.quantity} >= 0 AND ${table.effectiveQuantity} >= 0`,
    ),
    check(
      "affected_lines_amounts_non_negative_chk",
      sql`${table.unitPriceChargedAmount} >= 0 AND ${table.intendedUnitPriceAmount} >= 0 AND ${table.owedAmount} >= 0 AND ${table.merchantLossAmount} >= 0`,
    ),
  ],
);

export type RecoveryPlanStatus = "draft" | "approved" | "executing" | "completed" | "cancelled";

export const recoveryPlans = pgTable(
  "recovery_plans",
  {
    id: text("id").primaryKey(),
    storeId: text("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    incidentId: text("incident_id")
      .notNull()
      .references(() => incidents.id, { onDelete: "cascade" }),
    status: text("status").$type<RecoveryPlanStatus>().notNull(),
    currency: text("currency").notNull(),
    totalRefundAmount: bigint("total_refund_amount", { mode: "number" }).notNull(),
    actionCount: integer("action_count").notNull(),
    frozenPlanJson: jsonb("frozen_plan_json").$type<Record<string, unknown>>().notNull(),
    approvedBy: text("approved_by"),
    approvedAt: timestamp("approved_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    index("recovery_plans_store_incident_idx").on(table.storeId, table.incidentId),
    check("recovery_plans_currency_iso_chk", sql`${table.currency} ~ '^[A-Z]{3}$'`),
    check(
      "recovery_plans_status_chk",
      sql`${table.status} IN ('draft', 'approved', 'executing', 'completed', 'cancelled')`,
    ),
    check(
      "recovery_plans_non_negative_chk",
      sql`${table.totalRefundAmount} >= 0 AND ${table.actionCount} >= 0`,
    ),
    // AGENTS.md Rule 4: a plan cannot move past draft without a recorded human approver and timestamp.
    check(
      "recovery_plans_approval_required_chk",
      sql`${table.status} IN ('draft', 'cancelled') OR (${table.approvedBy} IS NOT NULL AND ${table.approvedAt} IS NOT NULL)`,
    ),
  ],
);

export type RecoveryActionType = "restore_price" | "refund_order";

export type RecoveryActionStatus =
  "pending" | "in_progress" | "done" | "failed" | "needs_review" | "conflict" | "skipped";

export const recoveryActions = pgTable(
  "recovery_actions",
  {
    id: text("id").primaryKey(),
    storeId: text("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    incidentId: text("incident_id")
      .notNull()
      .references(() => incidents.id, { onDelete: "cascade" }),
    planId: text("plan_id")
      .notNull()
      .references(() => recoveryPlans.id, { onDelete: "cascade" }),
    actionType: text("action_type").$type<RecoveryActionType>().notNull(),
    /** variantId for restore_price; orderId for refund_order. */
    targetId: text("target_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    status: text("status").$type<RecoveryActionStatus>().notNull(),
    amount: bigint("amount", { mode: "number" }).notNull(),
    currency: text("currency").notNull(),
    payloadJson: jsonb("payload_json").$type<Record<string, unknown>>().notNull(),
    externalRef: text("external_ref"),
    lastError: text("last_error"),
    /** Saved before calling any external store/refund API (AGENTS.md Rule 5). */
    intentRecordedAt: timestamp("intent_recorded_at", { withTimezone: true, mode: "date" }),
    completedAt: timestamp("completed_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    // PRD 10.4: guarantee at most one refund per order (and one price restore per variant) per incident.
    uniqueIndex("recovery_actions_once_per_incident_uidx").on(
      table.storeId,
      table.incidentId,
      table.targetId,
      table.actionType,
    ),
    uniqueIndex("recovery_actions_idempotency_key_uidx").on(table.idempotencyKey),
    index("recovery_actions_store_plan_status_idx").on(table.storeId, table.planId, table.status),
    check("recovery_actions_currency_iso_chk", sql`${table.currency} ~ '^[A-Z]{3}$'`),
    check(
      "recovery_actions_type_chk",
      sql`${table.actionType} IN ('restore_price', 'refund_order')`,
    ),
    check(
      "recovery_actions_status_chk",
      sql`${table.status} IN ('pending', 'in_progress', 'done', 'failed', 'needs_review', 'conflict', 'skipped')`,
    ),
    check("recovery_actions_amount_non_negative_chk", sql`${table.amount} >= 0`),
  ],
);

export type AuditActorType = "human" | "system" | "agent";

/** Append-only log of every incident, approval, and recovery decision. */
export const auditEvents = pgTable(
  "audit_events",
  {
    id: text("id").primaryKey(),
    storeId: text("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    incidentId: text("incident_id").references(() => incidents.id, { onDelete: "set null" }),
    actorType: text("actor_type").$type<AuditActorType>().notNull(),
    actorId: text("actor_id").notNull(),
    eventType: text("event_type").notNull(),
    detailsJson: jsonb("details_json").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    index("audit_events_store_created_idx").on(table.storeId, table.createdAt),
    index("audit_events_store_incident_created_idx").on(
      table.storeId,
      table.incidentId,
      table.createdAt,
    ),
    check("audit_events_actor_type_chk", sql`${table.actorType} IN ('human', 'system', 'agent')`),
  ],
);

export type JobStatus = "queued" | "leased" | "done" | "failed" | "dead";

/** Postgres-backed job queue polled with SELECT ... FOR UPDATE SKIP LOCKED (PRD 10.2). */
export const jobs = pgTable(
  "jobs",
  {
    id: text("id").primaryKey(),
    storeId: text("store_id")
      .notNull()
      .references(() => stores.id, { onDelete: "cascade" }),
    jobType: text("job_type").notNull(),
    dedupeKey: text("dedupe_key"),
    payloadJson: jsonb("payload_json").$type<Record<string, unknown>>().notNull(),
    status: text("status").$type<JobStatus>().notNull(),
    attempts: integer("attempts").default(0).notNull(),
    maxAttempts: integer("max_attempts").default(5).notNull(),
    runAfter: timestamp("run_after", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true, mode: "date" }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
  },
  (table) => [
    index("jobs_claim_idx").on(table.status, table.runAfter),
    index("jobs_store_status_idx").on(table.storeId, table.status),
    uniqueIndex("jobs_store_dedupe_uidx")
      .on(table.storeId, table.dedupeKey)
      .where(sql`${table.dedupeKey} IS NOT NULL`),
    check(
      "jobs_status_chk",
      sql`${table.status} IN ('queued', 'leased', 'done', 'failed', 'dead')`,
    ),
    check("jobs_attempts_chk", sql`${table.attempts} >= 0 AND ${table.maxAttempts} >= 1`),
  ],
);

export const schema = {
  stores,
  changes,
  priceIntervals,
  incidents,
  affectedLines,
  recoveryPlans,
  recoveryActions,
  auditEvents,
  jobs,
};
