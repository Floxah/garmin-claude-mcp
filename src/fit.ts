// Small FIT reader for the few messages the coach needs.
// Field numbers come from the official Garmin FIT SDK, except message 140: that one is undocumented
// (fields 4, 9 and 20 were worked out by the community) and Garmin removes it from files it sends to partners.

type Value = number | string | number[] | undefined;
export type FitMessage = Record<number, Value>;

const SESSION = 18, LAP = 19, WORKOUT_STEP = 27, FIRSTBEAT = 140;

// base type (low 5 bits) -> [bytes, invalid value]
const BASE: Record<number, [number, number]> = {
  0: [1, 0xff], 1: [1, 0x7f], 2: [1, 0xff], 3: [2, 0x7fff], 4: [2, 0xffff], 5: [4, 0x7fffffff], 6: [4, 0xffffffff],
  10: [1, 0], 11: [2, 0], 12: [4, 0], 13: [1, 0xff],
};

function readOne(dv: DataView, p: number, base: number, le: boolean): number {
  switch (base) {
    case 1: return dv.getInt8(p);
    case 3: return dv.getInt16(p, le);
    case 4: case 11: return dv.getUint16(p, le);
    case 5: return dv.getInt32(p, le);
    case 6: case 12: return dv.getUint32(p, le);
    default: return dv.getUint8(p);
  }
}

function readField(dv: DataView, p: number, size: number, baseType: number, le: boolean): Value {
  const base = baseType & 0x1f;
  if (base === 7) {
    const bytes = new Uint8Array(dv.buffer, dv.byteOffset + p, size);
    const end = bytes.indexOf(0);
    return new TextDecoder().decode(end < 0 ? bytes : bytes.subarray(0, end)).trim() || undefined;
  }
  const def = BASE[base];
  if (!def || size % def[0]) return undefined; // 64-bit and float fields are not needed here
  const values: number[] = [];
  for (let i = 0; i < size; i += def[0]) {
    const v = readOne(dv, p + i, base, le);
    if (v !== def[1]) values.push(v);
  }
  return size === def[0] ? values[0] : values.length ? values : undefined;
}

/** Reads the wanted global messages. Stops quietly at a damaged or cut-off record. */
export function readFit(buf: ArrayBuffer, wanted: number[]): Record<number, FitMessage[]> {
  const u8 = new Uint8Array(buf), dv = new DataView(buf);
  if (u8.length < 14 || String.fromCharCode(u8[8], u8[9], u8[10], u8[11]) !== ".FIT") throw new Error("Not a FIT file");
  const out: Record<number, FitMessage[]> = Object.fromEntries(wanted.map((n) => [n, []]));
  const defs: Record<number, { le: boolean; global: number; fields: { num: number; size: number; base: number }[]; size: number }> = {};
  const end = Math.min(u8.length, u8[0] + dv.getUint32(4, true));
  let o = u8[0];
  try {
    while (o < end) {
      const h = u8[o++];
      if (!(h & 0x80) && h & 0x40) {
        const le = u8[o + 1] === 0, global = dv.getUint16(o + 2, le), n = u8[o + 4];
        o += 5;
        const fields = [];
        let size = 0;
        for (let i = 0; i < n; i++, o += 3) { fields.push({ num: u8[o], size: u8[o + 1], base: u8[o + 2] }); size += u8[o + 1]; }
        if (h & 0x20) for (let k = u8[o++]; k > 0; k--, o += 3) size += u8[o + 1];
        defs[h & 0x0f] = { le, global, fields, size };
        continue;
      }
      const def = defs[h & 0x80 ? (h >> 5) & 3 : h & 0x0f];
      if (!def || o + def.size > end) break;
      if (out[def.global]) {
        const msg: FitMessage = {};
        let p = o;
        for (const f of def.fields) { msg[f.num] = readField(dv, p, f.size, f.base, def.le); p += f.size; }
        out[def.global].push(msg);
      }
      o += def.size;
    }
  } catch (e) {
    if (!(e instanceof RangeError)) throw e;
  }
  return out;
}

const num = (v: Value) => (typeof v === "number" ? v : undefined);
const round = (v: number | undefined, d = 0) => (v == null ? null : Math.round(v * 10 ** d) / 10 ** d);
const INTENSITY = ["active", "rest", "warmup", "cooldown", "recovery", "interval", "other"];
const EFFECT = ["none", "minor", "maintaining", "improving", "highly improving", "overreaching"];
const effect = (v: number | undefined) => (v == null ? null : { value: round(v, 1), label: EFFECT[Math.min(5, Math.max(0, Math.floor(v)))] });
const pace = (metersPerSec: number) => Math.round(1000 / metersPerSec);

