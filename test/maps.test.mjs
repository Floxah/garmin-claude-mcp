import test from "node:test";
import assert from "node:assert/strict";
import { distance, encode, length, mapTiles, roundTrip, route, searchPlace, split, trimSpurs } from "../src/maps.ts";

const track = (coords, ascent = "3") => Response.json({ features: [{ properties: { "filtered ascend": ascent }, geometry: { type: "LineString", coordinates: coords } }] });
const lonlats = (url) => decodeURIComponent(new URL(url).searchParams.get("lonlats")).split("|").map((p) => p.split(",").map(Number));
// a made-up road network: straight lines with a point every ~50 m
const roads = (pts) => pts.flatMap((p, i) => { if (!i) return [[...p, 1]]; const a = pts[i - 1], n = Math.max(1, Math.round(distance(a, p) / 50)); return Array.from({ length: n }, (_, k) => [a[0] + ((p[0] - a[0]) * (k + 1)) / n, a[1] + ((p[1] - a[1]) * (k + 1)) / n, 1]); });

test("distance and polyline", () => {
  assert.ok(Math.abs(distance([4.3, 52.08], [4.3, 52.09]) - 1112) < 2);
  assert.equal(encode([[-120.2, 38.5], [-120.95, 40.7], [-126.453, 43.252]]), "_p~iF~ps|U_ulLnnqC_mqNvxq`@");
});

test("route gives one leg per pair of points and they add up", async (t) => {
  t.mock.method(globalThis, "fetch", async (u) => track(roads(lonlats(u))));
  const pts = [[4.3, 52.08], [4.31, 52.08], [4.31, 52.085]];
  const r = await route(pts);
  assert.equal(r.legs.length, 2);
  assert.ok(Math.abs(r.legs[0].meters - 684) < 5 && Math.abs(r.legs[1].meters - 556) < 5);
  assert.equal(r.meters, r.legs[0].meters + r.legs[1].meters);
  assert.equal(r.ascent, 3);
  await assert.rejects(route([[4.3, 52], [6.3, 52]]), /too far/);
});

test("route errors: no path is not the same as a broken service", async (t) => {
  const m = t.mock.method(globalThis, "fetch", async () => new Response("error: to-position not mapped in existing datafile", { status: 400 }));
  await assert.rejects(route([[4, 52], [4.01, 52]]), /No path/);
  m.mock.mockImplementation(async () => new Response("busy", { status: 503 }));
  await assert.rejects(route([[4, 52], [4.01, 52]]), /not available \(503\)/);
});

test("a loop closes at the start point: the way back is not taken for the way out", () => {
  const pts = [[4.3, 52.08], [4.31, 52.08], [4.31, 52.09], [4.3, 52.08]], line = roads(pts).map((c) => [c[0], c[1]]);
  const at = split(line, pts);
  assert.ok(at.every((v, i) => !i || v > at[i - 1]));
  assert.ok(distance(line[at[1]], pts[1]) < 30 && distance(line[at[2]], pts[2]) < 30);
});

test("side streets there and back are removed", () => {
  const a = [0, 0], b = [0.001, 0], s = [0.001, 0.001], c = [0.002, 0];
  const r = trimSpurs([a, b, s, b, c], [0, 2, 4]);
  assert.deepEqual(r, { line: [a, b, c], at: [0, 1, 2] });
});

test("round trip gets close to the length and starts and ends in the same place", async (t) => {
  // roads that are 60% longer than the crow flies
  t.mock.method(globalThis, "fetch", async (u) => track(roads(lonlats(u).flatMap((p, i, l) => (i ? [[(p[0] + l[i - 1][0]) / 2 + (p[1] - l[i - 1][1]) * 0.9, (p[1] + l[i - 1][1]) / 2 - (p[0] - l[i - 1][0]) * 0.35], p] : [p])))));
  const r = await roundTrip([4.3, 52.08], 5000, 45);
  assert.ok(Math.abs(r.meters - 5000) < 320, String(r.meters));
  assert.deepEqual(r.points[0], r.points.at(-1));
  assert.equal(r.legs.length, r.points.length - 1);
});

test("round trip tries another side when there is only sea", async (t) => {
  let n = 0;
  t.mock.method(globalThis, "fetch", async (u) => (n++ ? track(roads(lonlats(u))) : new Response("no track found")));
  assert.equal((await roundTrip([4.27, 52.11], 5000, 300)).bearing, 40);
  t.mock.restoreAll(); n = 0;
  t.mock.method(globalThis, "fetch", async () => { n++; return new Response("busy", { status: 503 }); });
  await assert.rejects(roundTrip([4.27, 52.11], 5000, 300), /not available/);
  assert.equal(n, 1); // a service that is down is not called again and again
});

test("tiles: image, no map there, and broken are told apart", async (t) => {
  t.mock.method(globalThis, "fetch", async (u) => (u.endsWith("/14/1/1.png") ? new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/png" } }) : new Response("", { status: u.endsWith("/2/2.png") ? 404 : 500 })));
  assert.deepEqual(await mapTiles(14, [{ x: 1, y: 1 }, { x: 2, y: 2 }, { x: 3, y: 3 }, { x: 99999, y: 1 }]), [
    { x: 1, y: 1, type: "image/png", data: "AQID" }, { x: 2, y: 2, empty: true }, { x: 3, y: 3, error: 500 }, { x: 99999, y: 1, empty: true }]);
});

test("tiles fall back to the other PDOK address", async (t) => {
  const used = [];
  t.mock.method(globalThis, "fetch", async (u) => { used.push(u); return u.includes("/kadaster/") ? new Response("", { status: 404 }) : new Response(new Uint8Array([1]), { headers: { "content-type": "image/png" } }); });
  assert.equal((await mapTiles(8, [{ x: 131, y: 84 }]))[0].data, "AQ==");
  assert.ok(used.every((u) => u.endsWith("/08/131/84.png")));
  used.length = 0; await mapTiles(8, [{ x: 131, y: 84 }]);
  assert.equal(used.length, 1); // remembers the address that worked
});

test("address search", async (t) => {
  t.mock.method(globalThis, "fetch", async (u) => { assert.equal(new URL(u).searchParams.get("q"), "Plein & 1"); return Response.json({ response: { docs: [{ weergavenaam: "Plein 1, Den Haag", centroide_ll: "POINT(4.3156 52.0802)" }, { weergavenaam: "stuk" }] } }); });
  assert.deepEqual(await searchPlace("Plein & 1"), [{ name: "Plein 1, Den Haag", lon: 4.3156, lat: 52.0802 }]);
  assert.ok(length([[4, 52], [4, 52]]) === 0);
});
