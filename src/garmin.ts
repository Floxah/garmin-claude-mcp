// Read-only client for Garmin's official Personal API (developer.garmin.com/gc-developer-program/personal).
// The key is exchanged for a 24-hour token; there is no refresh token and no Garmin password involved.

const HOST = "https://personal.connectapi.garmin.com";
const TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token";
const MAX_DAYS = 28; // longer ranges are answered with a bare 400 for some metrics

let cached: { key: string; token: string; expires: number } | null = null; // in memory only, never stored

function expiry(token: string): number {
  try {
    const payload = JSON.parse(atob(token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/")));
    if (Number.isFinite(payload.exp)) return payload.exp * 1000;
  } catch { /* not a readable JWT */ }
  return Date.now() + 3600_000;
}

export class GarminPersonal {
  private key: string;
  constructor(key: string) { this.key = key; }

  private async token(force = false): Promise<string> {
    if (!force && cached?.key === this.key && cached.expires - Date.now() > 600_000) return cached.token;
    const r = await fetch(HOST + TOKEN_PATH, { method: "POST", headers: { Accept: "*/*", Authorization: `ApiKey ${this.key}` }, signal: AbortSignal.timeout(20_000) });
    if (!r.ok) {
      cached = null;
      throw new Error(r.status === 401 || r.status === 403
        ? "Garmin refused the Personal API key. It may have expired: create a new one in Garmin Connect > Settings > Personal API key and update GARMIN_PERSONAL_API_KEY."
        : `Garmin token request failed (${r.status})`);
    }
    const token = (await r.text()).trim(); // plain text, not JSON
    cached = { key: this.key, token, expires: expiry(token) };
    return token;
  }

  private async get(path: string): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
      const token = await this.token(attempt > 0);
      const r = await fetch(HOST + path, { headers: { Accept: "*/*", Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) });
      if (r.status === 401 && attempt === 0) continue;
      if (!r.ok) throw new Error(`Garmin ${r.status} on ${path.split("?")[0]}`);
      return r;
    }
  }

  private async json(path: string): Promise<any> {
    const r = await this.get(path);
    const text = r.status === 204 ? "" : await r.text();
    return text ? JSON.parse(text) : null;
  }

  async originalFile(activityId: string): Promise<ArrayBuffer> {
    return (await this.get(`/download-service/files/activity/${encodeURIComponent(activityId)}`)).arrayBuffer();
  }

  /** Body Battery, stress, sleep stages and HRV status per day. A part that fails is reported, not hidden. */
  async daily(start: string, end: string) {
    await this.token(); // one token for all requests below, and a clear error when the key is refused
    const ranges: [string, string][] = [];
    const add = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
    for (let a = start; a <= end; a = add(a, MAX_DAYS)) { const b = add(a, MAX_DAYS - 1); ranges.push([a, b < end ? b : end]); }
    const errors: string[] = [];
    const all = async (name: string, path: (a: string, b: string) => string, pick: (x: any) => any) => {
      const rows: any[] = [];
      for (const [a, b] of ranges) {
        try { const v = pick(await this.json(path(a, b))); if (Array.isArray(v)) rows.push(...v); }
        catch (e) { errors.push(`${name}: ${e instanceof Error ? e.message : e}`); }
      }
      return rows;
    };
    const [days, sleeps, hrv] = await Promise.all([
      all("daily summary", (a, b) => `/usersummary-service/v2/dailysummaries?startDate=${a}&endDate=${b}`, (x) => x?.data),
      all("sleep", (a, b) => `/sleep-service/sleep/dailySleepSummariesByDate?startDate=${a}&endDate=${b}`, (x) => x),
      all("hrv", (a, b) => `/hrv-service/hrv/daily/${a}/${b}`, (x) => x?.hrvSummaries),
    ]);
    const out: Record<string, any> = {};
    const row = (d: any) => (d ? (out[d] ??= { date: d }) : null);
    const min = (s: any) => (typeof s === "number" ? Math.round(s / 60) : null);
    for (const d of days) {
      const r = row(d.calendarDate); if (!r) continue;
      const b = d.bodyBattery, s = d.stress;
      if (b) r.bodyBattery = { high: b.maxValue ?? null, low: b.minValue ?? null, latest: b.latestValue ?? null, charged: b.chargedValue ?? null, drained: b.drainedValue ?? null };
      if (s && s.avgLevel > 0) r.stress = { avg: s.avgLevel, max: s.maxLevel ?? null, qualifier: s.qualifier ?? null };
    }
    for (const s of sleeps) {
      const r = row(s.calendarDate); if (!r || !s.sleepTimeSeconds) continue;
      r.sleep = {
        totalMin: min(s.sleepTimeSeconds), deepMin: min(s.deepSleepSeconds), lightMin: min(s.lightSleepSeconds), remMin: min(s.remSleepSeconds), awakeMin: min(s.awakeSleepSeconds),
        score: s.sleepScores?.overall?.value ?? null, quality: s.sleepScores?.overall?.qualifierKey ?? null, needMin: s.sleepNeed?.actual ?? null,
        avgStress: s.avgSleepStress ?? null, avgRespiration: s.averageRespirationValue ?? null,
      };
    }
    for (const h of hrv) {
      const r = row(h.calendarDate); if (!r) continue;
      r.hrv = { lastNight: h.lastNightAvg ?? null, weekly: h.weeklyAvg ?? null, status: h.status ?? null, normalLow: h.baseline?.balancedLow ?? null, normalHigh: h.baseline?.balancedUpper ?? null };
    }
    return { days: Object.values(out).sort((a, b) => a.date.localeCompare(b.date)), errors };
  }
}
