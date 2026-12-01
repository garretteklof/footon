import { stripVTControlCharacters } from "node:util";
import type { Athlete } from "@footon/storage";
import type { ActivityDetail, CompletedActivity } from "@footon/blocks";
import { usableMovingSeconds } from "@footon/blocks";
import type { GarminCapability, SimilarWorkoutsResult, SyncStatus, TrainingTrends, WorkoutAnalysisResult, WorkoutComparisonResult } from "@footon/app";
import type { SyncReport } from "@footon/sync";
import type { AthleteContext } from "./athlete-context";
import { commands, type Command } from "./commands";

const topics: Record<string, string> = {
  athlete: "Profiles, selection, goals, records, races, and trusted identities",
  training: "Completed activities, analysis, and planned workouts",
  food: "Food search, logging, and nutrition totals",
  vitals: "Physiological observations and trends",
  integrations: "Connect and check external accounts",
  sync: "Import data, schedule work, and inspect coverage",
  system: "Local storage, migrations, and diagnostics",
  "athlete identity": "Trusted Hermes sender mappings",
  "athlete goal": "Training goals",
  "athlete record": "Personal records",
  "athlete race": "Target races",
  "integrations fdc": "USDA FoodData Central",
  "integrations final-surge": "Final Surge training plans",
  "integrations garmin": "Garmin sign-in, account binding, and capabilities",
};

export function children(prefix = "") {
  const start = prefix ? `${prefix} ` : "";
  const names = [...new Set(commands.filter(c => c.name.startsWith(start)).map(c => c.name.slice(start.length).split(" ")[0]))];
  return names
    .map(label => {
      const name = `${start}${label}`;
      const command = commands.find(c => c.name === name);
      return { name, label, description: topics[name] ?? command?.description ?? name, command };
    });
}

export function terminalWidth() {
  const requested = process.stdout.columns || Number(process.env.COLUMNS);
  return Number.isFinite(requested) && requested > 0 ? Math.max(12, Math.min(120, Math.floor(requested))) : 80;
}

const color = () => !!process.stdout.isTTY && process.env.NO_COLOR === undefined && process.env.TERM !== "dumb";
const bold = (text: string) => color() ? `\x1b[1m${text}\x1b[0m` : text;
const accent = (text: string) => color() ? `\x1b[36m${text}\x1b[0m` : text;
export const plainText = (text: string) => stripVTControlCharacters(text).replace(/\p{Cc}/gu, " ");
const width = Bun.stringWidth;

function wrap(text: string, columns: number): string[] {
  const lines: string[] = [];
  let line = "";
  const space = Math.max(2, columns);
  for (const word of text.trim().split(/\s+/u)) {
    if (line && width(line) + 1 + width(word) > space) { lines.push(line); line = ""; }
    if (width(word) <= space) { line += (line ? " " : "") + word; continue; }
    for (const char of word) {
      if (line && width(line + char) > space) { lines.push(line); line = ""; }
      line += char;
    }
  }
  if (line || !lines.length) lines.push(line);
  return lines;
}

function block(text: string, columns: number, indent = "") {
  return wrap(plainText(text), columns - indent.length).map(line => indent + line).join("\n");
}

type Row = [label: string, description: string];
function rows(items: Row[], columns: number) {
  const longest = Math.max(...items.map(([key]) => width(key)));
  const aligned = columns - longest >= 28;
  return items.map(([key, info]) => {
    if (!aligned) return `${wrap(key, columns - 2).map(line => "  " + accent(line)).join("\n")}\n${block(info, columns, "    ")}`;
    const indent = " ".repeat(longest + 4);
    const lines = wrap(info, columns - indent.length);
    return [`  ${accent(key)}${" ".repeat(longest - width(key) + 2)}${lines[0]}`, ...lines.slice(1).map(line => indent + line)].join("\n");
  }).join("\n");
}

const sample: Record<string, string> = {
  id: "alex", name: "'Alex Runner'", timezone: "America/Chicago", metric: "fatigue", value: "3", unit: "score_0_10", type: "run",
  at: "2026-01-05T07:30:00-06:00", duration: "1800", from: "2026-01-05", to: "2026-01-11", event: "10K", seconds: "3000",
  date: "2026-05-10", description: "'Finish a 10K'", index: "1", sender: "+15551230000", query: "oats", "fdc-id": "123", grams: "40",
  entry: "RECORD_ID",
};
const ACTIVITY_ID = "00000000-0000-4000-8000-000000000000";
const additions: Record<string, string> = { "athlete edit": "--name 'Alex Runner'", "food edit": "--grams 40", "vitals edit": "--value 3", "sync backfill": "--from 2026-01-05 --to 2026-01-11", "sync schedule": "--incremental-minutes 60" };
function leafExample(command: Command) {
  const args = command.fields.flatMap(f => f.name === "yes" ? ["--yes"] : f.required
    ? [`--${f.name} ${(f.name === "id" || f.name === "against") && command.name.startsWith("training ") ? ACTIVITY_ID : sample[f.name] ?? f.choices?.[0] ?? "VALUE"}`]
    : []);
  if (command.argument) args.unshift(sample[command.argument.name] ?? "VALUE");
  if (additions[command.name]) args.push(additions[command.name]);
  return [`footon ${command.name}`, ...args].join(" ");
}

