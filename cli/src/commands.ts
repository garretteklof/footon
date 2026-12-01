import { existsSync } from "node:fs";
import { addAthlete, addSenderMapping, databaseHealth, finalSurgeCredentials, garminTokenPath, getSyncFreshness, listAthletes, listSenderMappings, loadSettings, migrateStorage, openStorage, openStorageReadOnly, recoverDeadGarminClaim, removeAthlete, removeSenderMapping, resolveDatabasePath, resolveFootonHome, selectAthlete, updateAthlete, type Athlete, type FootonDb } from "@footon/storage";
import { clearPersonalKey, hasPersonalKey, probeGarminPersonal, createFoodClient, configureSyncSchedule, getSyncStatus, getTrainingEvidence, getTrainingPlan, requireGarminCapability, resumeDeferredGarminJobs, runDueSync, updateAppSettings, type AppContext } from "@footon/app";
import { ACTIVITY_TYPES, checkFinalSurge, countCompletedActivities, getActivityDetail, getAthleteProfile, getCompletedActivities, getCompletedActivity, getLatestCompletedActivity, recordCompletedActivity, setAthleteProfile, summarizeTrainingRange, type AthleteProfileInput } from "@footon/blocks";
import { dailySummary, deleteEntry, logFood, updateEntry } from "@footon/fuel";
import { VITALS_METRICS, deleteManualObservation, getLatestObservation, getObservations, observationInputSchema, recordObservation, summarizeVitals, updateManualObservation } from "@footon/vitals";
import { FileTokenStore } from "@footon/garmin";
import { DEFAULT_ENRICH_LIMIT, MAX_ENRICH_LIMIT, SYNC_DATASETS, bindGarminAccount, enrichGarminActivities, getGarminBinding, getGarminEnrichment, recordProviderAuthenticated, requireGarminAccount, runGarminHistorySync, runGarminIncrementalSync, syncGarminMetrics } from "@footon/sync";
import { authenticateGarmin, loadGarmin, withGarminClaim } from "./garmin";
import { authenticatePersonal } from "./garmin-personal";
import { activeAthlete, resolveCliAthlete, saveAthleteId, savedAthleteId, type AthleteContext } from "./athlete-context";

