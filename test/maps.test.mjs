import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { along, blocks, decode, distance, encode, length, mapTiles, roundTrip, route, searchPlace, shape, townAt, trimSpurs } from "../src/maps.ts";

const isOsrm = (u) => u.startsWith("https://routing.openstreetmap.de/routed-foot/");
const lonlats = (url) => (isOsrm(url) ? new URL(url).pathname.split("/").pop().split(";").map((p) => p.split(",").map(Number)) : JSON.parse(new URL(url).searchParams.get("json")).locations.map((p) => [p.lon, p.lat]));
const osrm = (parts, off = 1) => Response.json({ code: "Ok", waypoints: [{ distance: off }], routes: [{ legs: parts.map((c) => ({ steps: [{ geometry: { coordinates: c } }, { geometry: { coordinates: [c.at(-1), c.at(-1)] } }] })) }] });
const legsOf = (u, via = () => []) => { const l = lonlats(u); return l.slice(1).map((p, i) => roads([l[i], ...via(l[i], p), p]).map((c) => [c[0], c[1]])); };
const enc6 = (c) => encode(c.map((p) => [p[0] * 10, p[1] * 10]));
const valhalla = (parts, name = "Kade") => Response.json({ trip: { status: 0, legs: parts.map((c) => ({ shape: enc6(c), maneuvers: [{ street_names: [name], begin_shape_index: 0, end_shape_index: c.length - 1 }, { begin_shape_index: c.length - 1, end_shape_index: c.length - 1 }] })) } });
// the wait of one second between requests is tested apart; here the clock of the wait runs at once
const realTimeout = globalThis.setTimeout;
beforeEach(() => { globalThis.setTimeout = (f, ms, ...a) => realTimeout(f, ms > 900 && ms <= 7000 ? 0 : ms, ...a); });
// a made-up road network: straight lines with a point every ~50 m
const roads = (pts) => pts.flatMap((p, i) => { if (!i) return [[...p, 1]]; const a = pts[i - 1], n = Math.max(1, Math.round(distance(a, p) / 50)); return Array.from({ length: n }, (_, k) => [a[0] + ((p[0] - a[0]) * (k + 1)) / n, a[1] + ((p[1] - a[1]) * (k + 1)) / n, 1]); });

test("distance and polyline", () => {
  assert.ok(Math.abs(distance([4.3, 52.08], [4.3, 52.09]) - 1112) < 2);
  assert.equal(encode([[-120.2, 38.5], [-120.95, 40.7], [-126.453, 43.252]]), "_p~iF~ps|U_ulLnnqC_mqNvxq`@");
});

test("the spare service takes over and gives the same legs", async (t) => {
  t.mock.method(globalThis, "fetch", async (u) => (isOsrm(u) ? new Response("busy", { status: 503 }) : valhalla(legsOf(u))));
  const r = await route([[4.3, 52.08], [4.31, 52.08], [4.31, 52.085]]);
  assert.equal(r.legs.length, 2);
  assert.ok(Math.abs(r.legs[0].meters - 684) < 5 && Math.abs(r.legs[1].meters - 556) < 5);
  assert.equal(r.meters, r.legs[0].meters + r.legs[1].meters);
  assert.deepEqual(r.legs[0].roads, [[0, "Kade"]]);
  await assert.rejects(route([[4.3, 52], [6.3, 52]]), /too far/);
});

test("names of roads belong to the right piece of the line", async (t) => {
  t.mock.method(globalThis, "fetch", async () => Response.json({ code: "Ok", waypoints: [], routes: [{ legs: [{ steps: [{ name: "A", geometry: { coordinates: [[4, 52], [4.001, 52], [4.002, 52]] } }, { name: "B", geometry: { coordinates: [[4.002, 52], [4.002, 52.001]] } }, { name: "B", geometry: { coordinates: [[4.002, 52.001], [4.002, 52.001]] } }] }] }] }));
  assert.deepEqual((await route([[4, 52], [4.002, 52.001]])).legs[0].roads, [[0, "A"], [2, "B"]]);
});

