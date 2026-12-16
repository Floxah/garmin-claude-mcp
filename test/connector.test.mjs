import test from "node:test";
import assert from "node:assert/strict";
import { activityMetrics, fitFromZip } from "../src/fit.ts";
import { GarminPersonal } from "../src/garmin.ts";
import { zoneTops } from "../src/zones.ts";
import { fit, zip } from "./helpers.mjs";

const U8 = 0x02, E = 0x00, U16 = 0x84, U32 = 0x86, S32 = 0x85, STR = 0x07;
const step = (i, name, type, low, high, intensity) => [27, [[254, U16, 2, i], [0, STR, 32, name], [3, E, 1, type], [5, U32, 4, low], [6, U32, 4, high], [7, E, 1, intensity]]];
const lap = (i, secs, m, hr, max) => [19, [[71, U16, 2, i], [7, U32, 4, secs * 1000], [8, U32, 4, secs * 1000], [9, U32, 4, m * 100], [15, U8, 1, hr], [16, U8, 1, max]]];
const session = [18, [[24, U8, 1, 28], [137, U8, 1, 6], [168, S32, 4, 35 * 65536]]];
const workout = [
  step(0, "Rustig lopen", 0, 2222, 2381, 0), // 7:00-7:30/km
  step(1, "Versnelling een van vier", 0, 3030, 3333, 5), // 5:00-5:30/km
  step(2, "Rustig wandelen", 2, 0, 0, 4),
  lap(0, 420, 1000, 150, 160), lap(0, 210, 500, 156, 165), // auto lap splits one step in two
  lap(1, 20, 70, 160, 166), lap(2, 60, 90, 150, 164),
  session,
];

test("training effect, load and recovery time", () => {
  const m = activityMetrics(fit([...workout, [140, [[4, U8, 1, 28], [9, U16, 2, 857], [20, U8, 1, 6]]]]));
  assert.deepEqual(m.aerobicTrainingEffect, { value: 2.8, label: "maintaining" });
  assert.deepEqual(m.anaerobicTrainingEffect, { value: 0.6, label: "none" });
  assert.equal(m.garminTrainingLoad, 35);
  assert.equal(m.recoveryTimeHours, 14.3);
});

test("recovery time is null, not zero, when Garmin removed it", () => {
  assert.equal(activityMetrics(fit(workout)).recoveryTimeHours, null);
});

test("laps are added up per workout step", () => {
  const { steps } = activityMetrics(fit(workout));
  assert.deepEqual(steps.map((s) => [s.name, s.kind, s.secs, s.meters, s.secPerKm, s.avgHr, s.maxHr, s.result]), [
    ["Rustig lopen", "active", 630, 1500, 420, 152, 165, "on target"],
    ["Versnelling een van vier", "interval", 20, 70, 286, 160, 166, "faster"],
    ["Rustig wandelen", "recovery", 60, 90, 667, 150, 164, null],
  ]);
});

test("a cut-off file gives what could be read", () => {
  const whole = fit(workout);
  assert.ok(activityMetrics(whole.slice(0, whole.byteLength - 40)).steps.length > 0);
  assert.throws(() => activityMetrics(new ArrayBuffer(50)), /Not a FIT/);
});

test("FIT from a Garmin ZIP", async () => {
  const data = fit(workout);
  assert.deepEqual(new Uint8Array(await fitFromZip(zip("1_ACTIVITY.fit", data))), new Uint8Array(data));
  await assert.rejects(fitFromZip(zip("readme.txt", data)), /No FIT file/);
});

test("zones", () => {
  assert.deepEqual(zoneTops([97, 133, 160, 170, 179], 193), [132, 159, 169, 178, 193]);
  assert.throws(() => zoneTops([97, 160, 133], 193), /go up/);
  assert.throws(() => zoneTops([97, 133, 195], 193), /below maxHr/);
});

test("daily Garmin data: ranges, retry on 401 and partial failure", async (t) => {
  const calls = []; let tokens = 0;
  const jwt = () => `x.${Buffer.from(JSON.stringify({ exp: Date.now() / 1000 + 86400 })).toString("base64url")}.y${++tokens}`;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const path = url.replace("https://personal.connectapi.garmin.com", "");
    calls.push([init.method ?? "GET", path, init.headers.Authorization]);
    if (path.endsWith("/token")) return new Response(jwt());
    if (init.headers.Authorization.endsWith("y1")) return new Response("", { status: 401 });
    if (path.startsWith("/usersummary")) return Response.json({ data: path.includes("2026-12-16") ? [{ calendarDate: "2026-12-16", bodyBattery: { maxValue: 88, minValue: 31, latestValue: 52 }, stress: { avgLevel: 27 } }] : [] });
    if (path.startsWith("/sleep")) return path.includes("2026-12-16") ? Response.json([{ calendarDate: "2026-12-16", sleepTimeSeconds: 27720, deepSleepSeconds: 5400, remSleepSeconds: 6000, sleepScores: { overall: { value: 84 } } }]) : new Response(null, { status: 204 });
    return new Response("", { status: 500 });
  });
  const r = await new GarminPersonal("secret-key").daily("2026-11-01", "2026-12-16");
  assert.deepEqual(r.days[0].bodyBattery, { high: 88, low: 31, latest: 52, charged: null, drained: null });
  assert.deepEqual([r.days[0].sleep.totalMin, r.days[0].sleep.deepMin, r.days[0].sleep.lightMin, r.days[0].sleep.score], [462, 90, null, 84]);
  assert.equal(r.errors.length, 2); // hrv failed for both ranges, the rest still came through
  assert.ok(!JSON.stringify(r).includes("secret-key"));
  assert.ok(calls.some(([, p]) => p.includes("startDate=2026-11-01&endDate=2026-11-28")) && calls.some(([, p]) => p.includes("startDate=2026-11-29&endDate=2026-12-16")));
});