export type Flags = Record<string, string | boolean | undefined>;
export type Prompt = (label: string, secret?: boolean) => Promise<string>;
export type Field = { name: string; description: string; required?: boolean; choices?: readonly string[]; boolean?: boolean; clearable?: boolean };
export type Command = {
  name: string;
  description: string;
  fields: Field[];
  run: (values: Flags, prompt?: Prompt, context?: (selected: AthleteContext) => void, progress?: (message: string) => void) => unknown;
  athlete?: "required" | "diagnostic";
  argument?: { name: string; description: string };
};
const field = (name: string, description: string, required = false, choices?: readonly string[]): Field => ({ name, description, required, choices });
const garminMethod = field("method", "Garmin authentication method", false, ["sso", "personal"]);
function requireSso(flags: Flags) {
  if (flags.method === "personal") throw new Error("Garmin Personal API sync is not enabled: account binding and import compatibility are unverified. Run garmin personal-check, or explicitly use --method sso.");
}
const confirm: Field = { name: "yes", description: "Confirm this irreversible change", boolean: true };
const dates = [field("from", "Start date (YYYY-MM-DD)", true), field("to", "End date (YYYY-MM-DD)", true)];
const entry = field("entry", "Record ID", true);
const metric = field("metric", "Metric", true, VITALS_METRICS);
const opts = {
  week: field("week-of", "A date in the week (YYYY-MM-DD)"), day: field("date", "Local date (YYYY-MM-DD)"), at: field("at", "Timestamp with timezone offset"),
  id: field("id", "Stable identifier (e.g. alex)", true), name: field("name", "Display name"), tz: field("timezone", "IANA timezone, e.g. America/Chicago"),
  atype: field("type", "Activity type", false, ACTIVITY_TYPES), fdc: field("fdc-id", "USDA food ID"), g: field("grams", "Quantity in grams"),
  sender: field("sender", "Trusted sender number (E.164)", true), note: field("note", "Note"),
};
const units: Field = { name: "units", description: "Distance units", choices: ["metric", "imperial"] };
const details: Field = { name: "details", description: "Show every record field", boolean: true };
export function value(flags: Flags, key: string): string | undefined { const v = flags[key]; return typeof v === "string" ? v : undefined; }
function need(flags: Flags, key: string) { const v = value(flags,key); if (!v?.trim()) throw new Error(`--${key} is required`); return v; }
function num(flags: Flags, key: string) {
  const v = value(flags,key);
  if (v === undefined) return undefined;
  if (!v.trim() || !Number.isFinite(Number(v))) throw new Error(`--${key} must be numeric`);
  return Number(v);
}
function integer(flags: Flags, key: string, min: number, max: number) {
  const n = num(flags,key);
  if (n === undefined || !Number.isInteger(n) || n < min || n > max) throw new Error(`--${key} must be an integer from ${min} to ${max}`);
  return n;
}
function date(v: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new Error("Use YYYY-MM-DD for dates");
  return Temporal.PlainDate.from(v).toString();
}
function today(athlete: Athlete) { return Temporal.Now.plainDateISO(athlete.timezone).toString(); }
function dateRange(flags: Flags) {
  const startDate = date(need(flags,"from")), endDate = date(need(flags,"to"));
  const diff = Temporal.PlainDate.from(startDate).until(endDate).days;
  if (diff < 0) throw new Error("Choose an ordered date range");
  return { startDate, endDate };
}
function timestamp(flags: Flags) {
  const at = value(flags,"at");
  return at === undefined ? undefined : Temporal.Instant.from(at).toString();
}
function yes(flags: Flags) { if (flags.yes !== true) throw new Error("Explicit --yes confirmation is required"); }
async function withDb<T>(write: boolean, work: (db: FootonDb) => T | Promise<T>): Promise<T> {
  const connection = (write ? openStorage : openStorageReadOnly)();
  try { return await work(connection.db); } finally { connection.close(); }
}
const appContext = (db: FootonDb): AppContext => ({ db, home: resolveFootonHome(), now: () => new Date() });
function cmd(name: string, description: string, fields: Field[], run: Command["run"]): Command { return { name, description, fields, run }; }
function scoped(name: string, description: string, fields: Field[], write: boolean | ((flags: Flags) => boolean), run: (db: FootonDb, user: Athlete, flags: Flags, prompt?: Prompt, progress?: (message: string) => void) => unknown): Command {
  return { ...cmd(name, description, fields, (flags, prompt, context, progress) => withDb(typeof write === "function" ? write(flags) : write, db => {
    const selected = resolveCliAthlete(db, value(flags, "athlete"))!;
    context?.(selected);
    return run(db, selected.athlete, flags, prompt, progress);
  })), athlete: "required" };
}

async function credential(env: string, label: string, prompt?: Prompt, secret = true) {
  const current = process.env[env];
  if (current?.trim()) return current;
  if (prompt) return prompt(label, secret);
  throw new Error(`Provide ${env} in the environment or use the interactive prompt`);
}
function localDoctor(flags: Flags, _prompt?: Prompt, context?: (selected: AthleteContext) => void) {
  const database = databaseHealth();
  const settings = loadSettings();
  const fdc = settings.fdcApiKey ? "configured_not_checked" : "not_configured";
  if (!database.ok) return { ok: false, database, integrations: { fdc } };
  return withDb(false, async db => {
    const athletes = listAthletes(db);
    const live = value(flags, "live");
    const resolution = live === "fdc" ? undefined : resolveCliAthlete(db, value(flags, "athlete"), live === "garmin" || live === "final-surge");
    if (resolution) context?.(resolution);
    const selected = resolution?.athlete;
    const garmin = selected ? (getGarminBinding(db, selected.id) ? "bound_not_checked" : "not_bound") : "select_athlete";
    const finalSurge = selected ? (finalSurgeCredentials(settings, selected.id) ? "configured_not_checked" : "not_configured") : "select_athlete";
    const ledger = selected ? getSyncFreshness(db, selected.id, "garmin", "activities", { startDate: Temporal.PlainDate.from(today(selected)).subtract({ days: 6 }).toString(), endDate: today(selected) }) : null;
    const enrichment = selected ? (() => {
      const progress = getGarminEnrichment(db, selected.id);
      return { enriched: countCompletedActivities(db, selected.id) - progress.backlog, ...progress };
    })() : null;
    const tokenPath = selected && garminTokenPath(selected.id);
    const tokenPresent = !!tokenPath && existsSync(tokenPath);
    if (live === "fdc") await createFoodClient(appContext(db), { required: true }).searchFoods("oats", 1);
    if (live === "garmin") {
      if (!selected || !tokenPath) throw new Error("Choose an athlete for Garmin diagnostics");
      const saved = await new FileTokenStore(tokenPath).load();
      if (!saved || saved.expires_at <= Date.now() / 1000 + 120) throw new Error("Garmin token is unavailable or expiring; run footon garmin sync to refresh it");
      await requireGarminAccount(db, selected.id, await loadGarmin(tokenPath, true));
    }
    if (live === "final-surge") {
      if (!selected) throw new Error("Choose an athlete for Final Surge diagnostics");
      await probeFinalSurge(db, selected);
    }
    return { ok: true, database, athleteCount: athletes.length, athlete: selected?.id ?? null, integrations: { fdc, garmin, finalSurge, tokenPresent, garminActivityCoverage: ledger, garminEnrichment: enrichment }, sync: getSyncStatus(appContext(db), selected ? { athleteId: selected.id } : {}).athletes, ...(live ? { providerCheck: { provider: live, status: "reachable" } } : {}) };
  });
}
function planInput(user: Athlete) {
  const auth = finalSurgeCredentials(loadSettings(), user.id);
  return { ...user, training: auth && { provider: "final-surge" as const, ...auth } };
}

