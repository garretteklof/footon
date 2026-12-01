import { closeSync, openSync, readSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { stdin, stderr } from "node:process";
import type { Readable, Writable } from "node:stream";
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
