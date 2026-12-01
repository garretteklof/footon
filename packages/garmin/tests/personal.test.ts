import { expect, test } from "bun:test";
import { GarminPersonal } from "../src/index";

const jwt = (exp: number) => `e30.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.fixture`;

test("exchanges a key on the Personal host, coalesces renewal and uses only bearer credentials on GETs", async () => {
  let clock = 1_800_000_000, exchanges = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const header = new Headers(init?.headers).get("authorization");
    expect(url.origin).toBe("https://personal.connectapi.garmin.com");
    expect(init?.redirect).toBe("error");
    if (url.pathname.endsWith("/token")) {
      expect(init?.method).toBe("POST");
      expect(header).toBe("ApiKey fixture-key");
      exchanges++;
      return new Response(jwt(clock + 3600));
    }
    expect(header).toBe(`Bearer ${jwt(clock + 3600)}`);
    return Response.json({ measurementSystem: "metric" });
  }) as typeof fetch;
  const api = new GarminPersonal({ apiKey: "fixture-key", fetchImpl, now: () => clock });
  await Promise.all([api.profileSettings(), api.profileSettings()]);
  expect(exchanges).toBe(1);
  clock += 3550;
  await api.profileSettings();
  expect(exchanges).toBe(2);
});

test("uses date filters and pagination; preserves official sleep seconds and weight kilograms", async () => {
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/token")) return new Response(jwt(1_800_003_600));
    if (url.pathname.endsWith("search/activities")) {
      expect(url.searchParams.get("startDate")).toBe("2026-01-01");
      expect(url.searchParams.get("endDate")).toBe("2026-01-02");
      const start = Number(url.searchParams.get("start"));
      return Response.json(start >= 101 ? [] : Array.from({ length: start ? 1 : 100 }, (_item, i) => ({ activityId: start + i + 1 })));
    }
    if (url.pathname.endsWith("dailySleepSummariesByDate")) return Response.json([{ calendarDate: "2026-01-01", sleepTimeSeconds: 28800 }]);
    if (url.pathname.startsWith("/weight-service/weight/all/")) return Response.json([{ calendarDate: "2026-01-01", weight: 70 }]);
    if (url.pathname.startsWith("/hrv-service/hrv/daily/")) return Response.json({ hrvSummaries: [{ calendarDate: "2026-01-01", lastNightAvg: 40 }] });
    if (url.pathname.includes("maxmet/daily/")) return Response.json([{ generic: {} }]);
    if (url.pathname.endsWith("dailysummaries")) return Response.json({ data: [{ calendarDate: "2026-01-01", heartRate: { restingValue: 48 } }] });
    throw new Error("Unexpected request");
  }) as typeof fetch;
  const api = new GarminPersonal({ apiKey: "fixture-key", fetchImpl, now: () => 1_800_000_000 });
  const args = ["2026-01-01", "2026-01-02"] as const;
  expect(await api.activities(...args)).toHaveLength(101);
  expect(await api.sleep(...args)).toEqual([{ calendarDate: "2026-01-01", sleepTimeSeconds: 28800 }]);
  expect(await api.weight(...args)).toEqual([{ calendarDate: "2026-01-01", weight: 70 }]);
  expect(await api.hrv(...args)).toEqual([{ calendarDate: "2026-01-01", lastNightAvg: 40 }]);
  expect(await api.dailySummaries(...args)).toEqual([{ calendarDate: "2026-01-01", heartRate: { restingValue: 48 } }]);
  expect(await api.vo2Max(...args)).toEqual([{ generic: {} }]);
});

test("token errors omit secrets and do not retry", async () => {
  let calls = 0;
  const api = new GarminPersonal({ apiKey: "private-key", fetchImpl: (async () => {
    calls++;
    return new Response("provider echo: private-key", { status: 403 });
  }) });
  const failure: unknown = await api.authenticate().catch((error: unknown) => error);
  expect(failure).toMatchObject({ status: 403, stage: "token" });
  expect((failure as Error).message).not.toContain("private-key");
  expect((failure as Error).cause).toBeUndefined();
  expect(calls).toBe(1);
});


test("a rejected bearer is replaced once without switching to SSO", async () => {
  let exchange = 0, gets = 0;
  const now = 1_800_000_000;
  const api = new GarminPersonal({ apiKey: "fixture-key", now: () => now, fetchImpl: async (url, init) => {
    const auth = new Headers(init.headers).get("authorization");
    if (url.endsWith("/token")) {
      expect(auth).toBe("ApiKey fixture-key");
      return new Response(jwt(now + 3600 + ++exchange));
    }
    expect(auth).toBe(`Bearer ${jwt(now + 3600 + exchange)}`);
    if (++gets < 2) return new Response(null, { status: 401 });
    return Response.json({});
  } });
  expect(await api.profileSettings()).toEqual({});
  expect([exchange, gets]).toEqual([2, 2]);
});
