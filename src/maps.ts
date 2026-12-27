// Map tiles, address search (PDOK, the Netherlands) and running routes over real paths (OSRM at FOSSGIS, BRouter as a spare; OpenStreetMap data).
// The sport app cannot reach these sites itself, so it asks this connector. No keys needed; only fixed hosts are called.

export type Point = [number, number]; // [lon, lat]
export type Leg = { line: string; meters: number };

const AGENT = { "User-Agent": "garmin-claude-mcp (personal use)" };
const OSRM = "https://routing.openstreetmap.de/routed-foot/route/v1/foot"; // usage policy: at most one request per second
const BROUTER = "https://brouter.de/brouter";
const PROFILE = "hiking-mountain"; // foot profile: footpaths and cycleways, no motorways
// The first address is the one PDOK lists now, the second the one it used before.
const TILE_BASES = ["https://service.pdok.nl/kadaster/brt-achtergrondkaart/wmts/v2_0/standaard/EPSG:3857", "https://service.pdok.nl/brt/achtergrondkaart/wmts/v2_0/standaard/EPSG:3857"];
let tileBase = 0; // the address that worked last

export const MAX_TILES = 8;
export const MAX_POINTS = 25;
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

async function brouter(points: Point[], timeoutMs = 15_000): Promise<{ line: Point[]; ascent: number }> {
  const u = `${BROUTER}?lonlats=${points.map((p) => p.map((v) => v.toFixed(6)).join(",")).join("%7C")}&profile=${PROFILE}&alternativeidx=0&format=geojson`;
  const r = await fetch(u, { headers: AGENT, signal: AbortSignal.timeout(timeoutMs) });
  const text = await r.text();
  let f: any = null;
  try { f = JSON.parse(text)?.features?.[0]; } catch { /* BRouter answers errors as plain text */ }
  const line = f?.geometry?.coordinates;
  if (!r.ok || !Array.isArray(line) || line.length < 2) {
    throw new Error(/not mapped|no track|not found|island/i.test(text) ? "No path found between these points" : `Route service is not available (${r.status})`);
  }
  return { line: line.map((c: number[]) => [c[0], c[1]] as Point), ascent: Math.max(0, Number(f.properties?.["filtered ascend"]) || 0) };
}

type Found = { line: Point[]; at: number[]; ascent: number };

let nextOsrm = 0;
/** Waits for its turn, so that this connector stays within one request per second. */
async function turn() {
  const now = Date.now(), at = Math.max(now, nextOsrm); nextOsrm = at + 1050;
  if (at > now) await new Promise((r) => setTimeout(r, at - now));
}

async function osrm(points: Point[], maxOff: number, timeoutMs: number): Promise<Found> {
  await turn();
  const u = `${OSRM}/${points.map((p) => p.map((v) => v.toFixed(6)).join(",")).join(";")}?overview=false&steps=true&geometries=geojson&continue_straight=false`;
  const r = await fetch(u, { headers: AGENT, signal: AbortSignal.timeout(timeoutMs) });
  const d: any = await r.json().catch(() => null);
  if (d?.code === "NoRoute" || d?.code === "NoSegment") throw new Error("No path found between these points");
  const parts = d?.routes?.[0]?.legs;
  if (!r.ok || d?.code !== "Ok" || !Array.isArray(parts) || parts.length !== points.length - 1) throw new Error(`Route service is not available (${r.status})`);
  // a point in the sea or in the middle of a lake is pulled to a path far away: that is not what was asked
  if ((d.waypoints ?? []).some((w: any) => Number(w?.distance) > maxOff)) throw new Error("No path found between these points");
  const line: Point[] = [], at = [0];
  for (const leg of parts) {
    for (const step of leg.steps ?? []) for (const c of step.geometry?.coordinates ?? []) { const q = line[line.length - 1]; if (!q || q[0] !== c[0] || q[1] !== c[1]) line.push([c[0], c[1]]); }
    at.push(Math.max(0, line.length - 1));
  }
  if (line.length < 2) throw new Error("No path found between these points");
  return { line, at, ascent: 0 }; // OSRM knows no heights
}

