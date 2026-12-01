import { GarminLoginError } from "@footon/garmin";
import { parseArgs } from "node:util";
import * as ui from "@clack/prompts";
import { databaseHealth, listAthletes, openStorageReadOnly } from "@footon/storage";
import { commands, value, type Command, type Flags, type Prompt } from "./commands";
import { activeAthlete, resolveCliAthlete, type AthleteContext } from "./athlete-context";
import { athleteLabel, children, help, plainText, resultBody, resultContext, resultView, terminalWidth, type ViewOptions } from "./presentation";

const tty = () => process.stdin.isTTY && process.stdout.isTTY;
class Cancelled extends Error {}
const take = <T>(v: T): Exclude<T, symbol> => { if (typeof v === "symbol") throw new Cancelled(); return v as Exclude<T, symbol>; };
const prompt: Prompt = async (message, secret) => take(await (secret ? ui.password({ message, validate: v => v?.trim() ? undefined : "Required" }) : ui.text({ message, validate: v => v?.trim() ? undefined : "Required" })));

function selectGarminMethod() {
  return ui.select({ message: "Garmin authentication method", options: [
    { value: "sso", label: "Garmin Connect sign-in (SSO)", hint: "supports existing sync" },
    { value: "personal", label: "Garmin Personal API key", hint: "read-only compatibility check" },
  ] });
}

function parse(argv: string[]) {
  if (argv[0] === "--json") argv = [...argv.slice(1), "--json"];
  const flagAt = argv.findIndex(x => x.startsWith("-"));
  const n = flagAt < 0 ? argv.length : flagAt;
  const words = argv.slice(0, n);
  const full = words.join(" ");
  const command = commands.find(c => c.name === full || (c.argument && full.startsWith(`${c.name} `)));
  const name = command?.name ?? full;
  if (!command && name && !children(name).length) throw new Error(`Unknown command: ${name}. Run footon --help.`);
  const flagsAt = command ? command.name.split(" ").length : words.length;
  const { values, positionals } = parseArgs({ args: argv.slice(flagsAt), allowPositionals: !!command?.argument, strict: true, options: {
    help: { type: "boolean", short: "h" },
    json: { type: "boolean" },
    ...(command ? {
      ...(command.athlete ? { athlete: { type: "string" as const } } : {}),
      ...Object.fromEntries(command.fields.map(f => [f.name, { type: f.boolean ? "boolean" : "string" }])),
    } : {}),
  } });
  const flags: Flags = {};
  for (const [key, v] of Object.entries(values)) {
    if (Array.isArray(v)) throw new Error(`Repeat ${key} only once`);
    flags[key] = v;
  }
  if (command?.argument) {
    if (positionals.length > 1) throw new Error("Expected at most one athlete ID");
    flags[command.argument.name] = positionals[0];
  }
  if (flags.help || !command) {
    if (flags.json) throw new Error("--json is for command results; omit it for help");
    return { kind: "help", name, command } as const;
  }
  return { kind: "run", command, values: flags } as const;
}
function checkFields(command: Command, flags: Flags) {
  for (const field of command.fields) {
    const input = value(flags, field.name);
    if (field.required && !input?.trim()) throw new Error(`--${field.name} is required`);
    if (field.choices && input !== undefined && !field.choices.includes(input)) throw new Error(`--${field.name} must be one of: ${field.choices.join(", ")}`);
  }
}
function readContext() {
  const storage = openStorageReadOnly();
  try { return activeAthlete(storage.db); } finally { storage.close(); }
}