export function help(name: string, command?: Command) {
  const columns = terminalWidth();
  const invocation = "footon" + (name ? ` ${name}` : "");
  const entries = children(name);
  const options: Row[] = [["-h, --help", "Show this help"]];
  if (command) {
    if (command.argument) options.unshift(["[ID]", command.argument.description]);
    for (const f of command.fields) options.push([`--${f.name}${f.boolean ? "" : ` ${f.name === "athlete" ? "ID" : f.choices ? "CHOICE" : "VALUE"}`}`, `${f.description}${f.required ? " (required)" : ""}${f.choices ? `. Choose: ${f.choices.join(", ")}` : ""}`]);
    if (command.athlete) options.push(["--athlete ID", "Override the active athlete for this command only"]);
    options.push(["--json", "Write machine-readable results"]);
  }
  const example = command ? leafExample(command) : entries.length ? `${invocation} ${entries.find(e => !e.command)?.label ?? entries[0].label} --help` : `${invocation} --help`;
  const usage = command ? `${invocation}${command.argument ? " [ID]" : ""} [options]` : `${invocation} <command> [options]`;
  const sections = [wrap(name ? `Footon · ${name}` : "Footon", columns).map(bold).join("\n"), block(command?.description ?? (name ? topics[name] ?? name : "Local training, nutrition, and athlete tools"), columns)];
  if (command) sections.push(block(command.athlete === "required" ? "Scope: athlete" : command.fields.some(field => field.name === "athlete") ? "Scope: application, with an optional athlete filter" : "Scope: application", columns));
  if (!name) sections.push(block("Run footon without arguments to open the guided menu.", columns));
  sections.push("", bold("Usage"), block(usage, columns, "  "));
  if (!command && entries.length) sections.push("", bold("Commands"), rows(entries.map(e => [e.label, e.description]), columns));
  sections.push("", bold("Options"), rows(options, columns), "", bold("Examples"), block(example, columns, "  "));
  if (command?.athlete === "required") sections.push("", block("Selection: --athlete, then the saved active athlete, then the only athlete.", columns));
  return sections.join("\n");
}

export function athleteLabel(athlete: Athlete) { return `${plainText(athlete.name)} (${plainText(athlete.id)})`; }
export function athleteLine(context: AthleteContext) {
  const label = context.source === "active" ? "Active athlete" : context.source === "override" ? "Athlete override" : "Athlete (only athlete)";
  return `${label}: ${athleteLabel(context.athlete)}`;
}

function scalar(value: unknown) {
  return typeof value === "string" ? value : JSON.stringify(value) ?? "Not recorded";
}

function dataLines(result: unknown, columns: number, depth = 0): string[] {
  const indent = "  ".repeat(Math.min(depth, Math.floor((columns - 4) / 2)));
  if (result == null) return [block("Not recorded", columns, indent)];
  if (Array.isArray(result)) {
    if (!result.length) return [block("No records", columns, indent)];
    if (result.every(item => item != null && typeof item !== "object")) return result.map(item => block(`- ${scalar(item)}`, columns, indent));
    return result.flatMap((item, i) => [...(i ? [""] : []), `${indent}${i + 1}.`, ...dataLines(item, columns, depth + 1)]);
  }
  if (typeof result !== "object") return [block(scalar(result), columns, indent)];
  return Object.entries(result).flatMap(([key, item]: [string, unknown]) => {
    const label = key.replaceAll("_", " ").replace(/([a-z])([A-Z])/g, "$1 $2").toLowerCase();
    const title = label.charAt(0).toUpperCase() + label.slice(1);
    if (item != null && typeof item === "object") return [block(title, columns, indent), ...dataLines(item, columns, depth + 1)];
    return [block(`${title}: ${item == null ? "Not recorded" : scalar(item)}`, columns, indent)];
  });
}

export type ViewOptions = { units?: "metric" | "imperial"; details?: boolean; limit?: number };

const METERS_PER_MILE = 1609.344;
const count = (value: number) => new Intl.NumberFormat("en-US").format(value);
const titleCase = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
function distance(meters: number | null, units: "metric" | "imperial") {
  if (meters === null) return "–";
  return units === "imperial" ? `${(meters / METERS_PER_MILE).toFixed(2)} mi` : `${(meters / 1000).toFixed(2)} km`;
}
function duration(seconds: number) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const remainder = Math.round(seconds % 60);
  return hours ? `${hours}:${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}` : `${minutes}:${String(remainder).padStart(2, "0")}`;
}
function pace(secondsPerKm: number, units: "metric" | "imperial") {
  const perUnit = units === "imperial" ? secondsPerKm * METERS_PER_MILE / 1000 : secondsPerKm;
  const rounded = Math.round(perUnit);
  return `${Math.floor(rounded / 60)}:${String(rounded % 60).padStart(2, "0")} /${units === "imperial" ? "mi" : "km"}`;
}
function truncate(text: string, limit: number) {
  if (width(text) <= limit) return text;
  let clipped = "";
  for (const char of text) {
    if (width(clipped + char) > limit - 1) break;
    clipped += char;
  }
  return `${clipped}…`;
}

type ActivityRow = {
  localDate: string; name: string | null; activityType: string;
  distanceMeters: number | null; movingDurationSeconds: number | null;
  durationSeconds: number; averageHeartRateBpm: number | null;
};

