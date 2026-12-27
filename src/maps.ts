// Map tiles, address search (PDOK, the Netherlands) and running routes over real paths (FOSSGIS: OSRM, and Valhalla for avoiding roads and as a spare; OpenStreetMap data).
// The sport app cannot reach these sites itself, so it asks this connector. No keys needed; only fixed hosts are called.

export type Point = [number, number]; // [lon, lat]
/** roads: where on the line a road starts, and its name (empty for a path without a name). */
export type Leg = { line: string; meters: number; roads: [number, string][] };

const AGENT = { "User-Agent": "garmin-claude-mcp (personal use)" };
const OSRM = "https://routing.openstreetmap.de/routed-foot/route/v1/foot"; // usage policy: at most one request per second
const VALHALLA = "https://valhalla1.openstreetmap.de/route"; // same policy
// The first address is the one PDOK lists now, the second the one it used before.
const TILE_BASES = ["https://service.pdok.nl/kadaster/brt-achtergrondkaart/wmts/v2_0/standaard/EPSG:3857", "https://service.pdok.nl/brt/achtergrondkaart/wmts/v2_0/standaard/EPSG:3857"];
let tileBase = 0; // the address that worked last

export const MAX_TILES = 8;
export const MAX_POINTS = 25;
const MAX_BLOCKS = 45; // keeps the address of the request under 8 KB
const MAX_STRAIGHT_KM = 60;

const rad = (d: number) => (d * Math.PI) / 180;
export function distance(a: Point, b: Point): number {
  const h = Math.sin(rad(b[1] - a[1]) / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(rad(b[0] - a[0]) / 2) ** 2;
  return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(h)));
}
export const length = (line: Point[]) => line.reduce((n, p, i) => (i ? n + distance(line[i - 1], p) : 0), 0);

/** Encoded polyline, 5 decimals (about 1 m), latitude first. */
export function encode(line: Point[]): string {
  let out = "", la = 0, lo = 0;
  const add = (v: number) => { let x = v < 0 ? ~(v << 1) : v << 1; while (x >= 0x20) { out += String.fromCharCode((0x20 | (x & 0x1f)) + 63); x >>= 5; } out += String.fromCharCode(x + 63); };
  for (const [lon, lat] of line) { const a = Math.round(lat * 1e5), b = Math.round(lon * 1e5); add(a - la); add(b - lo); la = a; lo = b; }
  return out;
}

function base64(buf: ArrayBuffer): string {
  const u = new Uint8Array(buf); let s = "";
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(s);
}

/** Tiles as base64. empty = no map there (outside the Netherlands); error = try again later. */
export async function mapTiles(z: number, tiles: { x: number; y: number }[]) {
  const n = 2 ** z;
  return Promise.all(tiles.map(async ({ x, y }) => {
    if (x >= n || y >= n) return { x, y, empty: true };
    let status = 0;
    for (const i of [tileBase, 1 - tileBase]) {
      try {
        const r = await fetch(`${TILE_BASES[i]}/${String(z).padStart(2, "0")}/${x}/${y}.png`, { headers: AGENT, signal: AbortSignal.timeout(12_000), cf: { cacheTtl: 604800, cacheEverything: true } } as RequestInit);
        const type = (r.headers.get("content-type") ?? "").split(";")[0];
        if (r.ok && /^image\/(png|jpeg)$/.test(type)) { tileBase = i; return { x, y, type, data: base64(await r.arrayBuffer()) }; }
        await r.body?.cancel();
        // an answer that is not "missing" wins, so a broken service is never shown as an empty map
        if (!status || status === 404 || status === 204) status = r.status;
      } catch { status = 599; }
    }
    return status === 404 || status === 204 ? { x, y, empty: true } : { x, y, error: status };
  }));
}

export async function searchPlace(query: string) {
  const u = new URL("https://api.pdok.nl/bzk/locatieserver/search/v3_1/free");
  u.search = new URLSearchParams({ q: query, rows: "6", fl: "weergavenaam,centroide_ll,type" }).toString();
  const r = await fetch(u.toString(), { headers: AGENT, signal: AbortSignal.timeout(12_000) });
  if (!r.ok) throw new Error(`Address search is not available (${r.status})`);
  const docs = ((await r.json()) as any)?.response?.docs;
  return (Array.isArray(docs) ? docs : []).flatMap((d: any) => {
    const m = /^POINT\((-?[\d.]+) (-?[\d.]+)\)$/.exec(String(d.centroide_ll ?? ""));
    return m ? [{ name: String(d.weergavenaam ?? "").slice(0, 120), lon: Number(m[1]), lat: Number(m[2]) }] : [];
  });
}

