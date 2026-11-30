import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { getAthlete, listAthletes, resolveDatabasePath, resolveFootonHome, selectAthlete, type Athlete, type FootonDb } from "@footon/storage";

function preferencePath() {
  const database = createHash("sha256").update(resolveDatabasePath()).digest("hex");
  return join(resolveFootonHome(), "cli", `${database}.active-athlete`);
}

export function savedAthleteId(): string | undefined {
  try { return readFileSync(preferencePath(), "utf8").trim() || undefined; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function saveAthleteId(id?: string) {
  const path = preferencePath();
  if (id === undefined) { rmSync(path, { force: true }); return; }
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  const temp = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(temp, `${id}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

export function activeAthlete(db: FootonDb) {
  const id = savedAthleteId();
  const active = id ? getAthlete(db, id) ?? null : null;
  return id && !active ? { active, staleId: id } : { active };
}

export type AthleteContext = { athlete: Athlete; source: "active" | "override" | "automatic"; staleId?: string };

export function resolveCliAthlete(db: FootonDb, override?: string, required = true): AthleteContext | undefined {
  if (override !== undefined) return { athlete: selectAthlete(db, override), source: "override" };
  const preference = activeAthlete(db);
  if (preference.active) return { athlete: preference.active, source: "active" };
  const athletes = listAthletes(db);
  if (athletes.length === 1) return { athlete: athletes[0], source: "automatic", staleId: preference.staleId };
  if (!required) return undefined;
  const stale = preference.staleId ? `Saved athlete ${preference.staleId} no longer exists. ` : "";
  const next = athletes.length ? "Multiple athletes; run footon athlete use ID or specify --athlete ID." : "No athletes. Run footon athlete add.";
  throw new Error(stale + next);
}
