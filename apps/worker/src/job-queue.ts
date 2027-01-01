import { jobs, type MakegoodDb } from "@makegood/db";
import { and, asc, eq, inArray, lt, lte, or, sql } from "drizzle-orm";

export type JobRow = typeof jobs.$inferSelect;

export const DEFAULT_JOB_MAX_ATTEMPTS = 5;
export const DEFAULT_LEASE_DURATION_MS = 30_000;
export const DEFAULT_RETRY_BASE_DELAY_MS = 1_000;
export const DEFAULT_RETRY_MAX_DELAY_MS = 5 * 60 * 1_000;

export class PermanentJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentJobError";
  }
}

export interface EnqueueJobInput {
  readonly id: string;
  readonly jobType: string;
  readonly payload: Record<string, unknown>;
  /** Optional per-store deduplication key. Duplicate enqueues return `inserted: false`. */
  readonly dedupeKey?: string | null;
  readonly maxAttempts?: number;
  /** UTC epoch ms when the job becomes eligible to run (defaults to nowMs). */
  readonly runAfterMs?: number;
  readonly nowMs: number;
}

export interface EnqueueJobResult {
  readonly inserted: boolean;
  readonly jobId: string;
}

export interface ClaimJobOptions {
  readonly workerId: string;
  readonly nowMs: number;
  readonly leaseDurationMs?: number;
  readonly storeId?: string;
  readonly jobTypes?: readonly string[];
}

export interface RetryPolicy {
  readonly baseDelayMs?: number;
  readonly maxDelayMs?: number;
  /** When true, marks the job dead immediately without retrying. */
  readonly permanent?: boolean;
}

export interface FailJobResult {
  readonly updated: boolean;
  readonly status: "failed" | "dead" | null;
  readonly nextRunAfterMs: number | null;
}

export interface RunNextJobResult {
  readonly claimed: boolean;
  readonly jobId: string | null;
  readonly outcome: "idle" | "done" | "failed" | "dead" | "lease_lost";
  readonly errorMessage: string | null;
}

function assertNonEmpty(value: string, label: string): void {
  if (value.trim().length === 0) {
    throw new RangeError(`${label} must be a non-empty string`);
  }
}

function assertValidTimestamp(ms: number, label: string): void {
  if (!Number.isSafeInteger(ms)) {
    throw new RangeError(`${label} (${String(ms)}) must be a safe integer UTC timestamp`);
  }
}

function assertPositiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${label} (${String(value)}) must be a positive safe integer`);
  }
  return value;
}

/**
 * Deterministic exponential backoff delay: baseDelayMs * 2^(attempts - 1), capped at maxDelayMs.
 */
export function calculateRetryDelayMs(
  attempts: number,
  baseDelayMs: number = DEFAULT_RETRY_BASE_DELAY_MS,
  maxDelayMs: number = DEFAULT_RETRY_MAX_DELAY_MS,
): number {
  const validAttempts = assertPositiveInteger(attempts, "attempts");
  const validBase = assertPositiveInteger(baseDelayMs, "baseDelayMs");
  const validMax = assertPositiveInteger(maxDelayMs, "maxDelayMs");

  const exponent = Math.min(30, validAttempts - 1);
  const raw = validBase * 2 ** exponent;
  return Math.min(validMax, raw);
}

/**
 * Enqueues a background job strictly scoped to `storeId`.
 * Duplicate `(storeId, dedupeKey)` enqueues are ignored idempotently; cross-store ID collisions throw.
 */
export async function enqueueJob(
  db: MakegoodDb,
  storeId: string,
  input: EnqueueJobInput,
): Promise<EnqueueJobResult> {
  assertNonEmpty(storeId, "storeId");
  assertNonEmpty(input.id, "input.id");
  assertNonEmpty(input.jobType, "input.jobType");
  assertValidTimestamp(input.nowMs, "input.nowMs");

  const runAfterMs = input.runAfterMs ?? input.nowMs;
  assertValidTimestamp(runAfterMs, "input.runAfterMs");
  const maxAttempts = assertPositiveInteger(
    input.maxAttempts ?? DEFAULT_JOB_MAX_ATTEMPTS,
    "input.maxAttempts",
  );

  const inserted = await db
    .insert(jobs)
    .values({
      id: input.id,
      storeId,
      jobType: input.jobType,
      dedupeKey: input.dedupeKey ?? null,
      payloadJson: input.payload,
      status: "queued",
      attempts: 0,
      maxAttempts,
      runAfter: new Date(runAfterMs),
      createdAt: new Date(input.nowMs),
      updatedAt: new Date(input.nowMs),
    })
    .onConflictDoNothing()
    .returning({ id: jobs.id });

  if (inserted[0] !== undefined) {
    return { inserted: true, jobId: inserted[0].id };
  }

  // Distinguish same-store dedupe from a cross-store primary key collision.
  const existingById = await db
    .select({ id: jobs.id, storeId: jobs.storeId })
    .from(jobs)
    .where(eq(jobs.id, input.id))
    .limit(1);

  if (existingById[0] !== undefined) {
    if (existingById[0].storeId !== storeId) {
      throw new RangeError(`Job id "${input.id}" conflicts with an existing job in another store`);
    }
    return { inserted: false, jobId: existingById[0].id };
  }

  if (input.dedupeKey !== undefined && input.dedupeKey !== null) {
    const existingByDedupe = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.storeId, storeId), eq(jobs.dedupeKey, input.dedupeKey)))
      .limit(1);
    if (existingByDedupe[0] !== undefined) {
      return { inserted: false, jobId: existingByDedupe[0].id };
    }
  }

  return { inserted: false, jobId: input.id };
}

/**
 * Atomically claims the next eligible job using PostgreSQL `FOR UPDATE SKIP LOCKED`,
 * reclaiming expired leases from crashed workers automatically.
 */
export async function claimNextJob(
  db: MakegoodDb,
  options: ClaimJobOptions,
): Promise<JobRow | undefined> {
  assertNonEmpty(options.workerId, "options.workerId");
  assertValidTimestamp(options.nowMs, "options.nowMs");

  const leaseDurationMs = assertPositiveInteger(
    options.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS,
    "options.leaseDurationMs",
  );
  if (options.jobTypes !== undefined && options.jobTypes.length === 0) {
    return undefined;
  }

  const nowDate = new Date(options.nowMs);
  const leaseExpiresAt = new Date(options.nowMs + leaseDurationMs);

  return db.transaction(async (tx) => {
    const conditions = [
      or(
        and(inArray(jobs.status, ["queued", "failed"]), lte(jobs.runAfter, nowDate)),
        and(eq(jobs.status, "leased"), lte(jobs.leaseExpiresAt, nowDate)),
      ),
      lt(jobs.attempts, jobs.maxAttempts),
    ];

    if (options.storeId !== undefined) {
      assertNonEmpty(options.storeId, "options.storeId");
      conditions.push(eq(jobs.storeId, options.storeId));
    }

    if (options.jobTypes !== undefined) {
      conditions.push(inArray(jobs.jobType, [...options.jobTypes]));
    }

    // Use FOR UPDATE SKIP LOCKED so concurrent workers never block on or double-claim a job.
    const candidates = await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(...conditions))
      .orderBy(asc(jobs.runAfter), asc(jobs.createdAt), asc(jobs.id))
      .limit(1)
      .for("update", { skipLocked: true });

    const candidate = candidates[0];
    if (candidate === undefined) {
      return undefined;
    }

    const updatedRows = await tx
      .update(jobs)
      .set({
        status: "leased",
        attempts: sql`${jobs.attempts} + 1`,
        leaseOwner: options.workerId,
        leaseExpiresAt,
        updatedAt: nowDate,
      })
      .where(eq(jobs.id, candidate.id))
      .returning();

    return updatedRows[0];
  });
}

/**
 * Extends an active job lease only if `workerId` still owns it (fencing check).
 */
export async function heartbeatJobLease(
  db: MakegoodDb,
  jobId: string,
  workerId: string,
  nowMs: number,
  leaseDurationMs: number = DEFAULT_LEASE_DURATION_MS,
): Promise<boolean> {
  assertNonEmpty(jobId, "jobId");
  assertNonEmpty(workerId, "workerId");
  assertValidTimestamp(nowMs, "nowMs");
  const validLeaseMs = assertPositiveInteger(leaseDurationMs, "leaseDurationMs");

  const updated = await db
    .update(jobs)
    .set({
      leaseExpiresAt: new Date(nowMs + validLeaseMs),
      updatedAt: new Date(nowMs),
    })
    .where(and(eq(jobs.id, jobId), eq(jobs.status, "leased"), eq(jobs.leaseOwner, workerId)))
    .returning({ id: jobs.id });

  return updated.length > 0;
}

/**
 * Marks a leased job as completed only if `workerId` still holds the active lease.
 */
export async function completeJob(
  db: MakegoodDb,
  jobId: string,
  workerId: string,
  nowMs: number,
): Promise<boolean> {
  assertNonEmpty(jobId, "jobId");
  assertNonEmpty(workerId, "workerId");
  assertValidTimestamp(nowMs, "nowMs");

  const updated = await db
    .update(jobs)
    .set({
      status: "done",
      leaseOwner: null,
      leaseExpiresAt: null,
      lastError: null,
      updatedAt: new Date(nowMs),
    })
    .where(and(eq(jobs.id, jobId), eq(jobs.status, "leased"), eq(jobs.leaseOwner, workerId)))
    .returning({ id: jobs.id });

  return updated.length > 0;
}

/**
 * Records a job failure. Reschedules with exponential backoff while attempts remain,
 * or transitions to `"dead"` when attempts are exhausted or `permanent` is true.
 */
export async function failJob(
  db: MakegoodDb,
  jobId: string,
  workerId: string,
  errorMessage: string,
  nowMs: number,
  policy: RetryPolicy = {},
): Promise<FailJobResult> {
  assertNonEmpty(jobId, "jobId");
  assertNonEmpty(workerId, "workerId");
  assertValidTimestamp(nowMs, "nowMs");

  return db.transaction(async (tx) => {
    const currentRows = await tx
      .select()
      .from(jobs)
      .where(and(eq(jobs.id, jobId), eq(jobs.status, "leased"), eq(jobs.leaseOwner, workerId)))
      .limit(1);

    const current = currentRows[0];
    if (current === undefined) {
      return { updated: false, status: null, nextRunAfterMs: null };
    }

    const isDead = policy.permanent === true || current.attempts >= current.maxAttempts;
    const nextRunAfterMs = isDead
      ? null
      : nowMs +
        calculateRetryDelayMs(
          Math.max(1, current.attempts),
          policy.baseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
          policy.maxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS,
        );

    const nextStatus = isDead ? "dead" : "failed";

    await tx
      .update(jobs)
      .set({
        status: nextStatus,
        leaseOwner: null,
        leaseExpiresAt: null,
        lastError: errorMessage,
        ...(nextRunAfterMs !== null ? { runAfter: new Date(nextRunAfterMs) } : {}),
        updatedAt: new Date(nowMs),
      })
      .where(and(eq(jobs.id, jobId), eq(jobs.status, "leased"), eq(jobs.leaseOwner, workerId)));

    return {
      updated: true,
      status: nextStatus,
      nextRunAfterMs,
    };
  });
}

export async function getJobById(
  db: MakegoodDb,
  storeId: string,
  jobId: string,
): Promise<JobRow | undefined> {
  const rows = await db
    .select()
    .from(jobs)
    .where(and(eq(jobs.storeId, storeId), eq(jobs.id, jobId)))
    .limit(1);
  return rows[0];
}

/**
 * Claims and executes a single ready job with the provided handler, updating its status
 * based on whether the handler succeeds or throws.
 */
export async function runNextJob(
  db: MakegoodDb,
  options: ClaimJobOptions,
  handler: (job: JobRow) => Promise<void>,
  retryPolicy: RetryPolicy = {},
): Promise<RunNextJobResult> {
  const claimed = await claimNextJob(db, options);
  if (claimed === undefined) {
    return { claimed: false, jobId: null, outcome: "idle", errorMessage: null };
  }

  try {
    await handler(claimed);
    const completed = await completeJob(db, claimed.id, options.workerId, options.nowMs);
    return {
      claimed: true,
      jobId: claimed.id,
      outcome: completed ? "done" : "lease_lost",
      errorMessage: null,
    };
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const isPermanent = error instanceof PermanentJobError || retryPolicy.permanent === true;
    const failed = await failJob(db, claimed.id, options.workerId, errorMessage, options.nowMs, {
      ...retryPolicy,
      permanent: isPermanent,
    });
    return {
      claimed: true,
      jobId: claimed.id,
      outcome: failed.updated && failed.status !== null ? failed.status : "lease_lost",
      errorMessage,
    };
  }
}