function activityTable(rows: ActivityRow[], columns: number, units: "metric" | "imperial") {
  const header = ["Date", "Activity", "Distance", "Moving", "Pace", "HR"];
  if (!rows.length) return block("No activities", columns);
  const cells = rows.map(row => {
    const moving = usableMovingSeconds(row) ?? row.durationSeconds;
    const rowPace = row.distanceMeters && row.distanceMeters > 0 && moving > 0 ? moving / (row.distanceMeters / 1000) : null;
    return [
      row.localDate,
      plainText(row.name ?? titleCase(row.activityType)),
      distance(row.distanceMeters, units),
      duration(moving),
      rowPace === null ? "–" : pace(rowPace, units),
      row.averageHeartRateBpm === null ? "–" : String(row.averageHeartRateBpm),
    ];
  });
  const right = new Set([2, 3, 4, 5]);
  const widths = header.map((cell, index) => Math.max(width(cell), ...cells.map(row => width(row[index]))));
  // The name column absorbs the remaining width; numeric columns keep their natural size.
  const fixed = widths.reduce((sum, cell, index) => sum + (index === 1 ? 0 : cell), 0) + 2 * (header.length - 1);
  widths[1] = Math.max(8, Math.min(widths[1], columns - fixed));
  const line = (values: string[]) => values.map((cell, index) =>
    right.has(index) ? cell.padStart(widths[index]) : truncate(cell, widths[index]).padEnd(widths[index])).join("  ");
  return [line(header), widths.map(cell => "─".repeat(cell)).join("  "), ...cells.map(line)].join("\n");
}

function trainingBody(result: unknown, columns: number, options: ViewOptions) {
  const rows = result as ActivityRow[];
  const lines = [activityTable(rows, columns, options.units ?? "metric")];
  if (rows.length) {
    const limit = options.limit === undefined ? "" : ` (showing up to ${count(options.limit)}; use --limit or --all for more)`;
    lines.push("", `${count(rows.length)} ${rows.length === 1 ? "activity" : "activities"}${limit}`);
  }
  if (options.details) {
    lines.push("", "Details:", ...rows.flatMap((row, index) =>
      ["", `${index + 1}. ${row.localDate} ${row.name ?? titleCase(row.activityType)}`, dataLines(row, columns, 1).join("\n")]));
  }
  return lines.join("\n");
}

type RangeSummary = {
  startDate: string; endDate: string; activityType: string | null;
  activities: number; activeDays: number; byType: Record<string, number>;
  elapsedSeconds: number; movingSeconds: number; distanceMeters: number; elevationGainMeters: number;
  activitiesWithDistance: number; activitiesWithMovingTime: number;
  averagePaceSecondsPerKm: number | null; averageHeartRateBpm: number | null; maxHeartRateBpm: number | null;
};

function trendsBody(result: TrainingTrends, columns: number, units: "metric" | "imperial") {
  const lines = [`${result.range.startDate} to ${result.range.endDate} · ${result.range.bucket} buckets · ${result.range.dateBasis} · ${result.range.timezone}${result.range.incomplete ? " · incomplete" : ""}`];
  for (const bucket of result.buckets) lines.push(
    `${bucket.startDate}–${bucket.endDate}${bucket.partialPeriod ? " · partial period" : ""}: Runs ${count(bucket.runs)} on ${count(bucket.loggedDates)} logged days · ${distance(bucket.distanceMeters, units)} · moving ${bucket.movingSeconds === null ? "–" : duration(bucket.movingSeconds)} · pace ${bucket.movingPaceSecondsPerKm === null ? "–" : pace(bucket.movingPaceSecondsPerKm, units)} · known distance ${bucket.runsWithDistance}/${bucket.runs}, moving ${bucket.runsWithMovingTime}/${bucket.runs}, pace pairs ${bucket.runsWithMovingPace}/${bucket.runs} · query ${bucket.coverage.queriedDays}/${bucket.coverage.calendarDays} days`,
  );
  const last = result.rolling.at(-1);
  if (last) {
    const windows: { days: number; volume: typeof last.days7 }[] = [
      { days: 7, volume: last.days7 }, { days: 28, volume: last.days28 }, { days: 84, volume: last.days84 },
    ];
    lines.push(`Latest rolling totals: ${windows.map(({ days, volume }) => `${days}d ${volume.runs} runs · ${distance(volume.distanceMeters, units)}`).join(" · ")}`);
  }
  for (const [label, axis] of [["HR", result.intensity.heartRate], ["Power", result.intensity.power]] as const) {
    lines.push(`${label} intensity: ${count(axis.runsWithUsableZones)}/${count(result.intensity.eligibleRuns)} runs with usable zones · ${count(axis.schemes.length)} distinct schemes`);
    for (const scheme of axis.schemes) lines.push(`  ${label} ${scheme.signature.map(zone => `Z${zone.zone} ≥${zone.lowBoundary}`).join(" / ")}: ${scheme.zones.map(zone => `Z${zone.zone} ${Math.round(zone.share * 100)}%`).join(" · ")}`);
  }
  lines.push(`Query coverage: ${result.quality.activityQueryCoverage.queriedDays}/${result.quality.activityQueryCoverage.calendarDays} days · rolling warm-up ${result.quality.warmupDays} days`);
  for (const vital of result.vitals) lines.push(`Physiology ${vital.metric}: ${vital.status}${vital.delta === null ? " · no delta" : ` · recent minus baseline ${vital.delta} ${vital.unit}`}`);
  return renderLines(lines, columns);
}

