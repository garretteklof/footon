import { expect, test } from "bun:test";
import { PassThrough } from "node:stream";
import { readMfaCode } from "../src/garmin";

test("MFA prompt reads and trims a code from an interactive stdin", async () => {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean };
  input.isTTY = true;
  const output = new PassThrough();
  input.resume();
  const result = readMfaCode(input, output);
  input.write(" 123456 \n");

  expect(await result).toBe("123456");
  expect(input.isPaused()).toBe(true);
});

test("MFA prompt reads from the controlling-terminal fallback when stdin is not a TTY", async () => {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean };
  input.isTTY = false;
  const output = new PassThrough();
  const result = readMfaCode(input, output, () => {
    output.write("Garmin verification code: ");
    return " 654321 ";
  });

  expect(await result).toBe("654321");
  expect(output.read()?.toString()).toBe("Garmin verification code: ");
  expect(input.destroyed).toBe(true);
});

test("MFA prompt fails immediately when no interactive terminal is available", async () => {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean };
  input.isTTY = false;

  await expect(readMfaCode(input, new PassThrough(), () => { throw new Error("no controlling terminal"); }))
    .rejects.toThrow("Garmin MFA requires an interactive terminal");
});

test("MFA prompt rejects closed terminal input instead of waiting forever", async () => {
  const input = new PassThrough() as PassThrough & { isTTY?: boolean };
  input.isTTY = true;
  const result = readMfaCode(input, new PassThrough());
  input.end();

  await expect(result).rejects.toThrow("terminal input closed before a verification code was entered");
});
