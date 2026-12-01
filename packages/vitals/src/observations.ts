import { and, asc, desc, eq, gte, lte } from "drizzle-orm";
import type { FootonDb } from "@footon/storage";
import { vitalsObservations, type VitalsObservationRow } from "./db/schema";
import {
  observationInputSchema,
  observationUpdateSchema,
  VITALS_METRICS,
  type DateRange,
  type ObservationInput,
  type ObservationUpdate,
  type VitalsMetric,
  type VitalsUnit,
} from "./schema";
import { localDateAt, normalizeTimestamp, validateDateRange } from "./time";

export type Observation = {
  id: string;
  userId: string;
  metric: VitalsMetric;
  value: number;
  unit: VitalsUnit;
  observedAt: string;
  localDate: string;
  timezone: string;
  source: string;
  sourceKey: string | null;
  note: string | null;
};

export type ObservationRange = DateRange & { metric?: VitalsMetric };
export type ImportedObservationResult = {
  status: "imported" | "updated" | "unchanged";
  record: Observation;
};
export type MetricSeries = {
  source: string;
  unit: VitalsUnit;
  sampleCount: number;
  mean: number | null;
  first: number | null;
  latest: number | null;
  change: number | null;
  status: "sufficient_data" | "insufficient_data";
};
export type MetricSummary = MetricSeries & { metric: VitalsMetric; series: MetricSeries[] };
export type VitalsSummary = { startDate: string; endDate: string; metrics: Record<VitalsMetric, MetricSummary> };

function fromRow(row: VitalsObservationRow): Observation {
  const parsed = observationInputSchema.parse({
    metric: row.metric,
    value: row.value,
    unit: row.unit,
    source: row.source,
    ...(row.sourceKey === null ? {} : { sourceKey: row.sourceKey }),
    ...(row.note === null ? {} : { note: row.note }),
    observedAt: row.observedAt,
  });
  return {
    id: row.id,
    userId: row.userId,
    metric: parsed.metric,
    value: parsed.value,
    unit: parsed.unit,
    observedAt: row.observedAt,
    localDate: row.localDate,
    timezone: row.timezone,
    source: row.source,
    sourceKey: row.sourceKey,
    note: row.note,
  };
}

function getById(db: FootonDb, id: string, userId: string) {
  const row = db.select().from(vitalsObservations).where(and(
    eq(vitalsObservations.id, id),
    eq(vitalsObservations.userId, userId),
  )).get();
  return row ? fromRow(row) : undefined;
}

export function recordObservation(
  db: FootonDb,
  userId: string,
  timezone: string,
  rawInput: ObservationInput,
): Observation {
  const input = observationInputSchema.parse(rawInput);
  if (!userId.trim()) throw new Error("userId is required");
  const observedAt = normalizeTimestamp(input.observedAt);
  const localDate = localDateAt(observedAt, timezone);
  const id = crypto.randomUUID();
  const source = input.source ?? "manual";
  const sourceKey = input.sourceKey ?? null;
  const inserted = db.insert(vitalsObservations).values({
    id,
    userId,
    metric: input.metric,
    value: input.value,
    unit: input.unit,
    observedAt,
    localDate,
    timezone,
    source,
    sourceKey,
    note: input.note ?? null,
  }).onConflictDoNothing().returning().get();
  if (inserted) return fromRow(inserted);
  if (sourceKey !== null) {
    const existing = db.select().from(vitalsObservations).where(and(
      eq(vitalsObservations.userId, userId),
      eq(vitalsObservations.source, source),
      eq(vitalsObservations.sourceKey, sourceKey),
    )).get();
    if (existing) return fromRow(existing);
  }
  throw new Error("Observation could not be recorded");
}