function analyzeBody(result: WorkoutAnalysisResult, columns: number, units: "metric" | "imperial") {
  if (result === null) return block("Not recorded for this athlete.", columns);
  if (result.status === "unsupported") return block("Unsupported activity type; v1 analysis is for runs.", columns);
  const activity = result.activity;
  const lines = [
    `${activity.localDate} · ${activity.id} · ${distance(activity.distanceMeters, units)} · moving ${activity.movingDurationSeconds === null ? "Not recorded" : duration(activity.movingDurationSeconds)}`,
    `Elevation gain: ${elevation(activity.elevationGainMeters ?? undefined, units)} · average HR: ${activity.averageHeartRateBpm ?? "Not recorded"}`,
    `Structure: ${result.structure.label}${result.structure.reason ? ` · ${result.structure.reason}` : ""} · ${result.structure.lapPattern} · ${result.structure.lapCount} laps (${result.structure.evidence.provenance})`,
    `Pattern evidence: ${result.structure.evidence.rule ?? "no rule matched"} · distance coverage ${result.structure.evidence.lapCoverageDistance === null ? "not available" : `${Math.round(result.structure.evidence.lapCoverageDistance * 100)}%`} · moving coverage ${result.structure.evidence.lapCoverageMovingTime === null ? "not available" : `${Math.round(result.structure.evidence.lapCoverageMovingTime * 100)}%`}`,
    ...result.structure.segments.map(segment => `  Laps ${segment.startLap}–${segment.endLap}: ${segment.role} · ${distance(segment.distanceMeters, units)} · ${duration(segment.movingSeconds)}`),
    `Intensity context: HR ${result.intensity.heartRate.runsWithUsableZones} usable / ${result.intensity.eligibleRuns} eligible · power ${result.intensity.power.runsWithUsableZones} usable / ${result.intensity.eligibleRuns} eligible`,
    `Detail quality: laps ${result.detailQuality.laps} · HR zones ${result.detailQuality.heartRateZones} · power zones ${result.detailQuality.powerZones} · weather ${result.detailQuality.weather}`,
    `Weather: ${result.weather.status}${result.weather.temperatureC === null ? "" : ` · ${temperature(result.weather.temperatureC, units)}`}${result.weather.windSpeedKph === null ? "" : ` · ${windSpeed(result.weather.windSpeedKph, units)}`}`,
    `Running baseline: ${result.baseline.status} · ${result.baseline.matches} matches / ${result.baseline.distinctDates} dates${result.baseline.pace ? ` · median ${pace(result.baseline.pace.medianSecondsPerKm, units)} · delta ${result.baseline.pace.deltaSecondsPerKm === null ? "Not available" : signed(result.baseline.pace.deltaSecondsPerKm, value => pace(value, units))}` : ""}`,
    ...result.vitals.map(vital => `Physiology ${vital.metric}: ${vital.status} · baseline ${vital.baseline.median ?? "Not recorded"} (${vital.baseline.sampleDays} days) · recent ${vital.recent.median ?? "Not recorded"} (${vital.recent.sampleDays} days)${vital.delta === null ? " · no delta" : ` · recent minus baseline ${vital.delta} ${vital.unit}`}`),
  ];
  return renderLines(lines, columns);
}

function similarBody(result: SimilarWorkoutsResult | null, columns: number, units: "metric" | "imperial") {
  if (result === null) return block("Not recorded for this athlete.", columns);
  const lines = [`${result.candidateCount} eligible prior runs · ${result.status}${result.reason ? ` · ${result.reason}` : ""}`];
  lines.push(...result.matches.map((match, index) => `${index + 1}. ${match.activity.localDate} · ${match.activity.id} · ${distance(match.activity.distanceMeters, units)} · ${pace(match.paceSecondsPerKm, units)} · HR ${match.activity.averageHeartRateBpm ?? "–"} · ${match.pattern} · distance ${match.match.distancePenalty.toFixed(3)}, terrain ${match.match.terrainPenalty.toFixed(3)}, shape ${match.match.shapePenalty.toFixed(3)}`));
  return renderLines(lines, columns);
}

function signed(value: number, render: (magnitude: number) => string) {
  return `${value > 0 ? "+" : value < 0 ? "−" : ""}${render(Math.abs(value))}`;
}