/** The fast service first, the spare one only when the first is down. */
async function find(points: Point[], maxOff: number, until: number): Promise<Found> {
  const left = () => Math.max(1000, until - Date.now());
  try { return await osrm(points, maxOff, Math.min(8_000, left())); }
  catch (e) {
    if (/No path/.test(String(e))) throw e;
    try { const r = await brouter(points, Math.min(12_000, left())); return { ...r, at: split(r.line, points) }; }
    catch (e2) { throw /No path|not available/.test(String(e2)) ? e2 : new Error("Route service is not available (timeout)"); }
  }
}

/** Index on the line of every point, in order. */
export function split(line: Point[], points: Point[]): number[] {
  const at = [0];
  for (let i = 1; i < points.length - 1; i++) {
    let best = at[i - 1], bestD = Infinity, passed = false;
    for (let j = at[i - 1]; j < line.length; j++) {
      const d = distance(line[j], points[i]);
      if (d < bestD - 0.5) { best = j; bestD = d; passed = false; }
      else if (bestD < 40 && d > bestD + 400) { passed = true; }
      if (passed) break; // the route went past this point; a later visit belongs to another point
    }
    at.push(best);
  }
  return [...at, line.length - 1];
}

function legs(line: Point[], at: number[]): Leg[] {
  return at.slice(1).map((b, i) => { const part = line.slice(at[i], b + 1); if (part.length < 2) part.push(part[0]); return { line: encode(part), meters: Math.round(length(part)) }; });
}

export async function route(points: Point[]) {
  const straight = length(points);
  if (straight > MAX_STRAIGHT_KM * 1000) throw new Error(`Points are too far apart (more than ${MAX_STRAIGHT_KM} km)`);
  const { line, at, ascent } = await find(points, 300, Date.now() + 22_000);
  const l = legs(line, at);
  return { legs: l, meters: l.reduce((n, x) => n + x.meters, 0), ascent: Math.round(ascent) };
}

/** Removes the part where the route goes into a side street to reach a point and comes back the same way. */
export function trimSpurs(line: Point[], at: number[]): { line: Point[]; at: number[] } {
  const same = (a: Point, b: Point) => Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6;
  let L = line.slice(); const A = at.slice();
  for (let i = 1; i < A.length - 1; i++) {
    let k = 0;
    while (A[i] - k - 1 > A[i - 1] && A[i] + k + 1 < A[i + 1] && same(L[A[i] - k - 1], L[A[i] + k + 1])) k++;
    if (!k) continue;
    L = L.slice(0, A[i] - k).concat(L.slice(A[i] + k));
    A[i] -= k; for (let j = i + 1; j < A.length; j++) A[j] -= 2 * k;
  }
  return { line: L, at: A };
}

const move = ([lon, lat]: Point, bearing: number, m: number): Point => [lon + (m * Math.sin(rad(bearing))) / (111320 * Math.cos(rad(lat))), lat + (m * Math.cos(rad(bearing))) / 110574];

/** A loop of about the requested length. bearing: the side it goes to (0 = north). Another bearing gives another loop. */
export async function roundTrip(start: Point, meters: number, bearing: number) {
  const until = Date.now() + 22_000;
  let best: { line: Point[]; at: number[]; ascent: number; m: number; bearing: number } | null = null, last: unknown = null;
  let dir = bearing, radius = meters / (2 * Math.PI) / 1.25; // roads are about a quarter longer than the circle
  for (let i = 0; i < 6 && Date.now() < until - 3000; i++) {
    const centre = move(start, dir, radius);
    const pts: Point[] = [start, ...[90, 180, 270].map((a) => move(centre, dir + 180 + a, radius)), start];
    try {
      const r = await find(pts, 600, until);
      const t = trimSpurs(r.line, r.at), m = length(t.line);
      if (!best || Math.abs(m - meters) < Math.abs(best.m - meters)) best = { ...t, ascent: r.ascent, m, bearing: dir };
      if (Math.abs(m - meters) <= meters * 0.06) break;
      radius *= Math.min(1.8, Math.max(0.5, meters / Math.max(m, 1)));
    } catch (e) {
      last = e;
      if (best || !/No path/.test(String(e))) break;
      dir = (dir + 100) % 360; // the sea or a lake: try another side
    }
  }
  if (!best) throw last instanceof Error ? last : new Error("No loop found here");
  const l = legs(best.line, best.at);
  return { points: best.at.map((i) => best!.line[i].map((v) => Math.round(v * 1e5) / 1e5) as Point), legs: l, meters: l.reduce((n, x) => n + x.meters, 0), ascent: Math.round(best.ascent), bearing: Math.round(best.bearing) };
}
