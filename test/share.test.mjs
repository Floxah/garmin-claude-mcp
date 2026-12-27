import test from "node:test";
import assert from "node:assert/strict";
import { encode } from "../src/maps.ts";
import { rememberOrigin, routeFile, shareRoute } from "../src/share.ts";

const kv = () => { const m = new Map(); return { m, get: async (k) => m.get(k) ?? null, put: async (k, v) => { m.set(k, v); } }; };
const line = encode([[4.3, 52.08], [4.31, 52.09]]);

test("a route gets a link that stays the same and serves the newest version", async () => {
  const s = kv();
  await assert.rejects(shareRoute(s, "r1", "Rondje", line), /address/);
  await rememberOrigin(s, new URL("https://x.example.workers.dev/mcp"));
  await rememberOrigin(s, new URL("https://other.example.workers.dev/authorize"));
  const a = await shareRoute(s, "r1", "Rondje <1> & 'zo'", line), b = await shareRoute(s, "r1", "Café", line), c = await shareRoute(s, "r2", "Ander", line);
  assert.equal(a, b); assert.notEqual(a, c); assert.match(a, /^https:\/\/x\.example\.workers\.dev\/route\/[A-Za-z]{18}\.gpx$/);
  const r = await routeFile(s, new URL(b).pathname), t = await r.text();
  assert.equal(r.headers.get("content-disposition"), 'attachment; filename="Cafe.gpx"');
  assert.equal(r.headers.get("content-type"), "application/gpx+xml");
  assert.ok(t.includes('<trkpt lat="52.08000" lon="4.30000"/>') && t.includes("<name>Café</name>"));
});

test("names cannot break the file, wrong links give 404, other pages are left alone", async () => {
  const s = kv(); await rememberOrigin(s, new URL("https://x.dev/mcp"));
  const t = await (await routeFile(s, new URL(await shareRoute(s, "a", "<b>&\u0001", line)).pathname)).text();
  assert.ok(t.includes("<name>&lt;b&gt;&amp;</name>"));
  assert.equal((await routeFile(s, "/route/AAAAAAAAAAAAAAAAAA.gpx")).status, 404);
  assert.equal((await routeFile(s, "/route/../login")).status, 404);
  assert.equal(await routeFile(s, "/authorize"), null);
  await assert.rejects(shareRoute(s, "b", "x", encode([[4, 52]])), /not a route/);
});