function compareBody(result: WorkoutComparisonResult | null, columns: number, units: "metric" | "imperial") {
  if (result === null) return block("Not recorded for this athlete.", columns);
  const lines = [
    `Target ${result.target.localDate} · ${result.target.id} · ${distance(result.target.distanceMeters, units)}`,
    `Reference ${result.reference.localDate} · ${result.reference.id} · ${distance(result.reference.distanceMeters, units)}`,
    `Differences (target − reference): distance ${result.comparison.differences.distanceMeters === null ? "Not comparable" : signed(result.comparison.differences.distanceMeters, value => distance(value, units))} · moving ${result.comparison.differences.movingSeconds === null ? "Not comparable" : signed(result.comparison.differences.movingSeconds, duration)} · pace ${result.comparison.differences.paceSecondsPerKm === null ? "Not comparable" : signed(result.comparison.differences.paceSecondsPerKm, value => pace(value, units))} · HR ${result.comparison.differences.averageHeartRateBpm === null ? "Not comparable" : `${signed(result.comparison.differences.averageHeartRateBpm, value => String(value))} bpm`}`,
    `Structure: ${result.structures.target.label} vs ${result.structures.reference.label}`,
    `Structure evidence: target ${result.structures.target.evidence.rule ?? "none"} (${result.structures.target.evidence.provenance}) · reference ${result.structures.reference.evidence.rule ?? "none"} (${result.structures.reference.evidence.provenance})`,
    `Target lap roles: ${result.structures.target.segments.map(segment => `${segment.startLap}–${segment.endLap} ${segment.role}`).join(", ") || "not inferred"}`,
    `Reference lap roles: ${result.structures.reference.segments.map(segment => `${segment.startLap}–${segment.endLap} ${segment.role}`).join(", ") || "not inferred"}`,
    `Terrain: ${result.comparison.context.terrain} · climbing density ${result.comparison.context.climbingDensityMetersPerKm.map(value => value === null ? "Not recorded" : `${value} m/km`).join(" vs ")} · weather flags: ${result.comparison.context.flags.join(", ") || "none"}`,
    `Weather: target ${result.comparison.context.temperatureC[0] === null ? "Not recorded" : temperature(result.comparison.context.temperatureC[0], units)} / ${result.comparison.context.windSpeedKph[0] === null ? "Not recorded" : windSpeed(result.comparison.context.windSpeedKph[0], units)} · reference ${result.comparison.context.temperatureC[1] === null ? "Not recorded" : temperature(result.comparison.context.temperatureC[1], units)} / ${result.comparison.context.windSpeedKph[1] === null ? "Not recorded" : windSpeed(result.comparison.context.windSpeedKph[1], units)}`,
    `Similarity gates: ${Object.entries(result.comparison.similarityGates).map(([key, value]) => `${key} ${value ? "yes" : "no"}`).join(" · ")}`,
    `Comparison limits: ${result.comparison.comparisonQuality.join(", ") || "no additional limitations reported"}`,
  ];
  return renderLines(lines, columns);
}

function summaryBody(result: unknown, columns: number, units: "metric" | "imperial") {
  const summary = result as RangeSummary;
  const ground = summary.activitiesWithDistance === 0 ? "–" : distance(summary.distanceMeters, units);
  const elevation = summary.elevationGainMeters === 0 ? "–"
    : units === "imperial" ? `${count(Math.round(summary.elevationGainMeters * 3.28084))} ft` : `${count(Math.round(summary.elevationGainMeters))} m`;
  const types = Object.entries(summary.byType).filter(([, total]) => total > 0).map(([type, total]) => `${type} ${count(total)}`).join(", ") || "–";
  return [
    `${summary.startDate} to ${summary.endDate}${summary.activityType ? ` · ${summary.activityType}` : ""}`,
    `${count(summary.activities)} activities on ${count(summary.activeDays)} active days`,
    `Distance: ${ground} · Moving: ${duration(summary.movingSeconds)} · Elapsed: ${duration(summary.elapsedSeconds)}`,
    `Pace: ${summary.averagePaceSecondsPerKm === null ? "–" : pace(summary.averagePaceSecondsPerKm, units)} · Avg HR: ${summary.averageHeartRateBpm ?? "–"} · Max HR: ${summary.maxHeartRateBpm ?? "–"}`,
    `Elevation: ${elevation}`,
    `By type: ${types}`,
  ].map(line => block(line, columns)).join("\n");
}

const METERS_PER_FOOT = 0.3048;
const KPH_TO_MPH = 0.621371;
function elevation(meters: number | undefined, units: "metric" | "imperial") {
  if (meters === undefined) return "–";
  return units === "imperial" ? `${Math.round(meters / METERS_PER_FOOT)} ft` : `${Math.round(meters)} m`;
}
function temperature(celsius: number, units: "metric" | "imperial") {
  return units === "imperial" ? `${Math.round(celsius * 9 / 5 + 32)}°F` : `${Math.round(celsius)}°C`;
}
function windSpeed(kph: number, units: "metric" | "imperial") {
  return units === "imperial" ? `${Math.round(kph * KPH_TO_MPH)} mph` : `${Math.round(kph)} kph`;
}

type ActivityDetailResult = { activity: Omit<CompletedActivity, "userId">; detail: ActivityDetail | null };

function lapTable(laps: ActivityDetail["laps"], columns: number, units: "metric" | "imperial") {
  if (!laps.length) return block("No laps stored", columns);
  const header = ["#", "Distance", "Time", "Pace", "HR", "Elev"];
  const cells = laps.map(lap => {
    const moving = lap.movingDurationSeconds ?? lap.durationSeconds;
    const lapPace = lap.distanceMeters > 0 && moving > 0 ? moving / (lap.distanceMeters / 1000) : null;
    return [
      String(lap.index),
      distance(lap.distanceMeters, units),
      duration(moving),
      lapPace === null ? "–" : pace(lapPace, units),
      lap.averageHeartRateBpm === undefined ? "–" : String(lap.averageHeartRateBpm),
      elevation(lap.elevationGainMeters, units),
    ];
  });
  const widths = header.map((cell, index) => Math.max(width(cell), ...cells.map(row => width(row[index]))));
  const line = (values: string[]) => values.map((cell, index) => cell.padStart(widths[index])).join("  ");
  return [line(header), widths.map(cell => "─".repeat(cell)).join("  "), ...cells.map(line)].join("\n");
}

