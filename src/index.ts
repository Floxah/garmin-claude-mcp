// Garmin coach connector: Claude <-> intervals.icu <-> Garmin.
// Based on github.com/AudiFykse/garmin-claude-mcp (MIT). Changes: research/web tools removed,
// hardened login page, Europe/Amsterdam dates, weekly overview tool, safer update/delete.
import { McpAgent } from "agents/mcp";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { activityMetrics, fitFromZip } from "./fit";
import { GarminPersonal } from "./garmin";
import { decode, MAX_POINTS, MAX_TILES, mapTiles, roundTrip, route, searchPlace, townAt, type Point } from "./maps";
import { rememberOrigin, routeFile, shareRoute } from "./share";
import { zoneTops } from "./zones";

const BASE = "https://intervals.icu/api/v1";
const TZ = "Europe/Amsterdam";
const DATE = /^\d{4}-\d{2}-\d{2}$/;

// Today (+ offset days) as YYYY-MM-DD in the athlete's time zone.
function ymd(offsetDays = 0) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" })
    .format(new Date(Date.now() + offsetDays * 86400000));
}
function addDays(date: string, n: number) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
}
// Monday of the week containing date (YYYY-MM-DD).
function weekStart(date: string) {
  if (!DATE.test(date)) return "";
  const dow = (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
  return addDays(date, -dow);
}

// Zone tops as stored by intervals.icu, plus the start of each zone.
function sportSummary(s: any) {
  const tops: number[] = Array.isArray(s?.hr_zones) ? s.hr_zones : [];
  return { sports: s?.types, maxHr: s?.max_hr ?? null, thresholdHr: s?.lthr ?? null, thresholdPace: s?.threshold_pace ?? null, zoneTops: tops, zoneStarts: tops.map((_, i) => (i ? tops[i - 1] + 1 : null)), zoneNames: s?.hr_zone_names ?? null };
}

export class MyMCP extends McpAgent {
  server = new McpServer({ name: "Garmin coach (intervals.icu)", version: "1.6.0" });

  private authHeader() {
    return `Basic ${btoa(`API_KEY:${this.env.INTERVALS_API_KEY}`)}`;
  }

  // The activity file as intervals.icu has it. Garmin removes undocumented fields from these partner files.
  private async intervalsFit(activityId: string) {
    const id = encodeURIComponent(activityId);
    let buf: ArrayBuffer | null = null; const tried: string[] = [];
    for (const path of [`/activity/${id}/file`, `/activity/${id}/fit-file`]) {
      try {
        const r = await fetch(`${BASE}${path}`, { headers: { Authorization: this.authHeader() } });
        tried.push(path + ":" + r.status); if (!r.ok) continue;
        let b = await r.arrayBuffer(); const u = new Uint8Array(b);
        if (u[0] === 0x1f && u[1] === 0x8b) b = await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
        const v = new Uint8Array(b); if (String.fromCharCode(v[8], v[9], v[10], v[11]) === ".FIT") { buf = b; break; }
        tried.push(path + ":not-fit");
      } catch (e: any) { tried.push(path + ":" + (e && e.message)); }
    }
    return { buf, tried };
  }

  private garmin() {
    const key = this.env.GARMIN_PERSONAL_API_KEY?.trim();
    return key ? new GarminPersonal(key) : null;
  }

  private async strengthSets(activityId: string) {
    const { buf, tried } = await this.intervalsFit(activityId);
    if (!buf) return { content: [{ type: "text" as const, text: JSON.stringify({ activityId, sets: [], note: "Could not get the FIT file (" + tried.join(", ") + ")" }) }] };
    const all = parseFitSets(buf);
    const active = all.filter((x) => x.type === "active");
    const rests = all.filter((x) => x.type === "rest" && x.secs).map((x) => x.secs as number).sort((a, b) => a - b);
    const sets = all.map((x, i) => ({ ...x, secPerRep: x.type === "active" && x.reps && x.secs ? Math.round((x.secs / x.reps) * 10) / 10 : undefined, n: i + 1 }));
    const summary = { activeSets: active.length, totalReps: active.reduce((a, x) => a + (x.reps || 0), 0), medianRestSec: rests.length ? rests[Math.floor(rests.length / 2)] : null, recorded: all.length > 0 };
    return { content: [{ type: "text" as const, text: JSON.stringify({ activityId, summary, sets, note: all.length ? undefined : "No sets recorded in this activity (the watch did not log sets/reps)." }) }] };
  }
  private async icu(path: string, init: RequestInit = {}) {
    const res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: { ...init.headers, Authorization: this.authHeader(), "Content-Type": "application/json" },
    });
    if (!res.ok) throw new Error(`intervals.icu ${res.status}: ${await res.text()}`);
    const text = await res.text();
    if (!text) return { ok: true };
    try {
      return JSON.parse(text);
    } catch {
      return { ok: true, raw: text };
    }
  }

  async init() {
    const athlete = this.env.INTERVALS_ATHLETE_ID;
    const json = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data) }] });

    this.server.tool(
      "getRecentActivities",
      "Completed activities (synced from Garmin) for the last N days. Includes feel/RPE and notes when recorded.",
      {
        days: z.number().int().min(1).max(365).optional().describe("Days back, default 14"),
        compact: z.boolean().optional().describe("Return only the core fields per activity (much smaller payload). Default true."),
      },
      async ({ days = 14, compact = true }) => {
        const data = await this.icu(`/athlete/${athlete}/activities?oldest=${ymd(-days)}&newest=${ymd(0)}`);
        if (!compact || !Array.isArray(data)) return json(data);
        const keep = ["id", "name", "type", "start_date_local", "moving_time", "elapsed_time", "distance", "total_elevation_gain",
          "average_heartrate", "max_heartrate", "gap", "average_speed", "average_cadence", "icu_training_load", "icu_hr_zone_times",
          "icu_aerobic_decoupling", "decoupling", "feel", "icu_rpe", "perceived_exertion", "paired_event_id"];
        const rows = (data as any[]).map((a) => {
          const row: Record<string, unknown> = Object.fromEntries(keep.filter((k) => a[k] != null).map((k) => [k, a[k]]));
          if (a.description) row.notes = String(a.description).slice(0, 500);
          return row;
        });
        return json(rows);
      },
    );

    this.server.tool(
      "searchActivities",
      "Compact list of completed activities in a date range, optionally filtered by distance, duration or type.",
      {
        oldest: z.string().regex(DATE).describe("YYYY-MM-DD, first date to include"),
        newest: z.string().regex(DATE).optional().describe("YYYY-MM-DD, last date to include, default today"),
        minKm: z.number().optional().describe("Only activities at least this long, in km"),
        minHours: z.number().optional().describe("Only activities at least this long, in hours"),
        type: z.string().optional().describe("Substring match on type, e.g. Run, WeightTraining, Swim, Ride, Walk"),
      },
      async ({ oldest, newest, minKm, minHours, type }) => {
        const data = (await this.icu(`/athlete/${athlete}/activities?oldest=${oldest}&newest=${newest ?? ymd(0)}`)) as any[];
        const rows = (Array.isArray(data) ? data : [])
          .filter((a) => (!minKm || (a.distance ?? 0) >= minKm * 1000)
            && (!minHours || (a.moving_time ?? 0) >= minHours * 3600)
            && (!type || String(a.type ?? "").toLowerCase().includes(type.toLowerCase())))
          .map((a) => ({
            id: a.id,
            start: a.start_date_local,
            type: a.type,
            name: a.name,
            km: a.distance != null ? Math.round(a.distance / 100) / 10 : null,
            movingMin: a.moving_time != null ? Math.round(a.moving_time / 60) : null,
            paceMinKm: a.distance && a.moving_time ? Math.round((a.moving_time / 60 / (a.distance / 1000)) * 100) / 100 : null,
            avgHr: a.average_heartrate ?? null,
            maxHr: a.max_heartrate ?? null,
            load: a.icu_training_load ?? null,
            feel: a.feel ?? null,
            rpe: a.icu_rpe ?? a.perceived_exertion ?? null,
          }));
        return json({ count: rows.length, activities: rows });
      },
    );

    this.server.tool(
      "getWellness",
      "Daily wellness from Garmin: resting HR, HRV, sleep, weight, plus fitness (ctl), fatigue (atl).",
      { days: z.number().int().min(1).max(365).optional().describe("Days back, default 7") },
      async ({ days = 7 }) => {
        const data = await this.icu(`/athlete/${athlete}/wellness?oldest=${ymd(-days)}&newest=${ymd(0)}`);
        if (!Array.isArray(data)) return json(data);
        const keep = ["id", "restingHR", "hrv", "hrvSDNN", "sleepSecs", "sleepScore", "sleepQuality", "avgSleepingHR", "readiness",
          "weight", "steps", "stress", "spO2", "respiration", "vo2max", "ctl", "atl", "rampRate", "comments"];
        return json((data as any[]).map((w) => Object.fromEntries(keep.filter((k) => w[k] != null).map((k) => [k, w[k]]))));
      },
    );

    this.server.tool(
      "getWeeklyOverview",
      "Per-week (Monday to Sunday, Europe/Amsterdam) totals for the last N weeks: sessions and minutes per sport, km for runs, training load, and weekly averages of resting HR, HRV and sleep. Use this for the weekly update.",
      { weeks: z.number().int().min(1).max(26).optional().describe("Number of weeks including the current one, default 4") },
      async ({ weeks = 4 }) => {
        const today = ymd(0);
        const monday = weekStart(today);
        const start = addDays(monday, -7 * (weeks - 1));
        const [acts, well] = await Promise.all([
          this.icu(`/athlete/${athlete}/activities?oldest=${start}&newest=${today}`),
          this.icu(`/athlete/${athlete}/wellness?oldest=${start}&newest=${today}`),
        ]);
        const out: Record<string, any> = {};
        for (let i = 0; i < weeks; i++) {
          const wk = addDays(start, 7 * i);
          out[wk] = { weekStart: wk, sessions: 0, minutes: 0, load: 0, bySport: {} as Record<string, { sessions: number; minutes: number; km: number }>, rhr: [] as number[], hrv: [] as number[], sleepH: [] as number[], ctl: null as number | null };
        }
        for (const a of Array.isArray(acts) ? (acts as any[]) : []) {
          const w = out[weekStart(String(a.start_date_local ?? "").slice(0, 10))];
          if (!w) continue;
          const min = Math.round((a.moving_time ?? a.elapsed_time ?? 0) / 60);
          const s = (w.bySport[a.type ?? "Other"] ??= { sessions: 0, minutes: 0, km: 0 });
          s.sessions++; s.minutes += min; s.km = Math.round((s.km + (a.distance ?? 0) / 1000) * 10) / 10;
          w.sessions++; w.minutes += min; w.load += a.icu_training_load ?? 0;
        }
        for (const d of Array.isArray(well) ? (well as any[]) : []) {
          const w = out[weekStart(String(d.id ?? ""))];
          if (!w) continue;
          if (d.restingHR) w.rhr.push(d.restingHR);
          if (d.hrv) w.hrv.push(d.hrv);
          if (d.sleepSecs) w.sleepH.push(d.sleepSecs / 3600);
          if (d.ctl != null) w.ctl = Math.round(d.ctl * 10) / 10;
        }
        const avg = (a: number[]) => (a.length ? Math.round((a.reduce((p, q) => p + q, 0) / a.length) * 10) / 10 : null);
        const rows = Object.values(out).map((w) => ({
          weekStart: w.weekStart, sessions: w.sessions, minutes: w.minutes, load: Math.round(w.load), bySport: w.bySport,
          avgRestingHr: avg(w.rhr), avgHrv: avg(w.hrv), avgSleepH: avg(w.sleepH), fitnessCtlEndOfWeek: w.ctl,
        }));
        return json({ today, weeks: rows, note: "The current week is incomplete." });
      },
    );

    this.server.tool(
      "listUpcomingEvents",
      "Planned workouts and other calendar items in intervals.icu, from today on. Only the next ~7 days are synced to the Garmin watch.",
      { days: z.number().int().min(1).max(90).optional().describe("Days ahead, default 14") },
      async ({ days = 14 }) => {
        const data = await this.icu(`/athlete/${athlete}/events?oldest=${ymd(0)}&newest=${ymd(days)}`);
        if (!Array.isArray(data)) return json(data);
        return json((data as any[]).map((e) => ({
          id: e.id, date: String(e.start_date_local ?? "").slice(0, 10), category: e.category, type: e.type, name: e.name,
          description: e.description ? String(e.description).slice(0, 1500) : undefined,
          movingMin: e.moving_time ? Math.round(e.moving_time / 60) : undefined,
        })));
      },
    );

    this.server.tool(
      "createWorkout",
      `Create a planned workout in intervals.icu. It syncs to Garmin Connect and the watch when it is within the next ~7 days.
Write the description in intervals.icu workout text: one step per line starting with "- ", blank line between blocks.
Durations: 30s, 10m, 1h. Distances: 400mtr, 1km (m means minutes).
Run targets: "Z2 HR", "70-80% LTHR", "5:30-5:50/km Pace", "Z3 Pace". A repeat block is a line like "5x" followed by its steps.
Example run:
Warmup
- 10m Z1-Z2 HR

Main set 5x
- 3m Z4 HR
- 2m Z1 HR

Cooldown
- 10m Z1 HR
HR and pace targets only convert if LTHR / threshold pace are set for Run in intervals.icu.
WeightTraining reaches the watch only as timed steps (no exercises, reps or weight), so put the exercise list in plain text lines instead.`,
      {
        date: z.string().regex(DATE).describe("YYYY-MM-DD"),
        name: z.string().min(1).max(80),
        type: z.string().describe("Run, WeightTraining, Ride, Swim, Walk, Yoga, Workout"),
        description: z.string().describe("Workout text, see the tool description"),
      },
      async ({ date, name, type, description }) => {
        const data = await this.icu(`/athlete/${athlete}/events`, {
          method: "POST",
          body: JSON.stringify({ start_date_local: `${date}T00:00:00`, category: "WORKOUT", type, name, description }),
        });
        return json({ id: data?.id, date, name, type, moving_time: data?.moving_time, note: "Appears on the watch after intervals.icu uploads it and the watch syncs with Garmin Connect." });
      },
    );

    this.server.tool(
      "updateWorkout",
      "Change a planned workout (date, name, type or text). Only fields you pass are changed.",
      {
        eventId: z.number().int().describe("Event id from listUpcomingEvents"),
        date: z.string().regex(DATE).optional().describe("YYYY-MM-DD"),
        name: z.string().optional(),
        type: z.string().optional(),
        description: z.string().optional(),
      },
      async ({ eventId, date, name, type, description }) => {
        await this.plannedWorkout(eventId);
        const body: Record<string, unknown> = {};
        if (date) body.start_date_local = `${date}T00:00:00`;
        if (name) body.name = name;
        if (type) body.type = type;
        if (description) body.description = description;
        if (!Object.keys(body).length) throw new Error("Nothing to change");
        const data = await this.icu(`/athlete/${athlete}/events/${eventId}`, { method: "PUT", body: JSON.stringify(body) });
        return json({ id: data?.id ?? eventId, date: String(data?.start_date_local ?? "").slice(0, 10), name: data?.name, type: data?.type });
      },
    );

    this.server.tool(
      "getStrengthSets",
      "Sets from a Garmin strength activity: per set reps, weight (kg), duration, exercise category, and rest periods between sets. Also seconds per rep as a rough tempo. Only works if the watch recorded sets (strength activity with rep counting).",
      {
        activityId: z.string().describe("Activity id from getRecentActivities, e.g. i204077734"),
      },
      async ({ activityId }) => this.strengthSets(activityId),
    );

    this.server.tool(
      "getActivityDetail",
      {
        activityId: z.string().describe("Activity id from getRecentActivities, e.g. i204077681"),
        resolution: z.number().optional().describe("Seconds between stream samples, default 30"),
        hrThreshold: z.number().optional().describe("Heart rate to report time above, e.g. aerobic threshold"),
        strengthSets: z.union([z.boolean(), z.string()]).optional().describe("For strength activities: return sets, reps, weight, rest and seconds per rep from the FIT file instead of streams"),
      },
      async ({ activityId, resolution = 30, hrThreshold, strengthSets }) => {
        if (strengthSets === true || strengthSets === "true") return this.strengthSets(activityId);
        const id = encodeURIComponent(activityId);
        const [ivRes, stRes, rsRes] = await Promise.allSettled([
          this.icu(`/activity/${id}/intervals`),
          this.icu(`/activity/${id}/streams?types=time,heartrate,velocity_smooth,distance,altitude,cadence,watts,stance_time,vertical_oscillation,step_length`)
            .catch(() => this.icu(`/activity/${id}/streams?types=time,heartrate,velocity_smooth,distance,altitude,cadence`)),
          this.icu(`/activity/${id}/streams?types=respiration`),
        ]);

        const laps = ivRes.status === "fulfilled"
          ? ((ivRes.value?.icu_intervals ?? []) as any[]).map((v) => ({
              type: v.type,
              label: v.label ?? null,
              start: v.start_time,
              secs: v.moving_time ?? v.elapsed_time,
              km: v.distance != null ? Math.round(v.distance) / 1000 : null,
              avgHr: v.average_heartrate ?? null,
              maxHr: v.max_heartrate ?? null,
              kmh: v.average_speed != null ? Math.round(v.average_speed * 36) / 10 : null,
              gapKmh: v.gap != null ? Math.round(v.gap * 36) / 10 : null,
              elevGain: v.total_elevation_gain ?? null,
              cadence: v.average_cadence ?? null,
              decoupling: v.decoupling ?? null,
            }))
          : [];

        const s: Record<string, number[]> = {};
        if (stRes.status === "fulfilled" && Array.isArray(stRes.value)) {
          for (const x of stRes.value as any[]) if (x?.type && Array.isArray(x.data)) s[x.type] = x.data;
        }
        if (rsRes.status === "fulfilled" && Array.isArray(rsRes.value)) {
          for (const x of rsRes.value as any[]) if (x?.type === "respiration" && Array.isArray(x.data)) s.respiration = x.data;
        }
        const t = s.time ?? [], hr = s.heartrate ?? [], v = s.velocity_smooth ?? [], d = s.distance ?? [], alt = s.altitude ?? [], cad = s.cadence ?? [];
        const pw = s.watts ?? [], gct = s.stance_time ?? [], vo = s.vertical_oscillation ?? [], stp = s.step_length ?? [], rsp = s.respiration ?? [];
        const n = t.length;
        const mean = (a: number[]) => { const b = a.filter((x) => Number.isFinite(x) && x > 0); return b.length ? b.reduce((p, q) => p + q, 0) / b.length : null; };
        const r1 = (x: number | null) => (x == null ? null : Math.round(x * 10) / 10);

        // per-km splits
        const splits: any[] = [];
        if (d.length === n && n > 1) {
          let k = 1, i0 = 0;
          for (let i = 1; i < n; i++) {
            if (d[i] >= k * 1000 || i === n - 1) {
              const secs = t[i] - t[i0], dist = d[i] - d[i0];
              if (dist > 200) splits.push({
                km: k, secs, pace: dist > 0 ? Math.round((secs / dist) * 1000) : null,
                avgHr: r1(mean(hr.slice(i0, i + 1))),
                elev: alt.length === n ? Math.round(alt[i] - alt[i0]) : null,
              });
              i0 = i; k++;
            }
          }
        }

        // halves (aerobic drift)
        let halves = null;
        if (n > 20 && hr.length === n) {
          const mid = Math.floor(n / 2);
          const h = (a: number, b: number) => ({ avgHr: r1(mean(hr.slice(a, b))), kmh: v.length === n ? r1((mean(v.slice(a, b)) ?? 0) * 3.6) : null });
          const a = h(0, mid), b = h(mid, n);
          const ef = (x: any) => (x.avgHr && x.kmh ? x.kmh / x.avgHr : null);
          const ea = ef(a), eb = ef(b);
          halves = { first: a, second: b, driftPct: ea && eb ? r1(((ea - eb) / ea) * 100) : null };
        }

        let timeAboveHr = null;
        if (hrThreshold && hr.length === n) {
          let secs = 0;
          for (let i = 1; i < n; i++) if (hr[i] > hrThreshold) secs += t[i] - t[i - 1];
          timeAboveHr = { threshold: hrThreshold, secs };
        }

        // downsampled streams: mean over each window (time, distance and altitude at window start)
        const step = Math.max(1, resolution);
        const samples: any[] = [];
        const avg = (a: number[], i0: number, i1: number) => {
          let sum = 0, k = 0;
          for (let j = i0; j < i1; j++) { const x = a[j]; if (Number.isFinite(x) && x > 0) { sum += x; k++; } }
          return k ? sum / k : null;
        };
        let i0 = 0;
        while (i0 < n) {
          let i1 = i0 + 1;
          while (i1 < n && t[i1] < t[i0] + step) i1++;
          const r0 = (x: number | null) => (x == null ? null : Math.round(x));
          samples.push([
            t[i0], r0(avg(hr, i0, i1)), v.length ? r1((avg(v, i0, i1) ?? 0) * 3.6) : null,
            d[i0] != null ? Math.round(d[i0]) : null, alt[i0] != null ? Math.round(alt[i0]) : null, r0(avg(cad, i0, i1)),
            pw.length ? r0(avg(pw, i0, i1)) : null, gct.length ? r0(avg(gct, i0, i1)) : null,
            vo.length ? r1(avg(vo, i0, i1)) : null, stp.length ? r0(avg(stp, i0, i1)) : null,
            rsp.length === n ? r1(avg(rsp, i0, i1)) : null,
          ]);
          i0 = i1;
        }

        const out = {
          activityId,
          laps,
          splits,
          halves,
          timeAboveHr,
          streams: { columns: ["sec", "hr", "kmh", "m", "alt", "cadence", "watts", "gct_ms", "vo_mm", "step_mm", "resp_brpm"], resolution: step, data: samples },
          errors: [ivRes, stRes].filter((r) => r.status === "rejected").map((r: any) => String(r.reason)),
        };
        return { content: [{ type: "text" as const, text: JSON.stringify(out) }] };
      },
    );

    this.server.tool(
      "getSportSettings",
      "Max HR, threshold HR (LTHR) and heart rate zones per sport in intervals.icu. zoneStarts is the first heart rate of each zone.",
      {},
      async () => {
        const data = await this.icu(`/athlete/${athlete}/sport-settings`);
        return json((Array.isArray(data) ? data : []).map(sportSummary));
      },
    );

    this.server.tool(
      "updateHrZones",
      "Change max HR, threshold HR and heart rate zones for one sport in intervals.icu (not on the watch or in Garmin Connect). Changes a setting: only use when the user asked for these exact zones. New activities use them; set applyToExisting to also recalculate past activities, which runs in the background and cannot be undone per activity.",
      {
        sport: z.string().optional().describe("Activity type the settings belong to, default Run"),
        maxHr: z.number().int().min(120).max(230),
        thresholdHr: z.number().int().min(90).max(220).optional().describe("LTHR; left as it is when omitted"),
        zoneStarts: z.array(z.number().int().min(40).max(229)).min(3).max(7).describe("First heart rate of each zone from zone 1 up, e.g. [97,133,160,170,179]"),
        applyToExisting: z.boolean().optional().describe("Also recalculate past activities, default false"),
      },
      async ({ sport = "Run", maxHr, thresholdHr, zoneStarts, applyToExisting = false }) => {
        if (thresholdHr && thresholdHr >= maxHr) throw new Error("thresholdHr must be below maxHr");
        const path = `/athlete/${athlete}/sport-settings/${encodeURIComponent(sport)}`;
        const tops = zoneTops(zoneStarts, maxHr);
        const before = await this.icu(path);
        const body: Record<string, unknown> = { max_hr: maxHr, hr_zones: tops };
        if (thresholdHr) body.lthr = thresholdHr;
        if (before?.hr_zone_names?.length !== tops.length) body.hr_zone_names = tops.map((_, i) => `Z${i + 1}`);
        await this.icu(`${path}?recalcHrZones=false`, { method: "PUT", body: JSON.stringify(body) });
        const after = await this.icu(path);
        const saved = after?.max_hr === maxHr && JSON.stringify(after?.hr_zones) === JSON.stringify(tops) && (!thresholdHr || after?.lthr === thresholdHr);
        // Unlike the other calls, /apply only knows the numeric settings id. The zones are already saved here, so report a failure instead of throwing.
        let applyError: string | undefined;
        if (saved && applyToExisting) {
          try { await this.icu(`/athlete/${athlete}/sport-settings/${after.id}/apply`, { method: "PUT" }); }
          catch (e) { applyError = e instanceof Error ? e.message : String(e); }
        }
        return json({
          saved, before: sportSummary(before), after: sportSummary(after), recalculatingExisting: saved && applyToExisting && !applyError, applyError,
          note: saved ? undefined : "intervals.icu did not store these values exactly. Compare before and after; nothing was recalculated.",
        });
      },
    );

    this.server.tool(
      "getActivityMetrics",
      "Garmin's own numbers for one activity: aerobic and anaerobic training effect (0-5), recovery time in hours, training load, and the result per workout step (name, time, pace, heart rate, on target or not), e.g. every stride or interval separately. Recovery time needs GARMIN_PERSONAL_API_KEY.",
      { activityId: z.string().describe("Activity id from getRecentActivities, e.g. i204077681") },
      async ({ activityId }) => {
        const garmin = this.garmin();
        const notes: string[] = [];
        let buf: ArrayBuffer | null = null, source = "garmin original";
        if (garmin) {
          try {
            const act = await this.icu(`/activity/${encodeURIComponent(activityId)}`);
            if (/^\d+$/.test(String(act?.external_id ?? ""))) buf = await fitFromZip(await garmin.originalFile(String(act.external_id)));
            else notes.push("No Garmin activity id on this activity.");
          } catch (e) { notes.push(`Original file not available: ${e instanceof Error ? e.message : e}`); }
        }
        if (!buf) {
          source = "intervals.icu copy";
          const copy = await this.intervalsFit(activityId);
          if (!copy.buf) return json({ activityId, error: `Could not get the FIT file (${copy.tried.join(", ")})`, notes });
          buf = copy.buf;
        }
        const metrics = activityMetrics(buf);
        if (metrics.recoveryTimeHours == null) notes.push(garmin ? "This file has no recovery time." : "Garmin removes recovery time from files it sends to intervals.icu. Set GARMIN_PERSONAL_API_KEY to read the original file.");
        if (!metrics.steps.length) notes.push("No workout steps: this activity did not follow a structured workout.");
        return json({ activityId, source, ...metrics, notes });
      },
    );

    this.server.tool(
      "getGarminDaily",
      "Per day from Garmin: Body Battery (high, low, latest, charged, drained), stress, sleep stages in minutes (deep, light, REM, awake) with sleep score, and HRV status with the personal normal range. Needs GARMIN_PERSONAL_API_KEY. Training readiness and training status are not in Garmin's API.",
      { days: z.number().int().min(1).max(90).optional().describe("Number of days including today, default 7") },
      async ({ days = 7 }) => {
        const garmin = this.garmin();
        if (!garmin) return json({ configured: false, days: [], note: "Set the secret GARMIN_PERSONAL_API_KEY (Garmin Connect on the web > Settings > Personal API key) to use this." });
        return json({ configured: true, ...(await garmin.daily(ymd(-(days - 1)), ymd(0))) });
      },
    );

    // ---------- map and routes, used by the sport app ----------
    const lon = z.number().min(-180).max(180), lat = z.number().min(-85).max(85);
    const point = z.object({ lon, lat });
    const avoid = z.array(z.string().min(2).max(6000)).max(12).optional().describe("Roads not to follow, each as an encoded polyline (5 decimals)");
    const lines = (a?: string[]) => (a ?? []).map((t) => decode(t)).filter((l) => l.length > 1);
    const readOnly = { readOnlyHint: true, openWorldHint: true };

    this.server.tool(
      "getMapTiles",
      "Map images (PDOK, the Netherlands only) as base64, for the map in the sport app. Not useful in a conversation.",
      { z: z.number().int().min(6).max(19), tiles: z.array(z.object({ x: z.number().int().min(0), y: z.number().int().min(0) })).min(1).max(MAX_TILES) },
      readOnly,
      async ({ z: zoom, tiles }) => json({ z: zoom, tiles: await mapTiles(zoom, tiles) }),
    );

    this.server.tool(
      "searchPlace",
      "Find an address or place in the Netherlands and its coordinates (PDOK). With at instead of query: the town at that point.",
      { query: z.string().trim().min(2).max(100).optional(), at: point.optional() },
      readOnly,
      async ({ query, at }) => json({ places: query ? await searchPlace(query) : [], town: at ? await townAt([at.lon, at.lat]) : null }),
    );

    this.server.tool(
      "getRunRoute",
      "Running route over existing paths through the given points, in order. Returns one leg per pair of points: an encoded polyline (5 decimals), meters, and the roads with the index where each starts.",
      { points: z.array(point).min(2).max(MAX_POINTS), avoid },
      readOnly,
      async ({ points, avoid: a }) => json(await route(points.map((p) => [p.lon, p.lat] as Point), lines(a))),
    );

    this.server.tool(
      "getRoundTrip",
      "A running loop of about the requested length from a start point. bearing is the side it goes to in degrees (0 = north); another bearing gives another loop.",
      { start: point, meters: z.number().min(1000).max(42200), bearing: z.number().min(0).max(360), avoid, via: z.array(point).max(3).optional().describe("Places the loop should pass; bearing then only chooses the side") },
      readOnly,
      async ({ start, meters, bearing, avoid: a, via }) => json(await roundTrip([start.lon, start.lat], meters, bearing, lines(a), (via ?? []).map((p) => [p.lon, p.lat] as Point))),
    );

    this.server.tool(
      "shareRoute",
      "Puts a running route online as a GPX file and returns the link, so that a phone can open it in Garmin Connect as a course. Anyone with the link can open it. The same id keeps the same link.",
      { id: z.string().regex(/^[A-Za-z0-9_-]{1,40}$/), name: z.string().trim().min(1).max(80), line: z.string().min(4).max(60000).describe("Encoded polyline, 5 decimals") },
      { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      async ({ id, name, line }) => json({ url: await shareRoute((this.env as any).OAUTH_KV, id, name, line) }),
    );

    this.server.tool(
      "deleteEvent",
      "Delete a planned workout. Refuses anything that is not a planned workout (category WORKOUT).",
      { eventId: z.number().int().describe("Event id from listUpcomingEvents") },
      async ({ eventId }) => {
        const ev = await this.plannedWorkout(eventId);
        await this.icu(`/athlete/${athlete}/events/${eventId}`, { method: "DELETE" });
        return json({ deleted: eventId, name: ev.name, date: String(ev.start_date_local ?? "").slice(0, 10) });
      },
    );
  }

  // Fetches an event and checks it is a planned workout, so update/delete cannot touch other calendar items.
  private async plannedWorkout(eventId: number) {
    const ev = await this.icu(`/athlete/${this.env.INTERVALS_ATHLETE_ID}/events/${eventId}`);
    if (ev?.category !== "WORKOUT") throw new Error(`Event ${eventId} is not a planned workout (category ${ev?.category})`);
    return ev;
  }
}

