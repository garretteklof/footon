import { existsSync } from "node:fs";
import { addAthlete, addSenderMapping, databaseHealth, finalSurgeCredentials, garminTokenPath, getSyncFreshness, listAthletes, listSenderMappings, loadSettings, migrateStorage, openStorage, openStorageReadOnly, recoverDeadGarminClaim, removeAthlete, removeSenderMapping, resolveFootonHome, selectAthlete, updateAthlete, type Athlete, type FootonDb } from "@footon/storage";
import { analyzeWorkout, authenticateGarminIntegration, bindGarmin, checkGarminIntegration, checkGarminPersonal, clearPersonalKey, compareWorkouts, configureSyncSchedule, createFoodClient, findSimilarWorkouts, garminCapabilities, GARMIN_PERSONAL_KEY_SETTINGS, getSyncStatus, getTrainingEvidence, getTrainingPlan, getTrainingTrends, hasPersonalKey, runDueSync, runGarminSync, updateAppSettings, withGarminClaim, type AppContext } from "@footon/app";
import { ACTIVITY_TYPES, checkFinalSurge, countCompletedActivities, getActivityDetail, getAthleteProfile, getCompletedActivities, getCompletedActivity, getLatestCompletedActivity, recordCompletedActivity, setAthleteProfile, summarizeTrainingRange, type AthleteProfileInput } from "@footon/blocks";
import { dailySummary, deleteEntry, logFood, updateEntry } from "@footon/fuel";
import { VITALS_METRICS, deleteManualObservation, getLatestObservation, getObservations, observationInputSchema, recordObservation, summarizeVitals, updateManualObservation } from "@footon/vitals";
import { MAX_ENRICH_LIMIT, SYNC_DATASETS, getGarminBinding, getGarminEnrichment } from "@footon/sync";
import { FileTokenStore } from "@footon/garmin";
import { readMfaCode } from "./garmin";
import { activeAthlete, resolveCliAthlete, saveAthleteId, savedAthleteId, type AthleteContext } from "./athlete-context";