const emptyProfile = { runningBackground: null, trainingPreferences: [], goals: [], personalRecords: [], targetRaces: [] } satisfies AthleteProfileInput;
function profile(db: FootonDb, user: Athlete): AthleteProfileInput {
  const row = getAthleteProfile(db, user.id);
  if (!row) return emptyProfile;
  const { runningBackground, trainingPreferences, goals, personalRecords, targetRaces } = row;
  return { runningBackground: runningBackground ?? null, trainingPreferences, goals, personalRecords, targetRaces };
}
function athleteView(db: FootonDb, user: Athlete) { return { ...user, ...profile(db, user) }; }
const listNames = { goal: ["training goal", "training goals"], pr: ["personal record", "personal records"], race: ["target race", "target races"] } as const;
function profileList<K extends "goals" | "personalRecords" | "targetRaces">(label: keyof typeof listNames, key: K, fields: Field[], make: (flags: Flags) => NonNullable<AthleteProfileInput[K]>[number]): Command[] {
  const [noun, plural] = listNames[label];
  return [
    scoped(`athlete ${label} list`, `List ${plural}`, [], false, (db, u) => (profile(db,u)[key] ?? []).map((item,index) => ({ index: index+1, ...item }))),
    scoped(`athlete ${label} add`, `Add a ${noun}`, fields, true, (db,u,f) => db.transaction(tx => { const p=profile(tx,u); return setAthleteProfile(tx,u.id,{ ...p,[key]:[...(p[key] ?? []),make(f)] }); })),
    scoped(`athlete ${label} remove`, `Remove a ${noun} by list index`, [field("index","Entry number",true),confirm], true, (db,u,f) => db.transaction(tx => {
      yes(f); const p=profile(tx,u); const list=p[key] ?? []; const pos=integer(f,"index",1,list.length)-1;
      return setAthleteProfile(tx,u.id,{ ...p,[key]:list.filter((_item,index) => index!==pos) });
    })),
  ];
}

async function probeFinalSurge(db: FootonDb, user: Athlete) { await checkFinalSurge(db, planInput(user)); }