function detailBody(result: unknown, columns: number, units: "metric" | "imperial") {
  if (result === null) return block("Not recorded for this athlete.", columns);
  const { activity, detail } = result as ActivityDetailResult;
  const moving = usableMovingSeconds(activity) ?? activity.durationSeconds;
  const activityPace = activity.distanceMeters && moving > 0 ? moving / (activity.distanceMeters / 1000) : null;
  const heading = [activity.localDate, activity.name ?? titleCase(activity.activityType), activity.activityType].join(" · ");
  const summary = [
    activity.distanceMeters === null ? null : distance(activity.distanceMeters, units),
    `moving ${duration(moving)}`,
    activityPace === null ? null : pace(activityPace, units),
    activity.averageHeartRateBpm === null ? null : `HR ${activity.averageHeartRateBpm}${activity.maxHeartRateBpm === null ? "" : ` (max ${activity.maxHeartRateBpm})`}`,
  ].filter(Boolean).join(" · ");
  const lines = [heading, summary];
  if (!detail) {
    lines.push("", "No Garmin detail stored for this activity. Run footon sync enrich.");
    return renderLines(lines, columns);
  }
  lines.push("", "Laps", lapTable(detail.laps, columns, units));
  for (const [label, zones] of [["HR zones", detail.zones.heartRate], ["Power zones", detail.zones.power]] as const) {
    if (zones.length) lines.push("", `${label}: ${zones.map(zone => `Z${zone.zone} ${duration(zone.seconds)}`).join(" · ")}`);
  }
  if (detail.weather) {
    const weather = detail.weather;
    lines.push("", "Weather", [
      temperature(weather.temperatureC, units),
      weather.apparentTemperatureC === undefined ? null : `feels ${temperature(weather.apparentTemperatureC, units)}`,
      weather.humidityPercent === undefined ? null : `${weather.humidityPercent}% humidity`,
      weather.windSpeedKph === undefined ? null : [weather.windDirection, windSpeed(weather.windSpeedKph, units)].filter(Boolean).join(" "),
      weather.condition ?? null,
    ].filter(Boolean).join(" · "));
    if (weather.station) lines.push(block(weather.station, columns));
  }
  return renderLines(lines, columns);
}

/** Wraps prose lines but leaves pre-aligned tables intact. */
function renderLines(lines: string[], columns: number) {
  return lines.map(line => line.includes("\n") ? line : block(line, columns)).join("\n");
}

type EnrichmentResult = {
  requested: number; enriched: number; failed: number; deferred: number; remaining: number;
  status: "complete" | "partial" | "failed" | "deferred"; deferredUntil: string | null; issues: unknown[];
};
function enrichBody(result: unknown, columns: number) {
  const report = result as EnrichmentResult;
  if (report.status === "deferred") {
    return [
      `Paused until ${report.deferredUntil}; ${count(report.deferred)} activities are queued.`,
      "Garmin throttled an earlier run. Rerun footon sync enrich after the cooldown.",
    ].map(line => block(line, columns)).join("\n");
  }
  return [
    `${count(report.enriched)} of ${count(report.requested)} ${report.requested === 1 ? "activity" : "activities"} enriched${report.failed ? `, ${count(report.failed)} failed` : ""}`,
    report.deferredUntil
      ? `Garmin kept throttling; paused until ${report.deferredUntil} with ${count(report.deferred)} deferred.`
      : `${count(report.remaining)} activities still need detail. Rerun footon sync enrich to continue.`,
    ...(report.issues.length ? [`${count(report.issues.length)} issues; use --json for details.`] : []),
  ].map(line => block(line, columns)).join("\n");
}

function syncBody(report: SyncReport & { enrichment?: EnrichmentResult }, columns: number) {
  const totals = report.totals;
  const lines = [
    `${report.dryRun ? "Dry run: " : ""}${report.range.startDate} to ${report.range.endDate}`,
    `Records: ${count(totals.imported)} imported, ${count(totals.updated)} updated, ${count(totals.unchanged)} unchanged, ${count(totals.failed)} failed`,
    `Datasets: ${Object.entries(report.outcomes).map(([dataset, outcome]) => `${dataset} ${outcome}`).join(" · ")}`,
  ];
  const enrichment = report.enrichment;
  if (enrichment?.status === "deferred") {
    lines.push(`Enrichment paused until ${enrichment.deferredUntil}; ${count(enrichment.deferred)} activities queued`);
  } else if (enrichment) {
    lines.push(`Enrichment: ${count(enrichment.enriched)} of ${count(enrichment.requested)} activities${enrichment.failed ? `, ${count(enrichment.failed)} failed` : ""} · ${count(enrichment.remaining)} remaining${enrichment.deferredUntil ? ` · paused until ${enrichment.deferredUntil}` : ""}`);
  }
  if (report.issues.length) lines.push(`Issues: ${count(report.issues.length)}. Use --json for details.`);
  return lines.map(line => block(line, columns)).join("\n");
}