/** names[i] is the road from point i to the next. at: index of every requested point. */
type Found = { line: Point[]; names: string[]; at: number[] };
const NO_PATH = "No path found between these points";

const next: Record<string, number> = {};
/** Waits for its turn, so that this connector stays within one request per second for each service. */
async function turn(service: string) {
  const now = Date.now(), at = Math.max(now, next[service] ?? 0); next[service] = at + 1050;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

/** Joins pieces of road into one line without double points. */
function joiner() {
  const f: Found = { line: [], names: [], at: [0] };
  return {
    f,
    add(coords: number[][], name: string) {
      for (const c of coords) { const n = f.line.length, q = f.line[n - 1]; if (q && q[0] === c[0] && q[1] === c[1]) { f.names[n - 1] = name; continue; } f.line.push([c[0], c[1]]); f.names.push(name); }
    },
    point() { f.at.push(Math.max(0, f.line.length - 1)); },
  };
}

async function osrm(points: Point[], maxOff: number, timeoutMs: number): Promise<Found> {
  await turn("osrm");
  const u = `${OSRM}/${points.map((p) => p.map((v) => v.toFixed(6)).join(",")).join(";")}?overview=false&steps=true&geometries=geojson&continue_straight=false`;
  const r = await fetch(u, { headers: AGENT, signal: AbortSignal.timeout(timeoutMs) });
  const d: any = await r.json().catch(() => null);
  if (d?.code === "NoRoute" || d?.code === "NoSegment") throw new Error(NO_PATH);
  const parts = d?.routes?.[0]?.legs;
  if (!r.ok || d?.code !== "Ok" || !Array.isArray(parts) || parts.length !== points.length - 1) throw new Error(`Route service is not available (${r.status})`);
  // a point in the sea or in the middle of a lake is pulled to a path far away: that is not what was asked
  if ((d.waypoints ?? []).some((w: any) => Number(w?.distance) > maxOff)) throw new Error(NO_PATH);
  const j = joiner();
  for (const leg of parts) { for (const st of leg.steps ?? []) j.add(st.geometry?.coordinates ?? [], String(st.name ?? "")); j.point(); }
  if (j.f.line.length < 2) throw new Error(NO_PATH);
  return j.f;
}

export function decode(text: string, precision = 5): Point[] {
  const out: Point[] = [], f = 10 ** precision; let i = 0, la = 0, lo = 0;
  const get = () => { let r = 0, s = 0, c; do { c = text.charCodeAt(i++) - 63; if (!(c >= 0)) throw new Error("Line is damaged"); r |= (c & 31) << s; s += 5; } while (c >= 32); return r & 1 ? ~(r >> 1) : r >> 1; };
  while (i < text.length) { la += get(); lo += get(); out.push([lo / f, la / f]); }
  return out;
}

async function valhalla(points: Point[], maxOff: number, timeoutMs: number, exclude: Point[][] = []): Promise<Found> {
  await turn("valhalla");
  const loc = (p: Point) => ({ lat: Number(p[1].toFixed(6)), lon: Number(p[0].toFixed(6)) });
  const q: any = { locations: points.map(loc), costing: "pedestrian", directions_type: "maneuvers", units: "kilometers" };
  if (exclude.length) q.exclude_polygons = exclude.slice(0, MAX_BLOCKS).map((b) => b.map((p) => p.map((v) => Number(v.toFixed(5)))));
  const r = await fetch(`${VALHALLA}?json=${encodeURIComponent(JSON.stringify(q))}`, { headers: AGENT, signal: AbortSignal.timeout(timeoutMs) });
  const d: any = await r.json().catch(() => null), parts = d?.trip?.legs;
  if (r.status === 400 && (d?.error_code === 442 || d?.error_code === 171)) throw new Error(NO_PATH);
  if (!r.ok || !Array.isArray(parts) || parts.length !== points.length - 1) throw new Error(`Route service is not available (${r.status})`);
  const j = joiner();
  parts.forEach((leg: any, i: number) => {
    const c = decode(leg.shape, 6);
    if (!c.length || distance(c[0], points[i]) > maxOff || distance(c[c.length - 1], points[i + 1]) > maxOff) throw new Error(NO_PATH);
    for (const m of leg.maneuvers ?? []) j.add(c.slice(m.begin_shape_index, m.end_shape_index + 1), String(m.street_names?.[0] ?? ""));
    j.point();
  });
  if (j.f.line.length < 2) throw new Error(NO_PATH);
  return j.f;
}

/** Without roads to avoid the fast service first; the other one only when the first is down. */
async function find(points: Point[], maxOff: number, until: number, exclude: Point[][] = []): Promise<Found> {
  const left = () => Math.max(1000, Math.min(9_000, until - Date.now()));
  const clean = (e: unknown) => (/No path|not available/.test(String(e)) ? e : new Error("Route service is not available (timeout)"));
  if (exclude.length) return valhalla(points, maxOff, left(), exclude).catch((e) => { throw clean(e); });
  try { return await osrm(points, maxOff, left()); }
  catch (e) { if (/No path/.test(String(e))) throw e; return valhalla(points, maxOff, left()).catch((x) => { throw clean(x); }); }
}

/**
 * Road blocks: narrow triangles straight across the road, 14 m to both sides, so that the cycle path and the pavement beside it are closed too.
 * They stand in the middle of the pieces of the line and not on a crossing, so the road can still be crossed.
 */
export function blocks(line: Point[], max: number): Point[][] {
  const out: Point[][] = [], kx = 111320 * Math.cos(rad(line[0][1])), ky = 110574;
  for (let i = 1; i < line.length; i++) {
    const [a, b] = [line[i - 1], line[i]], d = distance(a, b); if (d < 6) continue;
    const ux = ((b[0] - a[0]) * kx) / d, uy = ((b[1] - a[1]) * ky) / d, n = Math.max(1, Math.round(d / 70));
    for (let k = 0; k < n; k++) {
      const t = (k + 0.5) / n, x = a[0] + t * (b[0] - a[0]), y = a[1] + t * (b[1] - a[1]);
      const at = (side: number, on: number): Point => [x + (-uy * side + ux * on) / kx, y + (ux * side + uy * on) / ky];
      out.push([at(14, 0), at(-14, -1.5), at(-14, 1.5)]);
    }
  }
  return out.length <= max ? out : Array.from({ length: max }, (_, i) => out[Math.floor(((i + 0.5) * out.length) / max)]);
}

/** The pieces of a route that still run along an avoided road. Crossing it is fine, and so is the part next to a fixed point. */
export function along(line: Point[], avoid: Point[][], fixed: Point[]): Point[][] {
  const k = 111320 * Math.cos(rad(line[0][1])), xy = (p: Point) => [p[0] * k, p[1] * 110574], roads = avoid.map((a) => a.map(xy));
  const near = (p: Point) => { const [x, y] = xy(p); return roads.some((r) => r.some((b, i) => { if (!i) return false; const a = r[i - 1], dx = b[0] - a[0], dy = b[1] - a[1], q = dx * dx + dy * dy, t = q ? Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / q)) : 0; return Math.hypot(x - a[0] - t * dx, y - a[1] - t * dy) < 13; })); };
  const out: Point[][] = []; let run: Point[] = [];
  const end = () => { if (run.length > 1 && length(run) > 45) out.push(run); run = []; };
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1], b = line[i], n = Math.max(1, Math.ceil(distance(a, b) / 10));
    for (let s = 0; s < n; s++) { const p: Point = [a[0] + ((b[0] - a[0]) * s) / n, a[1] + ((b[1] - a[1]) * s) / n]; if (near(p) && !fixed.some((f) => distance(f, p) < 60)) run.push(p); else end(); }
  }
  end();
  return out;
}

