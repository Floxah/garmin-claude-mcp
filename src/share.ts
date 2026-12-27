// A route as a GPX file behind a link that cannot be guessed, so that a phone can open it in Garmin Connect.
import { decode, type Point } from "./maps.ts";

type Store = { get(k: string): Promise<string | null>; put(k: string, v: string, o?: { expirationTtl?: number }): Promise<void> };
const YEAR = 366 * 86400;
const esc = (s: string) => s.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD]/g, "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })[c]!);

export function gpx(name: string, line: Point[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Sportcoach" xmlns="http://www.topografix.com/GPX/1/1">\n<metadata><name>${esc(name)}</name></metadata>\n<trk><name>${esc(name)}</name><type>running</type><trkseg>\n${line.map((p) => `<trkpt lat="${p[1].toFixed(5)}" lon="${p[0].toFixed(5)}"/>`).join("\n")}\n</trkseg></trk>\n</gpx>\n`;
}

/** Remembers the address of this worker; the tools run where it is not known. */
export async function rememberOrigin(kv: Store, url: URL) {
  if (url.pathname === "/mcp" && url.protocol === "https:" && (await kv.get("site:origin")) !== url.origin) await kv.put("site:origin", url.origin);
}

/** The same route keeps the same link, also after a change. */
export async function shareRoute(kv: Store, id: string, name: string, line: string): Promise<string> {
  const points = decode(line);
  if (points.length < 2 || points.some((p) => Math.abs(p[0]) > 180 || Math.abs(p[1]) > 90)) throw new Error("This is not a route");
  const origin = await kv.get("site:origin");
  if (!origin) throw new Error("The address of this connector is not known yet. Try again.");
  let token = await kv.get(`route:id:${id}`);
  if (!token) token = Array.from(crypto.getRandomValues(new Uint8Array(18)), (b) => "ABCDEFGHJKLMNPQRSTUVWXYZabcdefgh"[b & 31]).join("");
  await kv.put(`route:gpx:${token}`, JSON.stringify({ name, gpx: gpx(name, points) }), { expirationTtl: YEAR });
  await kv.put(`route:id:${id}`, token, { expirationTtl: YEAR });
  return `${origin}/route/${token}.gpx`;
}

export async function routeFile(kv: Store, path: string): Promise<Response | null> {
  if (!path.startsWith("/route/")) return null;
  const m = /^\/route\/([A-Za-z]{18})\.gpx$/.exec(path), d = m && (await kv.get(`route:gpx:${m[1]}`));
  if (!d) return new Response("Deze route bestaat niet meer. Maak in de app een nieuwe link.", { status: 404, headers: { "content-type": "text/plain;charset=utf-8" } });
  const { name, gpx: body } = JSON.parse(d), file = (name as string).normalize("NFD").replace(/[^A-Za-z0-9 ._-]+/g, "").trim() || "route";
  return new Response(body, { headers: { "content-type": "application/gpx+xml", "content-disposition": `attachment; filename="${file}.gpx"`, "cache-control": "no-store", "x-robots-tag": "noindex", "x-content-type-options": "nosniff", "referrer-policy": "no-referrer" } });
}