type MetricsResult = {
  range: { startDate: string; endDate: string };
  vo2max: { imported: number; updated: number; unchanged: number; skipped: number; failed: number };
  training_readiness: { imported: number; updated: number; unchanged: number; skipped: number; failed: number; queriedDays: number };
  racePredictions: { time5K?: number; time10K?: number; timeHalfMarathon?: number; timeMarathon?: number } | null;
  issues: unknown[];
};
function metricsBody(result: unknown, columns: number) {
  const report = result as MetricsResult;
  const recorded = (counts: MetricsResult["vo2max"]) => {
    const stored = counts.imported + counts.updated + counts.unchanged;
    return `${count(stored)} recorded${counts.failed ? `, ${count(counts.failed)} failed` : ""}`;
  };
  const predictions = report.racePredictions && [
    ["5K", report.racePredictions.time5K], ["10K", report.racePredictions.time10K],
    ["Half", report.racePredictions.timeHalfMarathon], ["Marathon", report.racePredictions.timeMarathon],
  ].flatMap(([label, seconds]) => typeof seconds === "number" ? [`${label} ${duration(seconds)}`] : []).join(" · ");
  return [
    `${report.range.startDate} to ${report.range.endDate}`,
    `VO2 max: ${recorded(report.vo2max)}`,
    `Training readiness: ${recorded(report.training_readiness)} across ${count(report.training_readiness.queriedDays)} queried ${report.training_readiness.queriedDays === 1 ? "day" : "days"}`,
    ...(predictions ? [`Race predictions: ${predictions}`] : []),
    ...(report.issues.length ? [`${count(report.issues.length)} issues; use --json for details.`] : []),
  ].map(line => block(line, columns)).join("\n");
}

function syncStatusBody(result: SyncStatus, columns: number) {
  if (!result.athletes.length) return block("No athletes configured.", columns);
  return result.athletes.map(status => {
    const operations = (method: "sso" | "personal") => status.operations
      .filter(operation => operation.method === method && operation.supported)
      .map(operation => `${operation.operation}: ${operation.state}${operation.due && operation.state !== "due" ? " (due)" : ""}${operation.blockedReason ? ` [${operation.blockedReason}]` : ""}`)
      .join(" · ");
    const coverage = Object.values(status.coverage.datasets);
    const lines = [
      `${status.athlete.name} (${status.athlete.id}) · ${status.athlete.timezone}`,
      `SSO capabilities: ${operations("sso")}`,
      `Personal capabilities: ${operations("personal")} · imports unsupported`,
      `Claim: ${status.claim ? `PID ${status.claim.pid} ${status.claim.pidStatus} since ${status.claim.acquiredAt}` : "none"}`,
      `Schedules: ${status.schedule.length ? status.schedule.map(job => `${job.kind} ${!job.enabled ? "off" : job.due ? "due" : `next ${job.nextDueAt}`}${job.lastOutcome ? ` · ${job.lastOutcome}` : ""}`).join("; ") : "none"}`,
      `Enrichment: ${status.enrichment.status} · ${count(status.enrichment.backlog)} queued${status.enrichment.deferredUntil ? ` · deferred until ${status.enrichment.deferredUntil}` : ""}${status.enrichment.hasError ? " · prior error" : ""}`,
      `Coverage: ${status.coverage.range.startDate} to ${status.coverage.range.endDate} · ${coverage.filter(dataset => dataset.observed).length}/${coverage.length} datasets observed · ${coverage.filter(dataset => dataset.partial).length} partial`,
      `Backlog: ${count(status.backlog.uncoveredDatasetDays)} uncovered dataset-days · ${count(status.backlog.enrichment)} enrichment items`,
    ];
    return lines.map(line => block(line, columns)).join("\n");
  }).join("\n\n");
}