export function upsertImportedObservation(
  db: FootonDb,
  userId: string,
  timezone: string,
  rawInput: ObservationInput,
): ImportedObservationResult {
  const input = observationInputSchema.parse(rawInput);
  if (!userId.trim()) throw new Error("userId is required");
  if (!input.source || input.source === "manual" || !input.sourceKey) {
    throw new Error("Imported observations require a non-manual source and sourceKey");
  }
  const observedAt = normalizeTimestamp(input.observedAt);
  const localDate = localDateAt(observedAt, timezone);
  const values = {
    userId,
    metric: input.metric,
    value: input.value,
    unit: input.unit,
    observedAt,
    localDate,
    timezone,
    source: input.source,
    sourceKey: input.sourceKey,
    note: input.note ?? null,
  };
  const outcome = db.transaction(tx => {
    const existing = tx.select().from(vitalsObservations).where(and(
      eq(vitalsObservations.userId, userId),
      eq(vitalsObservations.source, input.source!),
      eq(vitalsObservations.sourceKey, input.sourceKey!),
    )).get();
    if (!existing) {
      const inserted = tx.insert(vitalsObservations).values({ id: crypto.randomUUID(), ...values })
        .onConflictDoNothing().returning({ id: vitalsObservations.id }).get();
      if (inserted) return { status: "imported" as const, id: inserted.id };
      throw new Error("Observation could not be imported");
    }
    const updateValues = {
      ...values,
      timezone: existing.timezone,
      localDate: localDateAt(observedAt, existing.timezone),
      note: input.note === undefined ? existing.note : input.note,
    };
    const unchanged = existing.metric === updateValues.metric
      && existing.value === updateValues.value
      && existing.unit === updateValues.unit
      && existing.observedAt === updateValues.observedAt
      && existing.localDate === updateValues.localDate
      && existing.timezone === updateValues.timezone
      && existing.note === updateValues.note;
    if (unchanged) return { status: "unchanged" as const, id: existing.id };
    tx.update(vitalsObservations).set(updateValues).where(and(
      eq(vitalsObservations.id, existing.id),
      eq(vitalsObservations.userId, userId),
      eq(vitalsObservations.source, input.source!),
      eq(vitalsObservations.sourceKey, input.sourceKey!),
    )).run();
    return { status: "updated" as const, id: existing.id };
  });
  const row = db.select().from(vitalsObservations).where(and(
    eq(vitalsObservations.id, outcome.id),
    eq(vitalsObservations.userId, userId),
  )).get();
  if (!row) throw new Error("Observation could not be read after import");
  return { status: outcome.status, record: fromRow(row) };
}

export function getObservations(db: FootonDb, userId: string, range: ObservationRange): Observation[] {
  const { startDate, endDate } = validateDateRange(range);
  const conditions = [
    eq(vitalsObservations.userId, userId),
    gte(vitalsObservations.localDate, startDate),
    lte(vitalsObservations.localDate, endDate),
  ];
  if (range.metric) conditions.push(eq(vitalsObservations.metric, range.metric));
  return db.select().from(vitalsObservations).where(and(...conditions))
    .orderBy(asc(vitalsObservations.observedAt), asc(vitalsObservations.metric), asc(vitalsObservations.id)).all()
    .map(fromRow);
}

export function getLatestObservation(db: FootonDb, userId: string, metric: VitalsMetric, source?: string): Observation | undefined {
  const conditions = [
    eq(vitalsObservations.userId, userId),
    eq(vitalsObservations.metric, metric),
  ];
  if (source) conditions.push(eq(vitalsObservations.source, source));
  const row = db.select().from(vitalsObservations).where(and(...conditions))
    .orderBy(desc(vitalsObservations.observedAt), desc(vitalsObservations.id)).limit(1).get();
  return row ? fromRow(row) : undefined;
}

