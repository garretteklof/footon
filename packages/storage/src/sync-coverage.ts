import { and, asc, eq, gte, lte } from "drizzle-orm";
import type { FootonDb } from "./client";
import { syncAttempts, type SyncOutcome } from "./sync-schema";

type DateRange = { startDate: string; endDate: string };
type SyncWindow = DateRange & { status: SyncOutcome };

export function getSyncWindows(db: FootonDb, userId: string, provider: string, dataset: string, range?: DateRange) {
  return db.select({
    startDate: syncAttempts.startDate, endDate: syncAttempts.endDate, status: syncAttempts.status,
    attemptedAt: syncAttempts.attemptedAt, id: syncAttempts.id,
  }).from(syncAttempts).where(and(
    eq(syncAttempts.userId, userId), eq(syncAttempts.provider, provider), eq(syncAttempts.dataset, dataset),
    range && lte(syncAttempts.startDate, range.endDate), range && gte(syncAttempts.endDate, range.startDate),
  )).orderBy(asc(syncAttempts.startDate)).all();
}

const shiftDay = (date: string, days: number) => Temporal.PlainDate.from(date).add({ days }).toString();

/** Gaps in successfully queried windows, not gaps in device measurements. */
export function getUncoveredSyncRanges(windows: readonly SyncWindow[], range: DateRange): DateRange[] {
  const gaps: DateRange[] = [];
  let next = range.startDate;
  const covered = windows.filter(w => w.status === "complete" || w.status === "empty")
    .sort((a, b) => a.startDate.localeCompare(b.startDate));
  for (const window of covered) {
    if (window.endDate < next) continue;
    if (window.startDate > range.endDate) break;
    if (window.startDate > next) gaps.push({ startDate: next, endDate: shiftDay(window.startDate, -1) });
    if (window.endDate >= range.endDate) return gaps;
    next = shiftDay(window.endDate, 1);
  }
  if (next <= range.endDate) gaps.push({ startDate: next, endDate: range.endDate });
  return gaps;
}

export function getSyncFreshness(db: FootonDb, userId: string, provider: string, dataset: string, range: DateRange) {
  const windows = getSyncWindows(db, userId, provider, dataset, range);
  windows.sort((a, b) => b.attemptedAt.localeCompare(a.attemptedAt) || b.id - a.id);
  const latest = windows[0];
  const uncovered = getUncoveredSyncRanges(windows, range);
  return {
    status: latest?.status ?? "unattempted",
    covered: uncovered.length === 0,
    lastAttemptAt: windows.find(window => window.status !== "unattempted")?.attemptedAt ?? null,
    latestWindow: latest ? { startDate: latest.startDate, endDate: latest.endDate } : null,
    uncovered,
  };
}