export function resultBody(command: Command, result: unknown, columns: number, options: ViewOptions = {}) {
  if (/^athlete (use|current|clear)$/.test(command.name)) {
    const selection = result as { active: Athlete | null; staleId?: string };
    return block(selection.active ? `Active athlete: ${athleteLabel(selection.active)}` : selection.staleId ? `Saved athlete ${selection.staleId} no longer exists. Run footon athlete use to select another athlete, or athlete clear to reset.` : "No active athlete saved.", columns);
  }
  if (command.name === "training list") return trainingBody(result, columns, options);
  if (command.name === "training summary") return summaryBody(result, columns, options.units ?? "metric");
  if (command.name === "training trends") return trendsBody(result as TrainingTrends, columns, options.units ?? "metric");
  if (command.name === "training analyze") return analyzeBody(result as WorkoutAnalysisResult, columns, options.units ?? "metric");
  if (command.name === "training similar") return similarBody(result as SimilarWorkoutsResult | null, columns, options.units ?? "metric");
  if (command.name === "training compare") return compareBody(result as WorkoutComparisonResult | null, columns, options.units ?? "metric");
  if (command.name === "training detail") return detailBody(result, columns, options.units ?? "metric");
  if (command.name === "sync status") return syncStatusBody(result as SyncStatus, columns);
  if (command.name === "system doctor") {
    const { database, athleteCount, integrations } = result as {
      database: { path: string; status: string; applied?: number; expected?: number; foreignKeyViolations?: number };
      athleteCount?: number;
      integrations: { fdc: string; finalSurge?: string; garmin?: string; tokenPresent?: boolean };
    };
    const label = (status: string) => status.replaceAll("_", " ");
    return [
      `Database: ${label(database.status)}`, `Path: ${database.path}`,
      ...(database.applied === undefined ? [] : [`Migrations: ${database.applied} / ${database.expected} applied`, `Foreign key violations: ${database.foreignKeyViolations}`]),
      ...(athleteCount === undefined ? [] : [`Athletes: ${athleteCount}`]),
      `FoodData Central: ${label(integrations.fdc)}`,
      ...(integrations.finalSurge ? [`Final Surge: ${label(integrations.finalSurge)}`] : []),
      ...(integrations.garmin ? [`Garmin: ${label(integrations.garmin)}${integrations.tokenPresent ? " · SSO session saved" : ""}`] : []),
      "", "No provider was contacted. Use footon sync status for job and coverage details.",
    ].map(line => block(line, columns)).join("\n");
  }
  if (command.name === "integrations garmin capabilities") {
    const capabilities = result as GarminCapability[];
    return ["Saved configuration only; no provider check was made.", ...(["sso", "personal"] as const).flatMap(method => {
      const supported = capabilities.filter(row => row.method === method && row.supported);
      const first = supported[0];
      if (!first) return [];
      return ["", `${method === "sso" ? "Garmin Connect (SSO)" : "Garmin Personal API"}: ${first.configured ? "configured" : "not configured"}`,
        `  Binding: ${first.binding} · last authentication: ${first.auth.replaceAll("_", " ")}`,
        `  Supports: ${supported.map(row => row.operation).join(", ")}`,
        ...(first.cooldownUntil ? [`  Cooldown until ${first.cooldownUntil}`] : [])];
    })].map(line => block(line, columns)).join("\n");
  }
  if (command.name === "sync enrich") return enrichBody(result, columns);
  if (command.name === "sync metrics") return metricsBody(result, columns);
  if (command.name === "sync backfill") return historyBody(result as SyncReport, columns);
  if (command.name === "sync import") return syncBody(result as SyncReport & { enrichment?: EnrichmentResult }, columns);
  if (command.name === "sync coverage") return coverageBody(result as Record<string, CoverageView>, columns);
  return dataLines(result, columns).join("\n");
}

type CoverageView = {
  covered: boolean;
  status: string;
  lastAttemptAt: string | null;
  uncovered: { startDate: string; endDate: string }[];
};

function coverageBody(result: Record<string, CoverageView>, columns: number) {
  const lines = Object.entries(result).map(([dataset, item]) => {
    const gaps = item.uncovered.map(gap => `${gap.startDate} to ${gap.endDate}`).join(", ");
    return `${dataset}: ${item.covered ? "covered" : `${item.uncovered.length} gap(s)`} · ${item.status} · last attempt ${item.lastAttemptAt ?? "never"}${gaps ? ` · uncovered ${gaps}` : ""}`;
  });
  return lines.map(line => block(line, columns)).join("\n");
}

function historyBody(report: SyncReport, columns: number) {
  const lines = [`${report.dryRun ? "Dry run: " : ""}${report.range.startDate} to ${report.range.endDate}`];
  if (report.history) lines.push(`History start: ${report.history.startDate} (${report.history.source}${report.history.estimated ? ", estimated" : ""})`);
  if (report.windows) lines.push(`Windows: ${report.windows.total} total, ${report.windows.queried} queried, ${report.windows.skipped} already covered`);
  const totals = report.totals;
  lines.push(`Records: ${totals.imported} imported, ${totals.updated} updated, ${totals.unchanged} unchanged, ${totals.skipped} skipped, ${totals.failed} failed`);
  if (report.coverage) {
    lines.push("", "Coverage:");
    for (const [dataset, coverage] of Object.entries(report.coverage)) {
      const outcome = report.outcomes[dataset as keyof typeof report.outcomes];
      const status = coverage.windows === 0 ? "not queried" : outcome === "unattempted" ? "already covered" : outcome;
      const range = coverage.queriedFrom && coverage.queriedTo ? `${coverage.queriedFrom} to ${coverage.queriedTo}` : "no queried dates";
      lines.push(`  ${dataset}: ${status} · ${coverage.queriedDays} queried days · ${coverage.emptyWindows} of ${coverage.windows} recorded windows empty · ${range}`);
    }
  }
  if (report.limitations?.length) lines.push("", "Limitations:", ...report.limitations.map(note => `  - ${note}`));
  if (report.issues.length) lines.push("", `Issues: ${report.issues.length}. Use --json for details.`);
  return lines.map(line => block(line, columns)).join("\n");
}

export function resultContext(context: AthleteContext, columns: number) {
  return [block(athleteLine(context), columns), ...(context.staleId ? [block(`Saved athlete ${context.staleId} no longer exists.`, columns)] : [])].join("\n");
}

export function resultView(command: Command, result: unknown, context?: AthleteContext, options: ViewOptions = {}) {
  const columns = terminalWidth();
  return [wrap(`Footon · ${command.name}`, columns).map(bold).join("\n"), ...(context ? [resultContext(context, columns)] : []), "", resultBody(command, result, columns, options)].join("\n");
}