const EX_CAT = ["bench_press","calf_raise","cardio","carry","chop","core","crunch","curl","deadlift","flye","hip_raise","hip_stability","hip_swing","hyperextension","lateral_raise","leg_curl","leg_raise","lunge","olympic_lift","plank","plyo","pull_up","push_up","row","shoulder_press","shoulder_stability","shrug","sit_up","squat","total_body","triceps_extension","warm_up","run"];
// Minimal FIT parser: returns the "set" messages (global 225) from a strength activity
function parseFitSets(buf: ArrayBuffer) {
  const dv = new DataView(buf), u8 = new Uint8Array(buf);
  const hs = u8[0]; if (String.fromCharCode(u8[8], u8[9], u8[10], u8[11]) !== ".FIT") throw new Error("Not a FIT file");
  const end = hs + dv.getUint32(4, true); let o = hs; const defs: Record<number, any> = {}; const sets: any[] = [];
  const rd = (pos: number, size: number, le: boolean) => size === 1 ? u8[pos] : size === 2 ? dv.getUint16(pos, le) : size === 4 ? dv.getUint32(pos, le) : null;
  while (o < end && o < u8.length) {
    const h = u8[o++];
    if (h & 0x80) { const d = defs[(h >> 5) & 3]; if (!d) break; o = readData(d); continue; }
    const local = h & 0x0f;
    if (h & 0x40) {
      const le = u8[o + 1] === 0, glob = dv.getUint16(o + 2, le), n = u8[o + 4]; o += 5; const f: any[] = [];
      for (let i = 0; i < n; i++) { f.push({num: u8[o], size: u8[o + 1]}); o += 3; }
      let dsz = 0; if (h & 0x20) { const nd = u8[o++]; for (let i = 0; i < nd; i++) { dsz += u8[o + 1]; o += 3; } }
      defs[local] = {le, glob, f, dsz}; continue;
    }
    const d = defs[local]; if (!d) break; o = readData(d);
  }
  function readData(d: any) {
    let p = o; const v: Record<number, any> = {};
    for (const f of d.f) { if (d.glob === 225) { if (f.size <= 4) v[f.num] = rd(p, f.size, d.le); else if (f.num === 7 || f.num === 8) v[f.num] = rd(p, 2, d.le); } p += f.size; }
    p += d.dsz;
    if (d.glob === 225) {
      const bad = (x: any, size: number) => x == null || x === (size === 1 ? 0xff : size === 2 ? 0xffff : 0xffffffff);
      const sz = (num: number) => (d.f.find((f: any) => f.num === num) || {}).size || 4;
      sets.push({
        type: v[5] === 0 ? "rest" : "active",
        start: bad(v[6], 4) ? null : new Date((v[6] + 631065600) * 1000).toISOString(),
        secs: bad(v[0], 4) ? null : Math.round(v[0] / 100) / 10,
        reps: bad(v[3], sz(3)) ? null : v[3],
        kg: bad(v[4], sz(4)) ? null : Math.round(v[4] / 16 * 10) / 10,
        category: bad(v[7], 2) ? null : (EX_CAT[v[7]] || "cat_" + v[7]),
      });
    }
    return p;
  }
  return sets;
}

