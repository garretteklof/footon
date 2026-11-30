import { parseArgs } from "node:util";
import * as ui from "@clack/prompts";
import { databaseHealth, listAthletes, openStorageReadOnly } from "@footon/storage";
import { commands, value, type Command, type Flags, type Prompt } from "./commands";

const tty = () => process.stdin.isTTY && process.stdout.isTTY;
class Cancelled extends Error {}
const take = <T>(v: T): Exclude<T, symbol> => { if (typeof v === "symbol") throw new Cancelled(); return v as Exclude<T, symbol>; };
const prompt: Prompt = async (message, secret) => take(await (secret ? ui.password({ message, validate: v => v?.trim() ? undefined : "Required" }) : ui.text({ message, validate: v => v?.trim() ? undefined : "Required" })));

function showHelp(prefix = "") {
  const choices = commands.filter(command => !prefix || command.name === prefix || command.name.startsWith(prefix + " "));
  if (!choices.length) throw new Error("Unknown command; run footon --help");
  const one = choices.length === 1;
  console.log(`Footon\n\n${choices.map(c => `  footon ${c.name}${one && c.fields.length ? " " + c.fields.map(f => (f.required ? "" : "[") + `--${f.name}${f.boolean ? "" : " VALUE"}` + (f.required ? "" : "]")).join(" ") : ""}  ${c.description}`).join("\n")}\n\nOptions: --athlete ID selects an athlete; --json writes machine-readable output.\nNo arguments starts guided mode on a terminal.`);
}
function parse(argv: string[]) {
  if (argv[0] === "--json") argv = [...argv.slice(1), "--json"];
  const flagAt = argv.findIndex(x => x.startsWith("-"));
  const n = flagAt < 0 ? argv.length : flagAt;
  const name = argv.slice(0, n).join(" ");
  if (argv.includes("--help")) return { help: name } as const;
  const command = commands.find(c => c.name === name);
  if (!command) throw new Error("Unknown command; run footon --help");
  const common = { json: { type: "boolean" }, ...(command.athlete || command.name === "doctor" ? { athlete: { type: "string" as const } } : {}) } as const;
  const { values } = parseArgs({ args: argv.slice(n), allowPositionals: false, strict: true, options: {
    ...common, ...Object.fromEntries(command.fields.map(f => [f.name, { type: f.boolean ? "boolean" : "string" }])),
  } });
  const flags: Flags = {};
  for (const [key, v] of Object.entries(values)) {
    if (Array.isArray(v)) throw new Error(`Repeat ${key} only once`);
    flags[key] = v;
  }
  return { command, values: flags } as const;
}
function checkFields(command: Command, flags: Flags) {
  for (const field of command.fields) {
    const input = value(flags, field.name);
    if (field.required && !input?.trim()) throw new Error(`--${field.name} is required`);
    if (field.choices && input !== undefined && !field.choices.includes(input)) throw new Error(`--${field.name} must be one of: ${field.choices.join(", ")}`);
  }
}
async function chooseAthlete() {
  const storage = openStorageReadOnly();
  let athletes;
  try { athletes = listAthletes(storage.db); } finally { storage.close(); }
  if (!athletes.length) throw new Error("No athletes. Create one first.");
  if (athletes.length === 1) return athletes[0].id;
  return take(await ui.autocomplete({ message: "Athlete", options: athletes.map(a => ({ value: a.id, label: a.name, hint: a.id })) }));
}
function failure(result: unknown) {
  if (typeof result !== "object" || result === null) return false;
  if ("ok" in result && result.ok === false || "success" in result && result.success === false || "removed" in result && result.removed === false) return true;
  return "issues" in result && Array.isArray(result.issues) && result.issues.length > 0;
}
async function dispatch(command: Command, flags: Flags, ask?: Prompt): Promise<unknown> {
  checkFields(command, flags);
  return await command.run(flags, ask);
}
const render = (result: unknown) => JSON.stringify(result ?? null, null, 2);
function display(result: unknown, indent = ""): string {
  if (result == null) return indent + "Not recorded";
  if (Array.isArray(result)) return result.length ? result.map((item: unknown, i) => `${indent}${i+1}.\n${display(item,indent+"   ")}`).join("\n") : indent + "No records";
  if (typeof result !== "object") return indent + (typeof result === "string" ? result : JSON.stringify(result));
  return Object.entries(result).map(([key, item]: [string, unknown]) => {
    const label = key.replaceAll("_"," ").replace(/([a-z])([A-Z])/g,"$1 $2").toLowerCase();
    return item !== null && typeof item === "object" ? `${indent}${label}\n${display(item, indent + "  ")}` : `${indent}${label}: ${display(item)}`;
  }).join("\n");
}
async function interactiveCommand(command: Command) {
  const flags: Flags = command.athlete ? { athlete: await chooseAthlete() } : {};
  for (const field of command.fields) {
    if (field.boolean) {
      const picked = take(await ui.confirm({ message: field.description, initialValue: false }));
      if (!picked && field.name === "yes") throw new Cancelled();
      flags[field.name] = picked;
    } else if (field.choices) {
      flags[field.name] = take(await ui.autocomplete({ message: field.description, options: [
        ...(!field.required ? [{ value: "", label: "Skip" }] : []), ...field.choices.map(choice => ({ value: choice, label: choice })),
      ] })) || undefined;
    } else if (command.name === "food log" && field.name === "fdc-id") {
      const query = await prompt("Search foods");
      const search = commands.find(c => c.name === "food search")!;
      const results = await dispatch(search, { query }) as { fdcId: number; description: string; brandOwner: string | null }[];
      if (!results.length) throw new Error("No foods matched that query");
      flags[field.name] = take(await ui.autocomplete({ message: "Select a food", options: results.map(food => ({ value: String(food.fdcId), label: food.description, hint: food.brandOwner ?? undefined })) }));
    } else {
      const hint = field.clearable ? " (blank to skip, :clear to erase)" : field.required ? "" : " (optional)";
      const input = take(await ui.text({ message: field.description + hint, validate: v => field.required && !v?.trim() ? "Required" : undefined }));
      if (input || field.required) flags[field.name] = field.clearable && input === ":clear" ? "" : input;
    }
  }
  if (command.name === "profile edit" && flags.background === undefined && flags.preferences === undefined) return;
  if (command.name === "doctor" && (flags.live === "garmin" || flags.live === "final-surge")) flags.athlete = await chooseAthlete();
  const remote = /^(training plan|food (search|log)|garmin (bind|sync|backfill))$/.test(command.name) || !!flags.live;
  const progress = remote ? ui.spinner() : undefined;
  progress?.start("Contacting provider");
  try {
    const result = await dispatch(command, flags, prompt);
    progress?.stop(failure(result) ? "Finished with issues" : "Provider request finished");
    ui.note(display(result), command.name);
  } catch (error) {
    progress?.stop("Request failed");
    throw error;
  }
}
async function interactive() {
  ui.intro("Footon");
  const state = databaseHealth();
  if (state.status === "invalid") throw new Error("Database needs attention; run footon db status");
  if (!state.ok) {
    if (!take(await ui.confirm({ message: "Initialize the Footon database?", initialValue: true }))) throw new Cancelled();
    await dispatch(commands.find(c => c.name === "init")!, {});
    ui.log.success("Database ready");
  }
  const conn = openStorageReadOnly();
  let hasAthletes: boolean;
  try { hasAthletes = listAthletes(conn.db).length > 0; } finally { conn.close(); }
  if (!hasAthletes) {
    ui.log.step("Create your first athlete");
    for (;;) {
      try { await interactiveCommand(commands.find(c => c.name === "athlete add")!); break; }
      catch (error) {
        if (error instanceof Cancelled) throw error;
        ui.log.error(error instanceof Error ? error.message : "Could not create athlete");
      }
    }
    if (take(await ui.confirm({ message: "Set up your profile now?", initialValue: false }))) {
      try { await interactiveCommand(commands.find(c => c.name === "profile edit")!); }
      catch (error) { if (!(error instanceof Cancelled)) throw error; }
    }
    if (take(await ui.confirm({ message: "Configure a provider now?", initialValue: false }))) {
      const choices = commands.filter(c => /^(provider .* set|garmin auth)$/.test(c.name));
      const cmd = take(await ui.select({ message: "Optional provider", options: choices.map(c => ({ value: c.name, label: c.description })) }));
      try { await interactiveCommand(choices.find(c => c.name === cmd)!); }
      catch (error) { if (!(error instanceof Cancelled)) throw error; }
    }
  }
  const groups = [...new Set(commands.map(c => c.name.split(" ")[0]))].filter(g => g !== "init");
  for (;;) {
    let group: string;
    try { group = take(await ui.select({ message: "Main menu", options: [...groups.map(g => ({ value: g, label: g[0].toUpperCase()+g.slice(1) })), { value: "quit", label: "Quit" }] })); }
    catch (error) { if (error instanceof Cancelled) break; throw error; }
    if (group === "quit") break;
    const choices = commands.filter(c => c.name === group || c.name.startsWith(group + " "));
    try {
      const name = choices.length === 1 ? choices[0].name : take(await ui.autocomplete({ message: group, options: [ { value: "", label: "Back" }, ...choices.map(c => ({ value: c.name, label: c.description })) ] }));
      if (name) await interactiveCommand(choices.find(c => c.name === name)!);
    } catch (error) {
      if (error instanceof Cancelled) ui.log.info("Cancelled");
      else ui.log.error(error instanceof Error ? error.message : "Request failed");
    }
  }
  ui.outro("Done");
}

export async function main(argv: string[]) {
  const json = argv.includes("--json");
  try {
    if (!argv.length) {
      if (!tty()) throw new Error("Interactive mode requires a terminal; run footon --help");
      await interactive(); return;
    }
    const request = parse(argv);
    if ("help" in request) { showHelp(request.help); return; }
    const result = await dispatch(request.command, request.values, tty() && !json ? prompt : undefined);
    console.log(json ? render(result) : display(result));
    if (failure(result)) process.exitCode = 1;
  } catch (error) {
    if (error instanceof Cancelled) { if (!json) ui.cancel("Cancelled"); return; }
    const message = error instanceof Error ? error.message : "Request failed";
    if (json) console.log(render({ success: false, error: message }));
    console.error(`footon: ${message}`);
    process.exitCode = 1;
  }
}
