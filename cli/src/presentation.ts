import { stripVTControlCharacters } from "node:util";
import type { Athlete } from "@footon/storage";
import type { SyncReport } from "@footon/sync";
import type { AthleteContext } from "./athlete-context";
import { commands, type Command } from "./commands";

const topics: Record<string, string> = {
  init: "Initialize local storage",
  db: "Database status and migrations",
  doctor: "Local readiness and provider checks",
  athlete: "Athlete profile, goals, records, races, and active selection",
  identity: "Trusted sender mappings",
  "athlete goal": "Training goals",
  "athlete pr": "Personal records",
  "athlete race": "Target races",
  training: "Completed training and plans",
  food: "Nutrition and food logs",
  vitals: "Physiological observations and trends",
  provider: "Optional integration settings",
  "provider fdc": "FoodData Central settings",
  "provider final-surge": "Final Surge settings",
  garmin: "Garmin authentication and imports",
};

export function children(prefix = "") {
  const start = prefix ? `${prefix} ` : "";
  return [...new Set(commands.filter(c => c.name.startsWith(start)).map(c => c.name.slice(start.length).split(" ")[0]))]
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
const additions: Record<string, string> = { "athlete edit": "--name 'Alex Runner'", "food edit": "--grams 40", "vitals edit": "--value 3" };
function leafExample(command: Command) {
  const args = command.fields.flatMap(f => f.name === "yes" ? ["--yes"] : f.required ? [`--${f.name} ${sample[f.name] ?? f.choices?.[0] ?? "VALUE"}`] : []);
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
    for (const f of command.fields) options.push([`--${f.name}${f.boolean ? "" : ` ${f.choices ? "CHOICE" : "VALUE"}`}`, `${f.description}${f.required ? " (required)" : ""}${f.choices ? `. Choose: ${f.choices.join(", ")}` : ""}`]);
    if (command.athlete) options.push(["--athlete ID", command.athlete === "diagnostic" ? "Override the athlete for local, Garmin, or Final Surge checks; not USDA." : "Override the active athlete for this command only"]);
    options.push(["--json", "Write machine-readable results"]);
  }
  const example = command ? leafExample(command) : entries.length ? `${invocation} ${entries.find(e => !e.command)?.label ?? entries[0].label} --help` : `${invocation} --help`;
  const usage = command ? `${invocation}${command.argument ? " [ID]" : ""} [options]` : `${invocation} <command> [options]`;
  const sections = [wrap(name ? `Footon · ${name}` : "Footon", columns).map(bold).join("\n"), block(command?.description ?? (name ? topics[name] ?? name : "Local training, nutrition, and athlete tools"), columns)];
  if (command) sections.push(block(command.athlete === "required" ? "Scope: athlete" : command.athlete === "diagnostic" ? "Scope: application, with optional athlete diagnostics" : "Scope: application", columns));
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

export function resultBody(command: Command, result: unknown, columns: number) {
  if (/^athlete (use|current|clear)$/.test(command.name)) {
    const selection = result as { active: Athlete | null; staleId?: string };
    return block(selection.active ? `Active athlete: ${athleteLabel(selection.active)}` : selection.staleId ? `Saved athlete ${selection.staleId} no longer exists. Run footon athlete use to select another athlete, or athlete clear to reset.` : "No active athlete saved.", columns);
  }
  if (command.name === "garmin backfill") return historyBody(result as SyncReport, columns);
  return dataLines(result, columns).join("\n");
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

export function resultView(command: Command, result: unknown, context?: AthleteContext) {
  const columns = terminalWidth();
  return [wrap(`Footon · ${command.name}`, columns).map(bold).join("\n"), ...(context ? [resultContext(context, columns)] : []), "", resultBody(command, result, columns)].join("\n");
}
