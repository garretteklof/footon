import { closeSync, mkdirSync, openSync, readFileSync, readSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin, stderr } from "node:process";
import type { Readable, Writable } from "node:stream";
import { Garmin, FileTokenStore, GarminLoginError, MemoryTokenStore } from "@footon/garmin";

type MfaInput = Readable & { isTTY?: boolean };

function holder(lockPath: string): { alive: boolean; pid?: number } {
  try {
    const { pid } = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: unknown };
    if (typeof pid !== "number") return { alive: false };
    try { process.kill(pid, 0); return { alive: true, pid }; }
    catch (error) { return { alive: (error as NodeJS.ErrnoException).code === "EPERM", pid }; }
  } catch {
    // A partial write is only worth waiting on while it is fresh.
    try { return { alive: Date.now() - statSync(lockPath).mtimeMs < 60_000 }; } catch { return { alive: false }; }
  }
}

/**
 * One Garmin job per athlete: overlapping timer and manual runs would double
 * provider traffic and interleave token refreshes. Stale locks from a dead
 * process are reclaimed.
 */
export async function withGarminLock<T>(tokenPath: string, work: () => Promise<T>): Promise<T> {
  const directory = dirname(tokenPath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const lockPath = join(directory, "sync.lock");
  for (let attempt = 0; ; attempt++) {
    try {
      const fd = openSync(lockPath, "wx");
      try { writeSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() })); } finally { closeSync(fd); }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 1) throw error;
      const current = holder(lockPath);
      if (current.alive) throw new Error(`Another Footon Garmin command is running for this athlete${current.pid ? ` (pid ${current.pid})` : ""}; retry when it finishes`);
      rmSync(lockPath, { force: true });
    }
  }
  try { return await work(); } finally { rmSync(lockPath, { force: true }); }
}

function readFromControllingTerminal(output: Writable): string {
  const fd = openSync("/dev/tty", "r");
  try {
    output.write("Garmin verification code: ");
    const byte = Buffer.alloc(1);
    let code = "";
    while (true) {
      if (readSync(fd, byte, 0, 1, null) === 0) {
        throw new Error("Garmin terminal input closed before a verification code was entered");
      }
      if (byte[0] === 10 || byte[0] === 13) break;
      code += byte.toString("utf8", 0, 1);
    }
    return code.trim();
  } finally {
    closeSync(fd);
  }
}

export async function readMfaCode(
  input: MfaInput = stdin,
  output: Writable = stderr,
  readTty: () => string = () => readFromControllingTerminal(output),
): Promise<string> {
  if (!input.isTTY || input.readableEnded || input.destroyed) {
    input.pause();
    let code: string;
    try {
      code = readTty().trim();
    } catch (error) {
      if (error instanceof Error && error.message === "Garmin terminal input closed before a verification code was entered") throw error;
      throw new Error("Garmin MFA requires an interactive terminal; run the auth command from a terminal");
    } finally {
      input.destroy();
    }
    if (!code) throw new Error("Garmin verification code cannot be empty");
    return code;
  }

  const prompt = createInterface({ input, output });
  try {
    const answer = await new Promise<string>((resolve, reject) => {
      const cleanup = () => {
        input.off("end", onEnd);
        input.off("error", onError);
      };
      const onEnd = () => {
        cleanup();
        reject(new Error("Garmin terminal input closed before a verification code was entered"));
      };
      const onError = (error: Error) => {
        cleanup();
        reject(error);
      };
      input.once("end", onEnd);
      input.once("error", onError);
      void prompt.question("Garmin verification code: ").then((code) => {
        cleanup();
        resolve(code.trim());
      }, (error: Error) => {
        cleanup();
        reject(error);
      });
    });
    if (!answer) throw new Error("Garmin verification code cannot be empty");
    return answer;
  } finally {
    prompt.close();
    input.pause();
  }
}

export async function loadGarmin(tokenPath: string, dryRun: boolean): Promise<Garmin> {
  const file = new FileTokenStore(tokenPath);
  const tokens = await file.load();
  if (!tokens) throw new Error("No saved Garmin token; run footon garmin auth");
  const store = dryRun ? new MemoryTokenStore() : file;
  if (dryRun) await store.save(tokens);
  const garmin = new Garmin({ tokenStore: store });
  if (!await garmin.loadTokens()) throw new Error("Could not load Garmin tokens");
  return garmin;
}

export async function authenticateGarmin(
  tokenPath: string,
  credentials: () => Promise<{ email: string; password: string }>,
  options: { replace?: boolean; verify?: (garmin: Garmin) => Promise<void>; askMfa?: () => Promise<string> } = {},
) {
  const tokenStore = new FileTokenStore(tokenPath);
  if (!options.replace && await tokenStore.load()) return { status: "saved_token_exists" };
  const { email, password } = await credentials();
  const candidate = new MemoryTokenStore();
  const garmin = new Garmin({ tokenStore: candidate });
  const response = await garmin.login(email, password).catch((error: unknown) => {
    if (error instanceof GarminLoginError) throw error;
    throw new Error("Garmin sign-in could not be completed; no session was saved");
  });
  if (response.status === "mfa_required") {
    const code = await (options.askMfa ?? readMfaCode)();
    try { await garmin.resumeLogin(code); }
    catch (error) {
      if (error instanceof GarminLoginError) throw error;
      throw new Error("Garmin verification could not be completed; no session was saved");
    }
  } else if (response.status !== "success") throw new Error("Garmin authentication failed");
  await options.verify?.(garmin);
  const tokens = await candidate.load();
  if (!tokens) throw new Error("Garmin did not return reusable tokens");
  await tokenStore.save(tokens);
  return { status: "authenticated" };
}