function legs(f: Found): Leg[] {
  return f.at.slice(1).map((b, i) => {
    const a = f.at[i], part = f.line.slice(a, b + 1); if (part.length < 2) part.push(part[0]);
    const roads: [number, string][] = [];
    for (let k = a; k < Math.max(b, a + 1); k++) { const n = (f.names[k] ?? "").slice(0, 60); if (!roads.length || roads[roads.length - 1][1] !== n) roads.push([k - a, n]); }
    return { line: encode(part), meters: Math.round(length(part)), roads };
  });
}
const total = (l: Leg[]) => l.reduce((n, x) => n + x.meters, 0);

/** avoid: lines of roads that the route should not follow. avoided is false when that did not work out completely. */
export async function route(points: Point[], avoid: Point[][] = []) {
  if (length(points) > MAX_STRAIGHT_KM * 1000) throw new Error(`Points are too far apart (more than ${MAX_STRAIGHT_KM} km)`);
  const until = Date.now() + 22_000, exclude = avoid.flatMap((a) => blocks(a, Math.max(2, Math.floor(30 / avoid.length))));
  let best: Found | null = null, bestM = Infinity;
  for (let i = 0; i < 3 && (!i || Date.now() < until - 4000); i++) {
    let f: Found; try { f = await find(points, 300, until, exclude); } catch (e) { if (best) break; throw e; }
    const runs = avoid.length ? along(f.line, avoid, points) : [], m = runs.reduce((n, x) => n + length(x), 0);
    if (m < bestM) { best = f; bestM = m; }
    if (!runs.length) break;
    exclude.push(...runs.flatMap((x) => blocks(x, 6))); // a path beside the road: leave that out as well
  }
  const l = legs(best!);
  return { legs: l, meters: total(l), avoided: !bestM };
}