test("an avoided road is left out, and so is the path beside it", async (t) => {
  const road = [[4.3, 52.08], [4.304, 52.08], [4.308, 52.08], [4.312, 52.08]], asked = [];
  t.mock.method(globalThis, "fetch", async (u) => {
    assert.ok(!isOsrm(u)); const q = JSON.parse(new URL(u).searchParams.get("json")); asked.push(q.exclude_polygons.length);
    const off = asked.length === 1 ? 0.00006 : 0.002; // first the cycle path 7 m beside it, then really another road
    return valhalla(legsOf(u, (a, b) => [[a[0], a[1] + off], [b[0], b[1] + off]]));
  });
  const r = await route([[4.3, 52.08], [4.312, 52.08]], [road]);
  assert.ok(asked.length === 2 && asked[1] > asked[0]);
  assert.equal(r.avoided, true);
  assert.ok(r.meters > 1100);
});

test("crossing an avoided road is fine; road blocks stand between crossings and close the whole width", () => {
  const road = [[4.3, 52.08], [4.304, 52.08], [4.308, 52.08]];
  assert.equal(along([[4.302, 52.078], [4.302, 52.082]], [road], []).length, 0);
  assert.equal(along(road, [road], []).length, 1);
  assert.equal(along([[4.3, 52.08], [4.3005, 52.08], [4.3005, 52.083]], [road], [[4.3, 52.08]]).length, 0); // the start itself
  const m = blocks(road, 50); assert.ok(m.length === 8 && m.every((b) => b.every((p) => road.every((q) => distance(p, q) > 25))));
  assert.ok(m.every((b) => Math.abs(distance(b[0], b[1]) - 28) < 1 && b[0][1] > 52.08 && b[1][1] < 52.08));
  assert.equal(blocks(road, 3).length, 3);
  assert.ok(distance(decode(encode(road))[2], road[2]) < 1);
});

test("a loop that avoids a road is asked again until it does", async (t) => {
  let n = 0; const seen = [];
  t.mock.method(globalThis, "fetch", async (u) => { n++; seen.push(JSON.parse(new URL(u).searchParams.get("json")).exclude_polygons.length); return valhalla(legsOf(u, (a, b) => (n > 2 ? [[(a[0] + b[0]) / 2 + (b[1] - a[1]) * 0.5, (a[1] + b[1]) / 2 - (b[0] - a[0]) * 0.2]] : []))); });
  const first = await roundTrip([4.3, 52.08], 5000, 45, [[[4.2, 52], [4.2001, 52]]]);
  const road = decode(first.legs[1].line); n = 0; seen.length = 0;
  const r = await roundTrip([4.3, 52.08], 5000, 45, [road]);
  assert.equal(r.avoided, true); assert.ok(n >= 3 && seen[2] > seen[0]);
  assert.equal(along(decode(encode(r.legs.flatMap((l) => decode(l.line)))), [road], [[4.3, 52.08]]).length, 0);
});

test("the fast service gives exact legs; the spare one is not used", async (t) => {
  const used = [];
  t.mock.method(globalThis, "fetch", async (u) => { used.push(u); return osrm(legsOf(u)); });
  const r = await route([[4.3, 52.08], [4.31, 52.08], [4.3, 52.08]]); // there and back over the same road
  assert.ok(Math.abs(r.legs[0].meters - 684) < 5 && Math.abs(r.legs[1].meters - 684) < 5);
  assert.ok(used.length === 1 && isOsrm(used[0]));
});

test("route errors: no path is not the same as a broken service", async (t) => {
  let n = 0;
  const m = t.mock.method(globalThis, "fetch", async () => { n++; return Response.json({ code: "NoRoute" }, { status: 400 }); });
  await assert.rejects(route([[4, 52], [4.01, 52]]), /No path/);
  assert.equal(n, 1);
  m.mock.mockImplementation(async (u) => osrm(legsOf(u), 4000)); // a point in the sea
  await assert.rejects(route([[4, 52], [4.01, 52]]), /No path/);
  m.mock.mockImplementation(async () => new Response("busy", { status: 503 }));
  await assert.rejects(route([[4, 52], [4.01, 52]]), /not available \(503\)/);
  m.mock.mockImplementation(async () => new Response("slow down", { status: 429 }));
  await assert.rejects(route([[4, 52], [4.01, 52]]), /busy \(429\)/);
  m.mock.mockImplementation(async () => { throw new DOMException("The operation was aborted due to timeout", "TimeoutError"); });
  await assert.rejects(route([[4, 52], [4.01, 52]]), /not available/);
});