export const commands: Command[] = [
  cmd("init", "Create or migrate the Footon database", [], () => { migrateStorage(); return { path: resolveDatabasePath(), status: "ready" }; }),
  cmd("db status", "Inspect SQLite and migration state", [], databaseHealth),
  cmd("db migrate", "Apply pending database migrations", [], () => { migrateStorage(); return databaseHealth(); }),
  { ...cmd("doctor", "Check local readiness and optional integrations", [field("live","Verify a provider over the network",false,["fdc","garmin","final-surge"])], localDoctor), athlete: "diagnostic" },
  cmd("athlete add", "Create an athlete", [opts.id,{...opts.name,required:true},{...opts.tz,required:true}], f => withDb(true, db => {
    const id = need(f, "id");
    if (existsSync(garminTokenPath(id)) || hasPersonalKey(garminTokenPath(id)) || finalSurgeCredentials(loadSettings(), id)) {
      throw new Error("Provider credentials already exist for this ID. Select a different ID or remove the leftover credentials before reusing it.");
    }
    return addAthlete(db, { id, name: need(f,"name"), timezone: need(f,"timezone") });
  })),
  cmd("athlete list", "List athletes", [], () => withDb(false,listAthletes)),
  {
    ...cmd("athlete use", "Save the active athlete for this CLI", [], f => withDb(false, db => {
      const active = selectAthlete(db, need(f, "id"));
      saveAthleteId(active.id);
      return { active };
    })),
    argument: { name: "id", description: "Athlete ID; omit to open the terminal picker" },
  },
  cmd("athlete current", "Show the saved active athlete", [], () => savedAthleteId() ? withDb(false, activeAthlete) : { active: null }),
  cmd("athlete clear", "Clear only the saved active athlete", [], () => { saveAthleteId(); return { active: null }; }),
  scoped("athlete show", "Show the athlete's complete profile", [], false, (db,u) => athleteView(db,u)),
  scoped("athlete edit", "Update the athlete's name, timezone, running background, and preferences", [opts.name,opts.tz,{ ...field("background", "Running background"), clearable: true },{ ...field("preferences", "Semicolon-separated preferences"), clearable: true }], true, (db,u,f) => db.transaction(tx => {
    const name=value(f,"name"), timezone=value(f,"timezone"), background=value(f,"background"), preferences=value(f,"preferences");
    if (name===undefined && timezone===undefined && background===undefined && preferences===undefined) throw new Error("Provide --name, --timezone, --background, or --preferences");
    const updated = name===undefined && timezone===undefined ? u : updateAthlete(tx,u.id,{ name:name??u.name,timezone:timezone??u.timezone });
    if (background!==undefined || preferences!==undefined) setAthleteProfile(tx,u.id,{ ...profile(tx,updated),
      ...(background!==undefined?{runningBackground:background||null}:{}), ...(preferences!==undefined?{trainingPreferences:preferences.split(";").map(s=>s.trim()).filter(Boolean)}:{}) });
    return athleteView(tx, updated);
  })),
  scoped("athlete remove", "Permanently remove an athlete and their data", [confirm], true, async (db,u,f) => withGarminClaim(db, u.id, async () => {
    yes(f);
    if (!removeAthlete(db, u.id)) return { removed: false };
    const cleanupFailed: string[] = [];
    if (value(f, "athlete") === undefined) {
      try { if (savedAthleteId() === u.id) saveAthleteId(); } catch { cleanupFailed.push("active athlete preference"); }
    }
    if (finalSurgeCredentials(loadSettings(), u.id)) {
      try { updateAppSettings(appContext(db), settings => {
        const finalSurge = { ...settings.finalSurge };
        delete finalSurge[u.id];
        return { ...settings, finalSurge };
      }); } catch { cleanupFailed.push("Final Surge credentials"); }
    }
    try { await new FileTokenStore(garminTokenPath(u.id)).clear(); } catch { cleanupFailed.push("Garmin token"); }
    try { clearPersonalKey(garminTokenPath(u.id)); } catch { cleanupFailed.push("Garmin Personal API key"); }
    return cleanupFailed.length ? { ok: false, removed: true, cleanupFailed } : { removed: true };
  })),
  scoped("identity list", "List trusted BlueBubbles sender mappings", [], false, (db,u) => listSenderMappings(db,u.id)),
  scoped("identity add", "Map a verified BlueBubbles sender", [opts.sender], true, (db,u,f) => addSenderMapping(db,u.id,need(f,"sender"))),
  scoped("identity remove", "Remove a BlueBubbles mapping", [opts.sender,confirm], true, (db,u,f) => { yes(f); return { removed:removeSenderMapping(db,u.id,need(f,"sender")) }; }),
  ...profileList("goal","goals",[field("description","Goal",true),field("target-date","Target date")],f=>({ description:need(f,"description"),targetDate:value(f,"target-date") })),
  ...profileList("pr","personalRecords",[field("event","Event",true),field("seconds","Time in seconds",true),field("on","Date achieved")],f=>({ event:need(f,"event"),durationSeconds:num(f,"seconds")!,achievedOn:value(f,"on") })),
  ...profileList("race","targetRaces",[ {...opts.name,required:true},field("event","Event",true),{...opts.day,required:true},field("goal-seconds","Goal time in seconds")],f=>({ name:need(f,"name"),event:need(f,"event"),date:date(need(f,"date")),goalTimeSeconds:num(f,"goal-seconds") })),
  scoped("training add", "Record a completed activity", [ {...opts.atype,required:true}, {...opts.at,required:true},field("duration","Elapsed seconds",true),field("moving","Moving seconds"),field("distance","Distance in metres"),opts.name,opts.note],true,(db,u,f)=>recordCompletedActivity(db,u.id,u.timezone,{
    activityType:need(f,"type") as typeof ACTIVITY_TYPES[number],startedAt:timestamp(f)!,durationSeconds:num(f,"duration")!,movingDurationSeconds:num(f,"moving"),distanceMeters:num(f,"distance"),name:value(f,"name"),note:value(f,"note"),
  })),
  scoped("training list", "List completed activities", [...dates,opts.atype,units,details,
    field("limit","Maximum records (default 100)"),{name:"all",description:"Return every activity in the range",boolean:true}],false,(db,u,f)=>{
    if (f.all === true && value(f,"limit") !== undefined) throw new Error("Choose --all or --limit, not both");
    const limit = f.all === true ? undefined : value(f,"limit") !== undefined ? integer(f,"limit",1,1_000_000) : 100;
    return getCompletedActivities(db,u.id,{...dateRange(f),activityType:value(f,"type") as typeof ACTIVITY_TYPES[number] | undefined},limit);
  }),
  scoped("training summary", "Summarize completed activities over a range", [...dates,opts.atype,units],false,(db,u,f)=>summarizeTrainingRange(db,u.id,{...dateRange(f),activityType:value(f,"type") as typeof ACTIVITY_TYPES[number] | undefined})),
  scoped("training detail", "Show one activity with Garmin laps, zones, and weather", [field("id","Activity ID (default: latest activity)"),units],false,(db,u,f)=>{
    const requested = value(f,"id");
    const activity = requested === undefined ? getLatestCompletedActivity(db,u.id) : getCompletedActivity(db,u.id,requested);
    if (!activity) throw new Error(requested === undefined ? "No completed activities yet" : `Unknown activity ${requested}`);
    return { activity, detail: getActivityDetail(db,u.id,activity.id) ?? null };
  }),
  scoped("training week", "Summarize weekly running", [opts.week],false,(db,u,f)=>{
    const { week, garmin } = getTrainingEvidence(appContext(db), u, f["week-of"] ? date(need(f,"week-of")) : undefined);
    return { ...week, garmin };
  }),
  scoped("training plan", "Get the Final Surge plan (may contact provider)", [opts.day,{name:"refresh",description:"Force a provider refresh",boolean:true}],true,(db,u,f)=>{
    if (f.refresh && f.date) throw new Error("Choose --date or --refresh, not both");
    return getTrainingPlan(appContext(db), u, f.refresh ? "refresh" : f.date ? { date: date(need(f,"date")) } : "week");
  }),
  cmd("food search", "Search FoodData Central", [field("query","Search term",true)], f=>createFoodClient({ home: resolveFootonHome() },{required:true}).searchFoods(need(f,"query"))),
  scoped("food log", "Log a food from FoodData Central", [{...opts.fdc,required:true},{...opts.g,required:true},opts.at],true,(db,u,f)=>logFood(db,createFoodClient(appContext(db),{required:true}),{userId:u.id,fdcId:integer(f,"fdc-id",1,Number.MAX_SAFE_INTEGER),quantityG:num(f,"grams")!,consumedAt:timestamp(f)})),
  scoped("food edit", "Correct a food log", [entry,opts.fdc,opts.g,opts.at],true,(db,u,f)=>updateEntry(db,f["fdc-id"]?createFoodClient(appContext(db),{required:false}):undefined,{userId:u.id,entryId:need(f,"entry"),fdcId:num(f,"fdc-id"),quantityG:num(f,"grams"),consumedAt:timestamp(f)})),
  scoped("food remove", "Remove a food log", [entry,confirm],true,(db,u,f)=>{yes(f);return deleteEntry(db,u.id,need(f,"entry"));}),
  scoped("food day", "Show daily food and nutrient totals", [opts.day],false,(db,u,f)=>dailySummary(db,u.id,u.timezone,date(value(f,"date")??today(u)))),
  scoped("vitals add", "Record a physiological observation", [metric,field("value","Measured value",true),field("unit","Unit",true,["kg","bpm","ms","minutes","score_0_10"]),opts.at,opts.note],true,(db,u,f)=>recordObservation(db,u.id,u.timezone,observationInputSchema.parse({metric:need(f,"metric"),value:num(f,"value"),unit:need(f,"unit"),observedAt:timestamp(f),note:value(f,"note")}))),
  scoped("vitals edit", "Correct a manual observation", [entry,field("value","Measured value"),opts.at,{ ...opts.note, clearable: true }],true,(db,u,f)=>{
    const amount=num(f,"value"), at=timestamp(f), note=value(f,"note");
    return updateManualObservation(db,u.id,need(f,"entry"),{...(amount===undefined?{}:{value:amount}),...(at===undefined?{}:{observedAt:at}),...(note===undefined?{}:{note:note||null})})??null;
  }),
  scoped("vitals remove", "Remove a manual observation", [entry,confirm],true,(db,u,f)=>{yes(f);return {removed:deleteManualObservation(db,u.id,need(f,"entry"))};}),
  scoped("vitals list", "List physiological observations", [...dates,{...metric,required:false}],false,(db,u,f)=>getObservations(db,u.id,{...dateRange(f),metric:value(f,"metric") as typeof VITALS_METRICS[number] | undefined})),
  scoped("vitals latest", "Get the latest observation for a metric", [metric],false,(db,u,f)=>getLatestObservation(db,u.id,need(f,"metric") as typeof VITALS_METRICS[number])??null),
  scoped("vitals summary", "Summarize physiological observations", dates,false,(db,u,f)=>summarizeVitals(db,u.id,dateRange(f))),
  cmd("provider fdc set", "Configure FoodData Central without printing the key", [], async(_f,p)=>{
    const key = await credential("FOOTON_FDC_API_KEY", "USDA API key", p);
    return withDb(true, db => { updateAppSettings(appContext(db), settings => ({ ...settings, fdcApiKey: key })); return { configured: true }; });
  }),
  cmd("provider fdc clear", "Remove FoodData Central credentials", [confirm], f=>{
    yes(f);
    return withDb(true, db => { updateAppSettings(appContext(db), settings => { const next = { ...settings }; delete next.fdcApiKey; return next; }); return { configured: false }; });
  }),
  scoped("provider final-surge set", "Configure Final Surge for an athlete", [],true, async(_db,u,_f,p)=>{
    const email=await credential("FOOTON_FINAL_SURGE_EMAIL","Final Surge email",p,false), password=await credential("FOOTON_FINAL_SURGE_PASSWORD","Final Surge password",p);
    updateAppSettings(appContext(_db), settings => ({ ...settings, finalSurge: { ...settings.finalSurge, [u.id]: { email, password } } }));
    return {configured:true};
  }),
  scoped("provider final-surge clear", "Remove this athlete's Final Surge credentials", [confirm],true,(_db,u,f)=>{
    yes(f);
    updateAppSettings(appContext(_db), settings => { const finalSurge = { ...settings.finalSurge }; delete finalSurge[u.id]; return { ...settings, finalSurge }; });
    return {configured:false};
  }),
  scoped("garmin auth", "Set up Garmin SSO or a Personal API key", [garminMethod, { name: "replace", description: "Replace only the selected method after validation", boolean: true }], true, async (db, u, f, p) => {
    const method = f.method === "personal" ? "personal" : "sso";
    return withGarminClaim(db, u.id, async () => {
      requireGarminCapability(appContext(db), u.id, method, "auth");
      const result = method === "personal"
        ? await authenticatePersonal(garminTokenPath(u.id), p, f.replace === true)
        : await authenticateGarmin(garminTokenPath(u.id),
          async () => ({ email: await credential("GARMIN_EMAIL", "Garmin email", p, false), password: await credential("GARMIN_PASSWORD", "Garmin password", p) }),
          { replace: f.replace === true, verify: getGarminBinding(db, u.id) ? g => requireGarminAccount(db, u.id, g) : undefined, askMfa: p ? () => p("Garmin verification code", true) : undefined },
        );
      if (result.status === "authenticated") {
        recordProviderAuthenticated(db, u.id, method, new Date());
        if (method === "sso") resumeDeferredGarminJobs(appContext(db), u.id);
      }
      return result;
    });
  }),
  scoped("garmin personal-check", "Probe Personal API reads without syncing", dates, false, (db,u,f) => {
    requireGarminCapability(appContext(db), u.id, "personal", "probe");
    return probeGarminPersonal(garminTokenPath(u.id), dateRange(f));
  }),
  scoped("garmin bind", "Verify and bind the saved Garmin SSO account", [garminMethod], true, async(db,u,f) => {
    requireSso(f);
    return withGarminClaim(db, u.id, async () => {
      requireGarminCapability(appContext(db), u.id, "sso", "bind");
      await bindGarminAccount(db, u, await loadGarmin(garminTokenPath(u.id), false));
      recordProviderAuthenticated(db, u.id, "sso", new Date());
      resumeDeferredGarminJobs(appContext(db), u.id);
      return { bound: true };
    });
  }),
  scoped("garmin backfill", "Import Garmin history in bounded windows", [garminMethod,
    { ...field("from", "Start date (YYYY-MM-DD)") }, { ...field("to", "End date (YYYY-MM-DD)") },
    { name: "all", description: "Import the complete Garmin history", boolean: true },
    { name: "dry-run", description: "Preview without local writes", boolean: true },
  ], f=>!f["dry-run"], async (db,u,f,_prompt,progress) => {
    requireSso(f);
    const all = f.all === true, from = value(f,"from"), to = value(f,"to");
    if (all && (from !== undefined || to !== undefined)) throw new Error("Choose --all or --from/--to, not both");
    if (!all && (from === undefined || to === undefined)) throw new Error("Provide --all or both --from and --to");
    const dryRun = f["dry-run"] === true, tokenPath = garminTokenPath(u.id);
    const work = async () => {
      requireGarminCapability(appContext(db), u.id, "sso", "history");
      const garmin = await loadGarmin(tokenPath, dryRun);
      return runGarminHistorySync({ db, user: u, garmin, dryRun, onProgress: progress, ...(all ? { all: true } : { range: dateRange(f) }) });
    };
    return dryRun ? work() : withGarminClaim(db, u.id, work);
  }),
  scoped("garmin enrich", "Fetch Garmin laps, zone times, and weather for unenriched activities", [garminMethod,
    { ...field("from","Start date (YYYY-MM-DD)") }, { ...field("to","End date (YYYY-MM-DD)") },
    field("limit","Maximum activities (default 25)"),
  ], true, async (db,u,f,_prompt,progress) => {
    requireSso(f);
    if ((value(f,"from") === undefined) !== (value(f,"to") === undefined)) throw new Error("Provide both --from and --to, or neither");
    const range = value(f,"from") === undefined ? undefined : dateRange(f), tokenPath = garminTokenPath(u.id);
    return withGarminClaim(db, u.id, async () => {
      requireGarminCapability(appContext(db), u.id, "sso", "enrichment");
      const garmin = await loadGarmin(tokenPath, false);
      return enrichGarminActivities({ db, user: u, garmin, limit: value(f,"limit") === undefined ? DEFAULT_ENRICH_LIMIT : integer(f,"limit",1,MAX_ENRICH_LIMIT), ...(range ? { range } : {}), onProgress: progress });
    });
  }),
  scoped("garmin metrics", "Import Garmin VO2 max and training readiness", [garminMethod, field("days","Lookback days (default 7)")], true, async (db,u,f,_prompt,progress) => {
    requireSso(f);
    return withGarminClaim(db, u.id, async () => {
      requireGarminCapability(appContext(db), u.id, "sso", "metrics");
      const garmin = await loadGarmin(garminTokenPath(u.id), false);
      return syncGarminMetrics({ db, user: u, garmin, days: value(f,"days") === undefined ? 7 : integer(f,"days",1,3650), onProgress: progress });
    });
  }),
  scoped("garmin sync", "Run incremental Garmin sync and enrich new activities", [garminMethod,
    field("days","Recent lookback days"),
    field("enrich-limit","Activities to enrich per run (default 25)"),
    {name:"no-enrich",description:"Skip activity detail enrichment",boolean:true},
    {name:"dry-run",description:"Preview without local writes",boolean:true},
  ],f=>!f["dry-run"],async(db,u,f,_prompt,progress)=>{
    requireSso(f);
    const dryRun = f["dry-run"] === true, tokenPath = garminTokenPath(u.id);
    const work = async () => {
      requireGarminCapability(appContext(db), u.id, "sso", "incremental");
      const garmin = await loadGarmin(tokenPath, dryRun);
      const report = await runGarminIncrementalSync({ db, user: u, lookbackDays: f.days ? integer(f,"days",1,3660) : undefined, garmin, dryRun });
      if (report.stop || dryRun || f["no-enrich"] === true) return report;
      requireGarminCapability(appContext(db), u.id, "sso", "enrichment");
      const limit = value(f,"enrich-limit") === undefined ? DEFAULT_ENRICH_LIMIT : integer(f,"enrich-limit",1,MAX_ENRICH_LIMIT);
      const enrichment = await enrichGarminActivities({ db, user: u, garmin, limit, onProgress: progress });
      return { ...report, enrichment };
    };
    return dryRun ? work() : withGarminClaim(db, u.id, work);
  }),
  cmd("sync status", "Show offline operation, schedule, coverage, and backlog status", [field("athlete", "Filter to one athlete")], flags =>
    withDb(false, db => getSyncStatus(appContext(db), { athleteId: value(flags, "athlete") }))),
  scoped("sync recover-claim", "Release a Garmin claim only when its owner PID is dead", [], true, (db, athlete) => {
    const status = recoverDeadGarminClaim(db, athlete.id);
    if (status === "owner_alive_or_unverifiable") throw new Error("Garmin claim PID is live or unverifiable; no claim was released");
    return { recovered: status === "released", status };
  }),
  scoped("sync configure", "Opt an athlete into recurring Garmin work", [
    field("incremental-minutes", "Minutes between recent imports (0 disables)"),
    field("enrichment-minutes", "Minutes between detail enrichment runs (0 disables)"),
    field("metrics-minutes", "Minutes between Garmin metrics imports (0 disables)"),
    { name: "all", description: "Queue finite Garmin history discovery", boolean: true },
    field("from", "History start date (YYYY-MM-DD)"), field("to", "History end date (YYYY-MM-DD)"),
  ], true, (db, athlete, flags) => {
    const all = flags.all === true, from = value(flags, "from"), to = value(flags, "to");
    if (all && (from !== undefined || to !== undefined)) throw new Error("Choose --all or --from/--to, not both");
    if ((from === undefined) !== (to === undefined)) throw new Error("Provide both --from and --to for history");
    const history = all ? "all" : from !== undefined ? { startDate: date(from), endDate: date(to!) } : undefined;
    return configureSyncSchedule(appContext(db), athlete.id, {
      incrementalMinutes: flags["incremental-minutes"] === undefined ? undefined : integer(flags, "incremental-minutes", 0, 10_080),
      enrichmentMinutes: flags["enrichment-minutes"] === undefined ? undefined : integer(flags, "enrichment-minutes", 0, 10_080),
      metricsMinutes: flags["metrics-minutes"] === undefined ? undefined : integer(flags, "metrics-minutes", 0, 10_080),
      ...(history ? { history } : {}),
    });
  }),
  cmd("sync run-due", "Run a bounded batch of due Garmin work", [], (_flags, _prompt, _context, progress) =>
    withDb(true, db => runDueSync(appContext(db), {
      onProgress: progress,
      openClient: (athlete: Athlete) => loadGarmin(garminTokenPath(athlete.id), false),
    }))),
  scoped("garmin coverage", "Inspect sync coverage without contacting Garmin", dates,false,(db,u,f)=>Object.fromEntries(SYNC_DATASETS.map(d=>[d,getSyncFreshness(db,u.id,"garmin",d,dateRange(f))]))),
];
