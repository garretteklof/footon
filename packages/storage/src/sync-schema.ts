import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { users } from "./schema";

export const syncState = sqliteTable("sync_state", {
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(),
  dataset: text("dataset").notNull(),
  lastSuccessfulEnd: text("last_successful_end"),
  lastAttemptAt: text("last_attempt_at").notNull(),
  status: text("status").notNull(),
  lastError: text("last_error"),
  /** Set when a run stopped on provider throttling; later runs skip until then. */
  deferredUntil: text("deferred_until"),
}, table => [
  primaryKey({ columns: [table.userId, table.provider, table.dataset] }),
  index("sync_state_user_provider").on(table.userId, table.provider),
]);

export type SyncOutcome = "complete" | "partial" | "failed" | "empty" | "unattempted";

export const syncAttempts = sqliteTable("sync_attempts", {
  id: integer("id").primaryKey(),
  userId: text("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(),
  dataset: text("dataset").notNull(),
  startDate: text("start_date").notNull(),
  endDate: text("end_date").notNull(),
  attemptedAt: text("attempted_at").notNull(),
  status: text("status").$type<SyncOutcome>().notNull(),
}, table => [
  index("sync_attempts_user_dataset_range").on(table.userId, table.provider, table.dataset, table.startDate, table.endDate),
]);