async function chooseAthlete() {
  const storage = openStorageReadOnly();
  let athletes;
  try { athletes = listAthletes(storage.db); } finally { storage.close(); }
  if (!athletes.length) throw new Error("No athletes. Create one first.");
  return take(await ui.autocomplete({ message: "Select an athlete", options: athletes.map(a => ({ value: a.id, label: athleteLabel(a) })) }));
}
export function failure(result: unknown) {
  if (typeof result !== "object" || result === null) return false;
  if ("ok" in result && result.ok === false || "success" in result && result.success === false || "removed" in result && result.removed === false) return true;
  if ("jobs" in result && Array.isArray(result.jobs) && (result.jobs as unknown[]).some(job => typeof job === "object" && job !== null && "status" in job && job.status === "failed")) return true;
  return "issues" in result && Array.isArray(result.issues) && result.issues.length > 0;
}
async function dispatch(command: Command, flags: Flags, ask?: Prompt, onAthlete?: (context: AthleteContext) => void, onProgress?: (message: string) => void): Promise<unknown> {
  checkFields(command, flags);
  return await command.run(flags, ask, onAthlete, onProgress);
}
const render = (result: unknown) => JSON.stringify(result ?? null, null, 2);

function viewOptions(command: Command, flags: Flags): ViewOptions {
  const units = value(flags, "units");
  const requestedLimit = value(flags, "limit");
  return {
    units: units === "imperial" ? "imperial" : units === "metric" ? "metric" : undefined,
    details: flags.details === true,
    limit: command.name === "training list" && flags.all !== true ? (requestedLimit ? Number(requestedLimit) : 100) : undefined,
  };
}

async function pickIfNeeded(flags: Flags) {
  const storage = openStorageReadOnly();
  let resolved;
  try { resolved = resolveCliAthlete(storage.db, undefined, false); } finally { storage.close(); }
  if (!resolved) flags.athlete = await chooseAthlete();
  return resolved;
}

function contactsProvider(command: Command, flags: Flags = {}) {
  return /^(training plan|food (search|log)|sync (import|backfill|enrich|metrics|run-due)|integrations (garmin (auth|bind|probe|check)|fdc check|final-surge check))$/.test(command.name)
    || (command.name === "food edit" && flags["fdc-id"] !== undefined);
}

