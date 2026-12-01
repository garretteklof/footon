import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { users } from "./schema";

export const jobKinds = ["history", "incremental", "enrichment", "metrics"] as const;
export type JobKind = (typeof jobKinds)[number];

export const syncJobs = sqliteTable("sync_jobs", {
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(),
  method: text("method").notNull(),
  kind: text("kind").$type<JobKind>().notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  /** Null for finite on-demand jobs such as history. */
  cadenceSeconds: integer("cadence_seconds"),
  nextDueAt: text("next_due_at").notNull(),
  lastAttemptAt: text("last_attempt_at"),
  lastSuccessAt: text("last_success_at"),
  lastOutcome: text("last_outcome"),
  /** Caller-sanitized; never raw provider payloads or secrets. */
  lastError: text("last_error"),
  /** Pinned finite history range; progress remains in sync_attempts coverage. */
  historyStart: text("history_start"),
  historyEnd: text("history_end"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
}, table => [
  primaryKey({ columns: [table.userId, table.provider, table.method, table.kind] }),
  index("sync_jobs_due").on(table.enabled, table.nextDueAt),
  index("sync_jobs_user_provider").on(table.userId, table.provider),
]);

export const syncClaims = sqliteTable("sync_claims", {
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(),
  owner: text("owner").notNull(),
  pid: integer("pid").notNull(),
  acquiredAt: text("acquired_at").notNull(),
}, table => [
  primaryKey({ columns: [table.userId, table.provider] }),
]);

/** Kept for migration 0010 compatibility; settings now use SQLite BEGIN IMMEDIATE. */
export const settingsMutations = sqliteTable("settings_mutations", {
  id: integer("id").primaryKey().notNull(),
  revision: integer("revision").notNull().default(0),
});

export type SyncJob = typeof syncJobs.$inferSelect;
export type SyncClaim = typeof syncClaims.$inferSelect;