test("at most one request per second goes to the fast service", async (t) => {
  const waits = []; globalThis.setTimeout = (f, ms) => { waits.push(ms); return realTimeout(f, 0); };
  t.mock.method(globalThis, "fetch", async (u) => osrm(legsOf(u)));
  await Promise.all([1, 2, 3].map(() => route([[4, 52], [4.01, 52]])));
  assert.ok(waits.at(-1) - waits.at(-2) >= 1000, String(waits));
});

test("side streets there and back are removed", () => {
  const a = [0, 0], b = [0.001, 0], s = [0.001, 0.001], c = [0.002, 0];
  assert.deepEqual(trimSpurs({ line: [a, b, s, b, c], names: ["1", "2", "2", "3", ""], at: [0, 2, 4] }), { line: [a, b, c], names: ["1", "3", ""], at: [0, 1, 2] });
});

test("round trip gets close to the length and starts and ends in the same place", async (t) => {
  // roads that are 60% longer than the crow flies
  t.mock.method(globalThis, "fetch", async (u) => osrm(legsOf(u, (a, b) => [[(b[0] + a[0]) / 2 + (b[1] - a[1]) * 0.9, (b[1] + a[1]) / 2 - (b[0] - a[0]) * 0.35]])));
  const r = await roundTrip([4.3, 52.08], 5000, 45);
  assert.ok(Math.abs(r.meters - 5000) < 320, String(r.meters));
  assert.deepEqual(r.points[0], r.points.at(-1));
  assert.equal(r.legs.length, r.points.length - 1);
});

test("round trip tries another side when there is only sea", async (t) => {
  let n = 0;
  t.mock.method(globalThis, "fetch", async (u) => (n++ ? osrm(legsOf(u)) : Response.json({ code: "NoSegment" }, { status: 400 })));
  assert.equal((await roundTrip([4.27, 52.11], 5000, 300)).bearing, 40);
  t.mock.restoreAll(); n = 0;
  t.mock.method(globalThis, "fetch", async () => { n++; return new Response("busy", { status: 503 }); });
  await assert.rejects(roundTrip([4.27, 52.11], 5000, 300), /not available/);
  assert.equal(n, 4); // both services, each with one second try: a service that is down is not called again and again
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

test("too many requests: waits and tries again, then the spare service", async (t) => {
  let n = 0; const used = [];
  t.mock.method(globalThis, "fetch", async (u) => { used.push(isOsrm(u)); return n++ ? osrm(legsOf(u)) : new Response("", { status: 429, headers: { "retry-after": "2" } }); });
  assert.equal((await route([[4.3, 52.08], [4.31, 52.08]])).legs.length, 1);
  assert.deepEqual(used, [true, true]);
});

test("a loop past a place goes through it and keeps its length", async (t) => {
  t.mock.method(globalThis, "fetch", async (u) => osrm(legsOf(u)));
  const via = [4.32, 52.085], start = [4.3, 52.08];
  for (const side of [90, 270]) {
    const r = await roundTrip(start, 6000, side, [], [via]);
    assert.ok(r.points.some((p) => distance(p, via) < 5)); assert.ok(Math.abs(r.meters - 6000) < 500, String(r.meters));
  }
  const far = await roundTrip(start, 3000, 90, [], [[4.36, 52.08]]); // 4 km away: longer than asked, but it does get there
  assert.ok(far.points.some((p) => distance(p, [4.36, 52.08]) < 5) && far.meters > 8000);
  const l = shape(start, 90, 900, [via]), q = shape(start, 270, 900, [via]);
  assert.deepEqual(l.pts[l.keep[0]], via); assert.notDeepEqual(l.pts, q.pts);
  assert.equal(shape(start, 90, 900, [via, [4.31, 52.09]]).keep.length, 2);
});

test("town at a point, with its everyday name", async (t) => {
  t.mock.method(globalThis, "fetch", async (u) => { assert.ok(u.includes("/reverse?lat=52.08190&lon=4.29347&type=woonplaats")); return Response.json({ response: { docs: [{ woonplaatsnaam: "'s-Gravenhage" }] } }); });
  assert.equal(await townAt([4.29347, 52.0819]), "Den Haag");
  t.mock.restoreAll(); t.mock.method(globalThis, "fetch", async () => Response.json({ response: { docs: [] } }));
  assert.equal(await townAt([121.5, 25]), null);
});