async function interactiveCommand(command: Command) {
  const flags: Flags = {};
  if (command.argument) flags[command.argument.name] = await chooseAthlete();
  if (command.athlete === "required") {
    const target = await pickIfNeeded(flags);
    if (target) ui.log.info(resultContext(target, Math.max(12, terminalWidth() - 5)));
  }
  for (const field of command.fields) {
    if ((field.name === "from" || field.name === "to") && flags.all === true) continue;
    if (field.name === "enrich-limit" && (flags["no-enrich"] || flags["dry-run"])) continue;
    if (field.name === "no-enrich" && flags["dry-run"]) continue;
    if (field.boolean) {
      const picked = take(await ui.confirm({ message: field.description, initialValue: false }));
      if (!picked && field.name === "yes") throw new Cancelled();
      flags[field.name] = picked;
    } else if (command.name === "integrations garmin auth" && field.name === "method") {
      flags.method = take(await selectGarminMethod());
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
  if (command.name === "athlete edit" && flags.name === undefined && flags.timezone === undefined && flags.background === undefined && flags.preferences === undefined) return;
  const remote = contactsProvider(command, flags);
  const progress = remote ? ui.spinner() : undefined;
  progress?.start("Contacting provider");
  try {
    let selected: AthleteContext | undefined;
    const result = await dispatch(command, flags, prompt, context => { selected = context; }, message => progress?.message(message));
    progress?.stop(failure(result) ? "Finished with issues" : "Provider request finished");
    const columns = Math.max(12, terminalWidth() - 8);
    const content = resultBody(command, result, columns, viewOptions(command, flags));
    ui.note(selected ? `${resultContext(selected, columns)}\n\n${content}` : content, command.name);
  } catch (error) {
    progress?.stop("Request failed");
    throw error;
  }
}
async function interactive() {
  ui.intro("Footon");
  const state = databaseHealth();
  if (state.status === "invalid") throw new Error("Database needs attention; run footon system doctor");
  if (!state.ok) {
    const setup = state.status === "not_initialized";
    if (!take(await ui.confirm({ message: setup ? "Initialize the Footon database?" : "Existing database needs migrations. Apply them after backing it up?", initialValue: setup }))) throw new Cancelled();
    await dispatch(commands.find(c => c.name === (setup ? "system init" : "system migrate"))!, {});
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
      try { await interactiveCommand(commands.find(c => c.name === "athlete edit")!); }
      catch (error) { if (!(error instanceof Cancelled)) throw error; }
    }
    if (take(await ui.confirm({ message: "Connect a provider now?", initialValue: false }))) {
      const choices = commands.filter(c => /^integrations (fdc set|final-surge set|garmin auth)$/.test(c.name));
      const cmd = take(await ui.select({ message: "Optional provider", options: choices.map(c => ({ value: c.name, label: c.description })) }));
      try { await interactiveCommand(choices.find(c => c.name === cmd)!); }
      catch (error) { if (!(error instanceof Cancelled)) throw error; }
    }
  }
  const domains = children();
  for (;;) {
    let group: string;
    try {
      const selection = readContext();
      const subtitle = selection.active ? `Active athlete: ${athleteLabel(selection.active)}` : selection.staleId ? `Saved athlete ${plainText(selection.staleId)} no longer exists` : "No active athlete saved";
      group = take(await ui.autocomplete({ message: `Main menu · ${subtitle}`, options: [
        ...domains.map(item => ({ value: item.name, label: item.label.charAt(0).toUpperCase() + item.label.slice(1) })),
        { value: "quit", label: "Quit" },
      ] }));
    } catch (error) { if (error instanceof Cancelled) break; throw error; }
    if (group === "quit") break;
    await browse(group);
  }
  ui.outro("Done");
}

async function browse(name: string): Promise<void> {
  const command = commands.find(item => item.name === name);
  if (command) { await interactiveCommand(command); return; }
  const options = children(name);
  for (;;) {
    const selected = await ui.autocomplete({ message: `Choose a command · ${name}:`, options: [
      { value: "", label: "Back" },
      ...options.map(item => ({ value: item.name, label: `${item.label} — ${item.description}` })),
    ] });
    if (ui.isCancel(selected) || !selected) return;
    try { await browse(selected); }
    catch (error) {
      if (error instanceof Cancelled) ui.log.info("Cancelled");
      else ui.log.error(error instanceof Error ? plainText(error.message) : "Request failed");
    }
  }
}

export async function main(argv: string[]) {
  const json = argv.includes("--json");
  try {
    if (!argv.length) {
      if (!tty()) throw new Error("Interactive mode requires a terminal; run footon --help");
      await interactive(); return;
    }
    const request = parse(argv);
    if (request.kind === "help") { console.log(help(request.name, request.command)); return; }
    if (request.command.argument && request.values[request.command.argument.name] === undefined) {
      if (!tty() || json) throw new Error("Supply an athlete ID when running without interactive prompts: footon athlete use ID");
      request.values[request.command.argument.name] = await chooseAthlete();
    }
    checkFields(request.command, request.values);
    if (request.command.name === "integrations garmin auth" && request.values.method === undefined && tty() && !json) {
      request.values.method = take(await selectGarminMethod());
    }
    let selected: AthleteContext | undefined;
    const spinner = !json && tty() && contactsProvider(request.command, request.values) ? ui.spinner() : undefined;
    spinner?.start("Contacting provider");
    let result: unknown;
    try {
      result = await dispatch(request.command, request.values, tty() && !json ? prompt : undefined, context => { selected = context; }, message => spinner?.message(message));
    } finally { spinner?.stop(); }
    console.log(json ? render(result) : resultView(request.command, result, selected, viewOptions(request.command, request.values)));
    if (failure(result)) process.exitCode = 1;
  } catch (error) {
    if (error instanceof Cancelled) { if (!json) ui.cancel("Cancelled"); return; }
    const message = error instanceof Error ? error.message : "Request failed";
    if (json) console.log(render({ success: false, error: message, ...(error instanceof GarminLoginError ? {
      authentication: { stage: error.stage, httpStatus: error.httpStatus, providerStatus: error.providerStatus },
    } : {}) }));
    console.error(`footon: ${plainText(message)}`);
    process.exitCode = 1;
  }
}