// ---------- login page (single user, password) ----------

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function loginPage(nonce: string, error: string) {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Garmin coach connector</title>
  <body style="font-family:system-ui;max-width:20rem;margin:4rem auto;padding:0 1rem">
  <h2>Garmin coach connector</h2>
  <p style="color:#c00">${esc(error)}</p>
  <form method="post">
    <input type="hidden" name="nonce" value="${esc(nonce)}">
    <input type="password" name="password" placeholder="Wachtwoord" autofocus autocomplete="current-password"
           style="width:100%;padding:.5rem;margin-bottom:.5rem;box-sizing:border-box">
    <button style="width:100%;padding:.5rem">Verbinden</button>
  </form></body>`;
}

const PAGE_HEADERS = {
  "content-type": "text/html;charset=utf-8",
  "cache-control": "no-store",
  "x-frame-options": "DENY",
  "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
};

const MAX_FAILS = 5; // per IP per 15 minutes

async function sameSecret(a: string, b: string) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]);
  return (crypto.subtle as any).timingSafeEqual(ha, hb) as boolean;
}

const defaultHandler = {
  async fetch(request: Request, env: any) {
    const url = new URL(request.url);
    if (request.method === "GET" || request.method === "HEAD") { const f = await routeFile(env.OAUTH_KV, url.pathname); if (f) return f; }
    if (url.pathname !== "/authorize") return new Response("Not found", { status: 404 });
    const page = (nonce: string, error: string, status = 200) => new Response(loginPage(nonce, error), { status, headers: PAGE_HEADERS });

    if (request.method === "GET") {
      // Validates client_id and redirect_uri against the registered client.
      const info = await env.OAUTH_PROVIDER.parseAuthRequest(request);
      const nonce = crypto.randomUUID();
      await env.OAUTH_KV.put(`login:req:${nonce}`, JSON.stringify(info), { expirationTtl: 600 });
      return page(nonce, "");
    }
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });

    const ip = request.headers.get("cf-connecting-ip") ?? "unknown";
    const failKey = `login:fail:${ip}`;
    const fails = Number((await env.OAUTH_KV.get(failKey)) ?? 0);
    const body = await request.formData();
    const nonce = String(body.get("nonce") ?? "");
    if (fails >= MAX_FAILS) return page(nonce, "Te veel pogingen. Probeer het over 15 minuten opnieuw.", 429);

    const stored = nonce && /^[0-9a-f-]{36}$/.test(nonce) ? await env.OAUTH_KV.get(`login:req:${nonce}`) : null;
    if (!stored) return page("", "Deze inlogsessie is verlopen. Start het verbinden opnieuw vanuit Claude.", 400);

    if (!env.MCP_PASSWORD || !(await sameSecret(String(body.get("password") ?? ""), env.MCP_PASSWORD))) {
      await env.OAUTH_KV.put(failKey, String(fails + 1), { expirationTtl: 900 });
      return page(nonce, "Onjuist wachtwoord", 401);
    }

    await env.OAUTH_KV.delete(`login:req:${nonce}`);
    const info = JSON.parse(stored);
    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      request: info,
      userId: "owner",
      metadata: {},
      scope: info.scope ?? [],
      props: {},
    });
    return Response.redirect(redirectTo, 302);
  },
};

const provider = new OAuthProvider({
  apiRoute: "/mcp",
  apiHandler: MyMCP.serve("/mcp") as any,
  defaultHandler: defaultHandler as any,
  authorizeEndpoint: "/authorize",
  tokenEndpoint: "/token",
  clientRegistrationEndpoint: "/register",
});

export default {
  async fetch(request: Request, env: any, ctx: ExecutionContext) {
    ctx.waitUntil(rememberOrigin(env.OAUTH_KV, new URL(request.url)).catch(() => {}));
    return provider.fetch(request, env, ctx);
  },
};