export function updateManualObservation(
  db: FootonDb,
  userId: string,
  id: string,
  rawChanges: ObservationUpdate,
): Observation {
  const changes = observationUpdateSchema.parse(rawChanges);
  const row = db.select().from(vitalsObservations).where(and(
    eq(vitalsObservations.id, id),
    eq(vitalsObservations.userId, userId),
  )).get();
  if (!row || row.source !== "manual") throw new Error("Only the owner can change a manual observation");
  const candidate = observationInputSchema.parse({
    metric: row.metric,
    value: changes.value ?? row.value,
    unit: row.unit,
    source: row.source,
    ...(row.note === null ? {} : { note: row.note }),
    ...(row.sourceKey === null ? {} : { sourceKey: row.sourceKey }),
    observedAt: changes.observedAt ?? row.observedAt,
  });
  const observedAt = normalizeTimestamp(candidate.observedAt);
  const note = changes.note === undefined ? row.note : changes.note;
  db.update(vitalsObservations).set({
    value: candidate.value,
    observedAt,
    localDate: localDateAt(observedAt, row.timezone),
    note,
  }).where(and(
    eq(vitalsObservations.id, id),
    eq(vitalsObservations.userId, userId),
    eq(vitalsObservations.source, "manual"),
  )).run();
  const updated = getById(db, id, userId);
  if (!updated) throw new Error("Observation could not be updated");
  return updated;
}

export function deleteManualObservation(db: FootonDb, userId: string, id: string): boolean {
  const deleted = db.delete(vitalsObservations).where(and(
    eq(vitalsObservations.id, id),
    eq(vitalsObservations.userId, userId),
    eq(vitalsObservations.source, "manual"),
  )).returning({ id: vitalsObservations.id }).get();
  return deleted !== undefined;
}

export function summarizeVitals(db: FootonDb, userId: string, range: DateRange): VitalsSummary {
  const normalizedRange = validateDateRange(range);
  const rows = getObservations(db, userId, normalizedRange);
  const metrics = {} as Record<VitalsMetric, MetricSummary>;
  for (const metric of VITALS_METRICS) {
    const groups = new Map<string, Observation[]>();
    for (const row of rows) {
      if (row.metric !== metric) continue;
      const key = JSON.stringify([row.source, row.unit]);
      const list = groups.get(key);
      if (list) list.push(row); else groups.set(key, [row]);
    }
    const series = [...groups.values()].map(group => {
      const daily = new Map<string, Observation>();
      for (const row of group) {
        const existing = daily.get(row.localDate);
        if (!existing || row.observedAt > existing.observedAt || (row.observedAt === existing.observedAt && row.id.localeCompare(existing.id) < 0)) {
          daily.set(row.localDate, row);
        }
      }
      const selected = [...daily.values()].sort((a, b) => a.observedAt.localeCompare(b.observedAt) || a.id.localeCompare(b.id));
      const values = selected.map(row => row.value);
      const sampleCount = values.length;
      const first = values.at(0) ?? null;
      const latest = values.at(-1) ?? null;
      return {
        source: group[0].source,
        unit: group[0].unit,
        sampleCount,
        mean: sampleCount === 0 ? null : values.reduce((sum, value) => sum + value, 0) / sampleCount,
        first,
        latest,
        change: sampleCount < 2 ? null : (latest ?? 0) - (first ?? 0),
        status: sampleCount < 2 ? "insufficient_data" : "sufficient_data",
      } satisfies MetricSeries;
    }).sort((a, b) => b.sampleCount - a.sampleCount || a.source.localeCompare(b.source) || a.unit.localeCompare(b.unit));
    const primary = series[0] ?? {
      source: "manual", unit: unitFor(metric), sampleCount: 0, mean: null, first: null, latest: null, change: null, status: "insufficient_data" as const,
    };
    metrics[metric] = { metric, ...primary, series };
  }
  return { ...normalizedRange, metrics };
}

function unitFor(metric: VitalsMetric): VitalsUnit {
  switch (metric) {
    case "body_weight": return "kg";
    case "resting_heart_rate": return "bpm";
    case "hrv_rmssd": return "ms";
    case "sleep_duration": return "minutes";
    case "vo2max": return "ml/kg/min";
    case "training_readiness": return "score_0_100";
    case "fatigue":
    case "soreness":
    case "recovery": return "score_0_10";
  }
}