function target(step: FitMessage | undefined) {
  if (!step) return null;
  const type = num(step[3]), low = num(step[5]), high = num(step[6]);
  if (!low || !high) return null;
  if (type === 0 || type === 12) return { type: "pace" as const, fastSecPerKm: pace(high / 1000), slowSecPerKm: pace(low / 1000) };
  if ((type === 1 || type === 13) && low > 100) return { type: "hr" as const, low: low - 100, high: high - 100 };
  return null;
}

/** Laps added up per workout step, so "4x 20 s" gives one row per repetition even with auto lap on. */
function stepResults(laps: FitMessage[], steps: FitMessage[]) {
  const byIndex = new Map(steps.map((s) => [num(s[254]), s]));
  const groups: { index: number; laps: FitMessage[] }[] = [];
  for (const lap of laps) {
    const index = num(lap[71]);
    if (index == null) continue;
    const last = groups[groups.length - 1];
    if (last && last.index === index) last.laps.push(lap);
    else groups.push({ index, laps: [lap] });
  }
  return groups.map(({ index, laps: l }, i) => {
    const step = byIndex.get(index);
    const sum = (f: number, scale: number) => l.reduce((t, x) => t + (num(x[f]) ?? 0), 0) / scale;
    const secs = sum(8, 1000) || sum(7, 1000), meters = sum(9, 100);
    const withHr = l.filter((x) => num(x[15]));
    const hrTime = withHr.reduce((t, x) => t + (num(x[8]) ?? 0), 0);
    const avgHr = hrTime ? withHr.reduce((t, x) => t + num(x[15])! * (num(x[8]) ?? 0), 0) / hrTime : undefined;
    const maxHr = Math.max(0, ...l.map((x) => num(x[16]) ?? 0));
    const secPerKm = secs && meters >= 10 ? Math.round((secs / meters) * 1000) : null;
    const t = target(step);
    const value = t?.type === "hr" ? avgHr : secPerKm;
    return {
      n: i + 1,
      name: step?.[0] ?? step?.[8] ?? null,
      kind: INTENSITY[num(step?.[7]) ?? num(l[0][23]) ?? -1] ?? null,
      secs: round(secs), meters: round(meters), secPerKm, avgHr: round(avgHr), maxHr: maxHr || null,
      target: t,
      result: !t || value == null ? null
        : t.type === "hr" ? (value < t.low ? "below" : value > t.high ? "above" : "on target")
        : value < t.fastSecPerKm ? "faster" : value > t.slowSecPerKm ? "slower" : "on target",
    };
  });
}

/** Training effect, recovery time and the result per workout step. */
export function activityMetrics(buf: ArrayBuffer) {
  const m = readFit(buf, [SESSION, LAP, WORKOUT_STEP, FIRSTBEAT]);
  const session = m[SESSION][0] ?? {}, fb = m[FIRSTBEAT][m[FIRSTBEAT].length - 1] ?? {};
  const tenth = (v: Value) => (num(v) == null ? undefined : num(v)! / 10);
  const recoveryMin = num(fb[9]);
  const load = num(session[168]);
  return {
    aerobicTrainingEffect: effect(tenth(session[24]) ?? tenth(fb[4])),
    anaerobicTrainingEffect: effect(tenth(session[137]) ?? tenth(fb[20])),
    garminTrainingLoad: load == null ? null : round(load / 65536),
    recoveryTimeHours: recoveryMin == null ? null : round(recoveryMin / 60, 1),
    steps: stepResults(m[LAP], m[WORKOUT_STEP]),
  };
}

/** First .fit file in a ZIP (Garmin delivers original files zipped). */
export async function fitFromZip(buf: ArrayBuffer): Promise<ArrayBuffer> {
  const u8 = new Uint8Array(buf), dv = new DataView(buf);
  let e = u8.length - 22;
  while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error("Not a ZIP file");
  let p = dv.getUint32(e + 16, true);
  for (let i = dv.getUint16(e + 10, true); i > 0; i--) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true), size = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true), skip = dv.getUint16(p + 30, true) + dv.getUint16(p + 32, true);
    const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nameLen));
    if (/\.fit$/i.test(name)) {
      const h = dv.getUint32(p + 42, true);
      const start = h + 30 + dv.getUint16(h + 26, true) + dv.getUint16(h + 28, true);
      const data = buf.slice(start, start + size);
      if (method === 0) return data;
      if (method === 8) return new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).arrayBuffer();
      throw new Error(`Unsupported ZIP compression ${method}`);
    }
    p += 46 + nameLen + skip;
  }
  throw new Error("No FIT file in the ZIP");
}
