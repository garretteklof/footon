import { and, asc, eq } from "drizzle-orm";
import type { FootonDb } from "./client";
import { identities, users } from "./schema";
import { athleteIdPattern } from "./settings";

export type Athlete = { id: string; name: string; timezone: string };
const fields = { id: users.id, name: users.displayName, timezone: users.timezone };
function athlete(row: { id: string | null; name: string | null; timezone: string }): Athlete {
  if (!row.id) throw new Error("Invalid stored athlete ID");
  return { id: row.id, name: row.name ?? row.id, timezone: row.timezone };
}
export function listAthletes(db: FootonDb) {
  return db.select(fields).from(users).orderBy(asc(users.id)).all().map(athlete);
}
export function getAthlete(db: FootonDb, id: string): Athlete | undefined {
  const row = db.select(fields).from(users).where(eq(users.id, id)).get();
  return row && athlete(row);
}
export function selectAthlete(db: FootonDb, id?: string): Athlete {
  if (id !== undefined) {
    const selected = getAthlete(db, id);
    if (!selected) throw new Error("Athlete not found");
    return selected;
  }
  const all = listAthletes(db);
  if (!all.length) throw new Error("No athletes. Run footon athlete add.");
  if (all.length > 1) throw new Error("Multiple athletes; specify --athlete ID");
  return all[0];
}
function validate({ id, name, timezone }: Athlete): Athlete {
  if (!athleteIdPattern.test(id)) throw new Error("Athlete ID must start with a lowercase letter and use lowercase letters, digits, _ or -");
  if (!name.trim() || name.trim().length > 200) throw new Error("Athlete name must contain 1–200 characters");
  if (/^[+-]/.test(timezone)) throw new Error("Use an IANA timezone");
  try { new Intl.DateTimeFormat("en", { timeZone: timezone }); } catch { throw new Error("Use an IANA timezone"); }
  return { id, name: name.trim(), timezone };
}
export function addAthlete(db: FootonDb, input: Athlete) {
  const value = validate(input);
  const result = db.insert(users).values({ id: value.id, displayName: value.name, timezone: value.timezone, createdAt: new Date().toISOString() }).onConflictDoNothing().returning({ id: users.id }).get();
  if (!result) throw new Error("Athlete ID already exists");
  return value;
}
export function updateAthlete(db: FootonDb, id: string, input: Partial<Omit<Athlete, "id">>) {
  const value = validate({ ...selectAthlete(db, id), ...input, id });
  db.update(users).set({ displayName: value.name, timezone: value.timezone }).where(eq(users.id, id)).run();
  return value;
}
export function removeAthlete(db: FootonDb, id: string) {
  return !!db.delete(users).where(eq(users.id, id)).returning({ id: users.id }).get();
}

function normalizePhone(value: string): string {
  const compact = value.trim().replace(/[\s().-]/g, "").replace(/^00/, "+");
  const number = compact.startsWith("+")
    ? compact
    : /^\d{10}$/.test(compact)
      ? `+1${compact}`
      : /^1\d{10}$/.test(compact)
        ? `+${compact}`
        : "";

  if (!/^\+[1-9]\d{6,14}$/.test(number)) {
    throw new Error("Phone numbers must be E.164, or 10/11-digit US numbers");
  }
  return number;
}

const bluebubbles = "bluebubbles";
export function findSenderAthlete(db: FootonDb, sender: string): Athlete | undefined {
  const row = db.select({ userId: identities.userId }).from(identities).where(and(eq(identities.platform, bluebubbles), eq(identities.externalId, normalizePhone(sender)))).get();
  return row && getAthlete(db, row.userId);
}
export function addSenderMapping(db: FootonDb, userId: string, sender: string) {
  const normalized = normalizePhone(sender);
  selectAthlete(db, userId);
  db.insert(identities).values({ userId, platform: bluebubbles, externalId: normalized }).onConflictDoNothing().run();
  if (findSenderAthlete(db, normalized)?.id !== userId) throw new Error("Sender is already mapped to a different athlete");
  return { userId, sender: normalized };
}
export function listSenderMappings(db: FootonDb, userId: string) {
  return db.select({ sender: identities.externalId }).from(identities).where(and(eq(identities.platform, bluebubbles), eq(identities.userId, userId))).orderBy(asc(identities.externalId)).all();
}
export function removeSenderMapping(db: FootonDb, userId: string, sender: string) {
  return db.delete(identities).where(and(eq(identities.platform, bluebubbles), eq(identities.userId, userId), eq(identities.externalId, normalizePhone(sender)))).returning({ id: identities.externalId }).all().length === 1;
}
