import { GarminPersonal } from "@footon/garmin";
import { GARMIN_PERSONAL_KEY_SETTINGS, clearPersonalKey, hasPersonalKey, probeGarminPersonal, readPersonalKey, savePersonalKey } from "@footon/app";
import type { Prompt } from "./commands";

export { clearPersonalKey, hasPersonalKey };

export async function authenticatePersonal(ssoPath: string, ask: Prompt | undefined, replace: boolean) {
  if (!replace && readPersonalKey(ssoPath) !== undefined) return { status: "saved_key_exists", method: "personal" };
  if (!ask) throw new Error(`Garmin Personal API setup requires a hidden terminal prompt. Create a key at ${GARMIN_PERSONAL_KEY_SETTINGS}`);
  const key = (await ask(`Create a key in Garmin Connect: ${GARMIN_PERSONAL_KEY_SETTINGS}\nGarmin Personal API key`, true)).trim();
  await new GarminPersonal({ apiKey: key }).authenticate();
  savePersonalKey(ssoPath, key);
  return { status: "authenticated", method: "personal", syncEnabled: false };
}

export const checkPersonal = probeGarminPersonal;