/** Removes the part where the route goes into a side street to reach a point and comes back the same way. */
export function trimSpurs(f: Found): Found {
  const same = (a: Point, b: Point) => Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6;
  let L = f.line.slice(), N = f.names.slice(); const A = f.at.slice();
  for (let i = 1; i < A.length - 1; i++) {
    let k = 0;
    while (A[i] - k - 1 > A[i - 1] && A[i] + k + 1 < A[i + 1] && same(L[A[i] - k - 1], L[A[i] + k + 1])) k++;
    if (!k) continue;
    L = L.slice(0, A[i] - k).concat(L.slice(A[i] + k)); N = N.slice(0, A[i] - k).concat(N.slice(A[i] + k));
    A[i] -= k; for (let j = i + 1; j < A.length; j++) A[j] -= 2 * k;
  }
  return { line: L, names: N, at: A };
}

const move = ([lon, lat]: Point, bearing: number, m: number): Point => [lon + (m * Math.sin(rad(bearing))) / (111320 * Math.cos(rad(lat))), lat + (m * Math.cos(rad(bearing))) / 110574];

/** A loop of about the requested length. bearing: the side it goes to (0 = north). Another bearing gives another loop. */
export async function roundTrip(start: Point, meters: number, bearing: number, avoid: Point[][] = []) {
  const until = Date.now() + 24_000, exclude = avoid.flatMap((a) => blocks(a, Math.max(2, Math.floor(30 / avoid.length))));
  let best: { f: Found; score: number; bad: number; bearing: number } | null = null, last: unknown = null;
  let dir = bearing, radius = meters / (2 * Math.PI) / 1.25; // roads are about a quarter longer than the circle
  for (let i = 0; i < 7 && (!i || Date.now() < until - 4000); i++) {
    const centre = move(start, dir, radius);
    const pts: Point[] = [start, ...[90, 180, 270].map((a) => move(centre, dir + 180 + a, radius)), start];
    try {
      const f = trimSpurs(await find(pts, 600, until, exclude)), m = length(f.line);
      const runs = avoid.length ? along(f.line, avoid, [start]) : [], bad = runs.reduce((n, x) => n + length(x), 0), off = Math.abs(m - meters) / meters;
      if (!best || off + bad / 100 < best.score) best = { f, score: off + bad / 100, bad, bearing: dir };
      if (off <= 0.06 && !bad) break;
      exclude.push(...runs.flatMap((x) => blocks(x, 5)));
      if (off > 0.06) radius *= Math.min(1.8, Math.max(0.5, meters / Math.max(m, 1)));
    } catch (e) {
      last = e;
      if (best || !/No path/.test(String(e))) break;
      dir = (dir + 100) % 360; // the sea or a lake: try another side
    }
  }
  if (!best) throw last instanceof Error ? last : new Error("No loop found here");
  const { f } = best, l = legs(f);
  return { points: f.at.map((i) => f.line[i].map((v) => Math.round(v * 1e5) / 1e5) as Point), legs: l, meters: total(l), bearing: Math.round(best.bearing), avoided: !best.bad };
}
