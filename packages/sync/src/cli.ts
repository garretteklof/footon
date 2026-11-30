import { closeSync, openSync, readSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { stdin, stdout } from "node:process";
import type { Readable, Writable } from "node:stream";
import { Garmin, FileTokenStore, MemoryTokenStore } from "@footon/garmin";
import { openStorage, openStorageReadOnly } from "@footon/storage";
import { bindGarminAccount } from "./account";
import { loadConfiguredUsers, resolveTokenPath, selectConfiguredUser } from "./config";
import { runGarminIncrementalSync, runGarminSync } from "./sync";

const HELP = `Footon Garmin importer

Commands:
  bun run garmin:sync -- auth --user <id> [--token-path <path>]
  bun run garmin:sync -- bind --user <id> [--token-path <path>]
  bun run garmin:sync -- backfill --user <id> --from YYYY-MM-DD --to YYYY-MM-DD [--dry-run]
  bun run garmin:sync -- sync --user <id> [--days <count>] [--dry-run]

Options:
  --user <id>           Footon user ID from config.local.json
  --token-path <path>   Garmin token file; required when multiple users are configured
  --from <date>         Inclusive historical start date
  --to <date>           Inclusive historical end date
  --days <count>        Incremental lookback days (default: 7)
  --dry-run             Validate and summarize without persistent database writes
  --help                Show this help

Authentication reads GARMIN_EMAIL and GARMIN_PASSWORD from the environment. Never place credentials in command arguments.
`;

type Command = "auth" | "bind" | "backfill" | "sync";
type Options = {
  command?: Command;
  userId?: string;
  tokenPath?: string;
  from?: string;
  to?: string;
  days?: number;
  dryRun: boolean;
};

function parseArgs(argv: string[]): Options | { help: true } {
  if (argv.includes("--help") || argv[0] === "help") return { help: true };
  const command = argv[0];
  if (command !== "auth" && command !== "bind" && command !== "backfill" && command !== "sync") throw new Error("Choose auth, bind, backfill, or sync; use --help for usage");
  const options: Options = { command, dryRun: false };
  for (let index = 1; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${argument}`);
    index++;
    if (argument === "--user") options.userId = value;
    else if (argument === "--token-path") options.tokenPath = value;
    else if (argument === "--from") options.from = value;
    else if (argument === "--to") options.to = value;
    else if (argument === "--days") {
      options.days = Number(value);
      if (!Number.isInteger(options.days) || options.days < 1 || options.days > 3650) throw new Error("--days must be an integer from 1 to 3650");
    } else throw new Error(`Unknown option: ${argument}`);
  }
  if (!options.userId?.trim()) throw new Error("--user is required");
  if (options.command === "backfill" && (!options.from || !options.to)) throw new Error("backfill requires --from and --to dates");
  if (options.command !== "backfill" && (options.from || options.to)) throw new Error("--from and --to are only valid with backfill");
  if ((command === "auth" || command === "bind") && options.dryRun) throw new Error("--dry-run is only valid with backfill or sync");
  return options;
}

async function loadGarmin(tokenPath: string, dryRun: boolean): Promise<Garmin> {
  if (!dryRun) {
    const garmin = new Garmin({ tokenPath });
    if (!await garmin.loadTokens()) throw new Error("No saved Garmin token was found; run the auth command first");
    return garmin;
  }
  const persistedStore = new FileTokenStore(tokenPath);
  const tokens = await persistedStore.load();
  if (!tokens) throw new Error("No saved Garmin token was found; run the auth command first");
  const memoryStore = new MemoryTokenStore();
  await memoryStore.save(tokens);
  const garmin = new Garmin({ tokenStore: memoryStore });
  if (!await garmin.loadTokens()) throw new Error("Could not load the saved Garmin token");
  return garmin;
}

type MfaInput = Readable & { isTTY?: boolean };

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
  output: Writable = stdout,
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

async function authenticate(tokenPath: string): Promise<void> {
  const tokenStore = new FileTokenStore(tokenPath);
  if (await tokenStore.load()) {
    console.log("A Garmin token is already saved. No login was needed.");
    return;
  }
  const email = process.env.GARMIN_EMAIL;
  const password = process.env.GARMIN_PASSWORD;
  if (!email || !password) throw new Error("Set GARMIN_EMAIL and GARMIN_PASSWORD in the process environment before authenticating");
  const garmin = new Garmin({ tokenStore });
  const result = await garmin.login(email, password).catch(() => {
    throw new Error("Garmin authentication failed; check the account and try again");
  });
  if (result.status === "mfa_required") {
    const code = await readMfaCode();
    try {
      await garmin.resumeLogin(code);
    } catch {
      throw new Error("Garmin authentication failed; check the account and try again");
    }
  } else if (result.status !== "success") throw new Error("Garmin authentication failed; check the account and try again");
  console.log("Garmin token saved securely.");
}

function printReport(report: Awaited<ReturnType<typeof runGarminSync>>): void {
  console.log(JSON.stringify(report, null, 2));
  if (report.issues.length > 0) process.exitCode = 1;
}

async function main(argv = process.argv.slice(2)): Promise<void> {
  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs(argv);
    if ("help" in parsed) {
      console.log(HELP);
      return;
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Invalid arguments");
    console.error("Use --help for usage.");
    process.exitCode = 2;
    return;
  }

  const options = parsed;
  try {
    const configuredUsers = loadConfiguredUsers();
    const user = selectConfiguredUser(configuredUsers, options.userId!);
    const tokenPath = resolveTokenPath(configuredUsers.length, options.tokenPath);
    if (options.command === "auth") {
      await authenticate(tokenPath);
      return;
    }

    const garmin = await loadGarmin(tokenPath, options.dryRun);
    const connection = options.dryRun ? openStorageReadOnly() : openStorage();
    try {
      if (options.command === "bind") {
        await bindGarminAccount(connection.db, user, garmin);
        console.log("Garmin account bound to the selected Footon athlete.");
        return;
      }
      const report = options.command === "backfill"
        ? await runGarminSync({
          db: connection.db, user, garmin,
          range: { startDate: options.from!, endDate: options.to! },
          dryRun: options.dryRun,
        })
        : await runGarminIncrementalSync({
          db: connection.db, user, garmin,
          lookbackDays: options.days,
          dryRun: options.dryRun,
        });
      printReport(report);
    } finally {
      connection.close();
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Garmin synchronization failed");
    process.exitCode = 1;
  }
}

if (import.meta.main) await main();