export type Flags = Record<string, string | boolean | undefined>;
export type Prompt = (label: string, secret?: boolean) => Promise<string>;
export type Field = { name: string; description: string; required?: boolean; choices?: readonly string[]; boolean?: boolean; clearable?: boolean };
export type Command = {
  name: string;
  description: string;
  fields: Field[];
  run: (values: Flags, prompt?: Prompt, context?: (selected: AthleteContext) => void, progress?: (message: string) => void) => unknown;
  athlete?: "required";
  argument?: { name: string; description: string };
};
const field = (name: string, description: string, required = false, choices?: readonly string[]): Field => ({ name, description, required, choices });
const garminMethod = field("method", "Garmin authentication method", false, ["sso", "personal"]);
const method = (flags: Flags) => flags.method === "personal" ? "personal" as const : "sso" as const;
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
function activityId(flags: Flags, key: string) {
  const id = need(flags, key);
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) throw new Error(`--${key} must be a UUID`);
  return id;
}
function withoutUserId<T extends { userId: string }>(value: T): Omit<T, "userId"> {
  const { userId: _userId, ...rest } = value;
  return rest;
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
function optionalRange(flags: Flags) {
  if ((flags.from === undefined) !== (flags.to === undefined)) throw new Error("Provide both --from and --to, or neither");
  return flags.from === undefined ? undefined : dateRange(flags);
}
function historyRange(flags: Flags, required = false): { all?: true; range?: ReturnType<typeof dateRange> } {
  if (flags.all === true) {
    if (flags.from !== undefined || flags.to !== undefined) throw new Error("Choose --all or --from/--to, not both");
    return { all: true };
  }
  if (required && (flags.from === undefined || flags.to === undefined)) throw new Error("Provide --all or both --from and --to");
  return { range: optionalRange(flags) };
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
    const resolution = resolveCliAthlete(db, value(flags, "athlete"), false);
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
    return { ok: true, database, athleteCount: athletes.length, athlete: selected?.id ?? null, integrations: { fdc, garmin, finalSurge, tokenPresent, garminActivityCoverage: ledger, garminEnrichment: enrichment }, sync: getSyncStatus(appContext(db), selected ? { athleteId: selected.id } : {}).athletes };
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
const listNames = { goal: ["training goal", "training goals"], record: ["personal record", "personal records"], race: ["target race", "target races"] } as const;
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
  scoped("athlete identity list", "List trusted BlueBubbles sender mappings", [], false, (db,u) => listSenderMappings(db,u.id)),
  scoped("athlete identity add", "Map a verified BlueBubbles sender", [opts.sender], true, (db,u,f) => addSenderMapping(db,u.id,need(f,"sender"))),
  scoped("athlete identity remove", "Remove a BlueBubbles mapping", [opts.sender,confirm], true, (db,u,f) => { yes(f); return { removed:removeSenderMapping(db,u.id,need(f,"sender")) }; }),
  ...profileList("goal","goals",[field("description","Goal",true),field("target-date","Target date")],f=>({ description:need(f,"description"),targetDate:value(f,"target-date") })),
  ...profileList("record","personalRecords",[field("event","Event",true),field("seconds","Time in seconds",true),field("on","Date achieved")],f=>({ event:need(f,"event"),durationSeconds:num(f,"seconds")!,achievedOn:value(f,"on") })),
  ...profileList("race","targetRaces",[ {...opts.name,required:true},field("event","Event",true),{...opts.day,required:true},field("goal-seconds","Goal time in seconds")],f=>({ name:need(f,"name"),event:need(f,"event"),date:date(need(f,"date")),goalTimeSeconds:num(f,"goal-seconds") })),
  scoped("training add", "Record a completed activity", [ {...opts.atype,required:true}, {...opts.at,required:true},field("duration","Elapsed seconds",true),field("moving","Moving seconds"),field("distance","Distance in metres"),opts.name,opts.note],true,(db,u,f)=>recordCompletedActivity(db,u.id,u.timezone,{
    activityType:need(f,"type") as typeof ACTIVITY_TYPES[number],startedAt:timestamp(f)!,durationSeconds:num(f,"duration")!,movingDurationSeconds:num(f,"moving"),distanceMeters:num(f,"distance"),name:value(f,"name"),note:value(f,"note"),
  })),
  scoped("training list", "List completed activities", [...dates,opts.atype,units,details,
    field("limit","Maximum records (default 100)"),{name:"all",description:"Return every activity in the range",boolean:true}],false,(db,u,f)=>{
    if (f.all === true && value(f,"limit") !== undefined) throw new Error("Choose --all or --limit, not both");
    const limit = f.all === true ? undefined : value(f,"limit") !== undefined ? integer(f,"limit",1,1_000_000) : 100;
    return getCompletedActivities(db,u.id,{...dateRange(f),activityType:value(f,"type") as typeof ACTIVITY_TYPES[number] | undefined},limit).map(withoutUserId);
  }),
  scoped("training summary", "Summarize completed activities over a range", [...dates,opts.atype,units],false,(db,u,f)=>summarizeTrainingRange(db,u.id,{...dateRange(f),activityType:value(f,"type") as typeof ACTIVITY_TYPES[number] | undefined})),
  scoped("training trends", "Review logged running volume, query coverage, intensity schemes, and available physiology", [field("from", "Start date (YYYY-MM-DD)"),field("to", "End date (YYYY-MM-DD)"),field("bucket", "Bucket interval", false, ["week", "month"]),units],false,(db,u,f)=>getTrainingTrends(appContext(db),u,{...optionalRange(f),bucket:value(f,"bucket") as "week"|"month"|undefined})),
  scoped("training analyze", "Analyze one stored run's split structure and available context", [field("id", "Activity UUID"),units],false,(db,u,f)=>{
    const id = value(f,"id");
    return analyzeWorkout(appContext(db),u,id === undefined ? {} : { activityId:activityId(f,"id") });
  }),
  scoped("training similar", "Find prior runs similar to a stored run", [field("id", "Target activity UUID", true),field("limit", "Maximum matches (default 5, max 20)"),units],false,(db,u,f)=>findSimilarWorkouts(appContext(db),u,{activityId:activityId(f,"id"),limit:value(f,"limit") === undefined ? undefined : integer(f,"limit",1,20)})),
  scoped("training compare", "Compare two stored runs using signed differences and comparability context", [field("id", "Target activity UUID", true),field("against", "Reference activity UUID", true),units],false,(db,u,f)=>compareWorkouts(appContext(db),u,{activityId:activityId(f,"id"),againstId:activityId(f,"against")})),
  scoped("training detail", "Show one activity with Garmin laps, zones, and weather", [field("id","Activity ID (default: latest activity)"),units],false,(db,u,f)=>{
    const requested = value(f,"id");
    const activity = requested === undefined ? getLatestCompletedActivity(db,u.id) : getCompletedActivity(db,u.id,requested);
    return activity ? { activity: withoutUserId(activity), detail: getActivityDetail(db,u.id,activity.id) ?? null } : null;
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
  scoped("vitals list", "List physiological observations", [...dates,{...metric,required:false}],false,(db,u,f)=>getObservations(db,u.id,{...dateRange(f),metric:value(f,"metric") as typeof VITALS_METRICS[number] | undefined}).map(withoutUserId)),
  scoped("vitals latest", "Get the latest observation for a metric", [metric],false,(db,u,f)=>{const observation=getLatestObservation(db,u.id,need(f,"metric") as typeof VITALS_METRICS[number]);return observation?withoutUserId(observation):null;}),
  scoped("vitals summary", "Summarize physiological observations", dates,false,(db,u,f)=>summarizeVitals(db,u.id,dateRange(f))),
  cmd("integrations fdc check", "Check FoodData Central access online", [], async () => {
    await createFoodClient({ home: resolveFootonHome() }, { required: true }).searchFoods("oats", 1);
    return { providerCheck: { provider: "fdc", status: "reachable" } };
  }),
  scoped("integrations final-surge check", "Check this athlete's Final Surge access online", [], false, async (db, user) => {
    await probeFinalSurge(db, user);
    return { providerCheck: { provider: "final-surge", status: "reachable" } };
  }),
  scoped("integrations garmin check", "Verify the saved SSO account online without refreshing credentials", [], true, async (db, user) => {
    await checkGarminIntegration(appContext(db), user);
    return { providerCheck: { provider: "garmin", status: "reachable" } };
  }),
  scoped("integrations garmin capabilities", "Show supported operations and saved account state offline", [], false, (db, user) => garminCapabilities(appContext(db), user.id)),
  cmd("integrations fdc set", "Configure FoodData Central without printing the key", [], async(_f,p)=>{
    const key = await credential("FOOTON_FDC_API_KEY", "USDA API key", p);
    return withDb(true, db => { updateAppSettings(appContext(db), settings => ({ ...settings, fdcApiKey: key })); return { configured: true }; });
  }),
  cmd("integrations fdc clear", "Remove FoodData Central credentials", [confirm], f=>{
    yes(f);
    return withDb(true, db => { updateAppSettings(appContext(db), settings => { const next = { ...settings }; delete next.fdcApiKey; return next; }); return { configured: false }; });
  }),
  scoped("integrations final-surge set", "Configure Final Surge for an athlete", [],true, async(_db,u,_f,p)=>{
    const email=await credential("FOOTON_FINAL_SURGE_EMAIL","Final Surge email",p,false), password=await credential("FOOTON_FINAL_SURGE_PASSWORD","Final Surge password",p);
    updateAppSettings(appContext(_db), settings => ({ ...settings, finalSurge: { ...settings.finalSurge, [u.id]: { email, password } } }));
    return {configured:true};
  }),
  scoped("integrations final-surge clear", "Remove this athlete's Final Surge credentials", [confirm],true,(_db,u,f)=>{
    yes(f);
    updateAppSettings(appContext(_db), settings => { const finalSurge = { ...settings.finalSurge }; delete finalSurge[u.id]; return { ...settings, finalSurge }; });
    return {configured:false};
  }),
  scoped("integrations garmin auth", "Set up Garmin SSO or a Personal API key", [garminMethod, { name: "replace", description: "Replace only the selected method after validation", boolean: true }], true,
    (db, user, flags, prompt) => authenticateGarminIntegration(appContext(db), user, method(flags), {
      replace: flags.replace === true,
      credentials: async () => ({ email: await credential("GARMIN_EMAIL", "Garmin email", prompt, false), password: await credential("GARMIN_PASSWORD", "Garmin password", prompt) }),
      askMfa: prompt ? () => prompt("Garmin verification code", true) : () => readMfaCode(),
      personalKey: prompt ? () => prompt(`Create a key in Garmin Connect: ${GARMIN_PERSONAL_KEY_SETTINGS}\nGarmin Personal API key`, true) : undefined,
    })),
  scoped("integrations garmin bind", "Bind the saved Garmin SSO account to this athlete", [], true,
    (db, user) => bindGarmin(appContext(db), user)),
  scoped("integrations garmin probe", "Probe Personal API reads without importing data", dates, false,
    (db, user, flags) => checkGarminPersonal(appContext(db), user, dateRange(flags))),
  scoped("sync import", "Import recent Garmin data and enrich activity details", [garminMethod,
    field("days", "Recent lookback days"),
    { name: "dry-run", description: "Preview without local writes", boolean: true },
    { name: "no-enrich", description: "Skip activity detail enrichment", boolean: true },
    field("enrich-limit", "Activities to enrich per run (default 25)"),
  ], f => !f["dry-run"], (db, user, flags, _prompt, progress) => runGarminSync(appContext(db), user, {
    kind: "incremental", method: method(flags), dryRun: flags["dry-run"] === true,
    lookbackDays: flags.days === undefined ? undefined : integer(flags, "days", 1, 3660),
    enrichLimit: flags["no-enrich"] ? null : flags["enrich-limit"] === undefined ? undefined : integer(flags, "enrich-limit", 1, MAX_ENRICH_LIMIT),
  }, progress)),
  scoped("sync backfill", "Import Garmin history in bounded windows", [garminMethod,
    { name: "all", description: "Import all available Garmin history", boolean: true },
    field("from", "Start date (YYYY-MM-DD)"), field("to", "End date (YYYY-MM-DD)"),
    { name: "dry-run", description: "Preview without local writes", boolean: true },
  ], f => !f["dry-run"], (db, user, flags, _prompt, progress) => runGarminSync(appContext(db), user, {
    kind: "history", method: method(flags), dryRun: flags["dry-run"] === true,
    ...historyRange(flags, true),
  }, progress)),
  scoped("sync enrich", "Fetch laps, zone times, and weather for activities missing detail", [garminMethod,
    field("from", "Start date (YYYY-MM-DD)"), field("to", "End date (YYYY-MM-DD)"),
    field("limit", "Maximum activities (default 25)"),
  ], true, (db, user, flags, _prompt, progress) => runGarminSync(appContext(db), user, {
    kind: "enrichment", method: method(flags), range: optionalRange(flags),
    limit: flags.limit === undefined ? undefined : integer(flags, "limit", 1, MAX_ENRICH_LIMIT),
  }, progress)),
  scoped("sync metrics", "Import Garmin VO2 max and training readiness", [garminMethod, field("days", "Lookback days (default 7)")], true,
    (db, user, flags, _prompt, progress) => runGarminSync(appContext(db), user, {
      kind: "metrics", method: method(flags), days: flags.days === undefined ? undefined : integer(flags, "days", 1, 3650),
    }, progress)),
  cmd("sync status", "Show offline operation, schedule, coverage, and backlog status", [field("athlete", "Filter to one athlete")], flags =>
    withDb(false, db => getSyncStatus(appContext(db), { athleteId: value(flags, "athlete") }))),
  scoped("sync recover-claim", "Release a Garmin claim only when its owner PID is dead", [], true, (db, athlete) => {
    const status = recoverDeadGarminClaim(db, athlete.id);
    if (status === "owner_alive_or_unverifiable") throw new Error("Garmin claim PID is live or unverifiable; no claim was released");
    return { recovered: status === "released", status };
  }),
  scoped("sync schedule", "Set recurring work or queue a history backfill", [
    field("incremental-minutes", "Minutes between recent imports (0 disables)"),
    field("enrichment-minutes", "Minutes between detail enrichment runs (0 disables)"),
    field("metrics-minutes", "Minutes between Garmin metrics imports (0 disables)"),
    { name: "all", description: "Queue finite Garmin history discovery", boolean: true },
    field("from", "History start date (YYYY-MM-DD)"), field("to", "History end date (YYYY-MM-DD)"),
  ], true, (db, athlete, flags) => {
    const spec = historyRange(flags);
    const history = spec.all ? "all" : spec.range;
    return configureSyncSchedule(appContext(db), athlete.id, {
      incrementalMinutes: flags["incremental-minutes"] === undefined ? undefined : integer(flags, "incremental-minutes", 0, 10_080),
      enrichmentMinutes: flags["enrichment-minutes"] === undefined ? undefined : integer(flags, "enrichment-minutes", 0, 10_080),
      metricsMinutes: flags["metrics-minutes"] === undefined ? undefined : integer(flags, "metrics-minutes", 0, 10_080),
      ...(history ? { history } : {}),
    });
  }),
  cmd("sync run-due", "Run scheduled work that is due across athletes", [], (_flags, _prompt, _context, progress) =>
    withDb(true, db => runDueSync(appContext(db), {
      onProgress: progress,
    }))),
  scoped("sync coverage", "Inspect sync coverage without contacting Garmin", dates,false,(db,u,f)=>Object.fromEntries(SYNC_DATASETS.map(d=>[d,getSyncFreshness(db,u.id,"garmin",d,dateRange(f))]))),
  cmd("system init", "Create the local database for a new installation", [], () => {
    const state = databaseHealth();
    if (state.status === "not_initialized") migrateStorage();
    else if (state.status === "migrations_pending") throw new Error("Database already exists; back it up and run footon system migrate");
    else if (!state.ok) throw new Error("Database needs attention; run footon system doctor");
    return { path: state.path, status: "ready" };
  }),
  cmd("system doctor", "Check the database and integration readiness offline", [field("athlete", "Show readiness for one athlete")], localDoctor),
  cmd("system migrate", "Apply pending migrations to an existing database", [], () => {
    const state = databaseHealth();
    if (state.status === "not_initialized") throw new Error("No database to migrate; run footon system init");
    if (state.status === "invalid") throw new Error("Database needs attention; run footon system doctor");
    if (state.ok) return state;
    migrateStorage();
    return databaseHealth();
  }),
];
