# garmin-claude-mcp

Connect your Garmin training data to Claude, and let Claude push structured workouts back to your watch. Free to run. No subscription.

Claude reads your recent activities and wellness data, designs a workout, and writes it to your intervals.icu calendar. Intervals.icu syncs it to Garmin Connect, and it lands on your watch.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/AudiFykse/garmin-claude-mcp)

## Why it works this way

Garmin's API for writing workouts is only open to companies. Unofficial libraries that log in with your Garmin password exist, but Garmin has broken them before by changing its auth flow. Since October 2026 Garmin does offer a [Personal API](https://developer.garmin.com/gc-developer-program/personal/personal-api) for reading your own data; this connector can use it for a few extra numbers, see [Extra Garmin data](#extra-garmin-data-optional).

Intervals.icu has an official Garmin partnership that predates the program closing. It already syncs both directions, including pushing planned workouts to your watch. It also has a documented API with a personal key. So Claude talks to intervals.icu, and intervals.icu talks to Garmin. Your Garmin password never leaves Garmin.

## What you need

- A Garmin device syncing to Garmin Connect
- A free [intervals.icu](https://intervals.icu) account with Garmin connected under Settings > Integrations, and **"Upload planned workouts" turned on**
- Your intervals.icu API key and athlete id, both under Settings > Developer Settings
- A free Cloudflare account

If "Upload planned workouts" is off, everything below will work perfectly and nothing will ever reach your watch. Check it first.

## Setup

### Option 1: Deploy button

1. Click the button above. Cloudflare forks this repo to your GitHub, provisions the KV namespace and Durable Object, and prompts you for three secrets.
2. Fill in `INTERVALS_API_KEY`, `INTERVALS_ATHLETE_ID`, and `MCP_PASSWORD`. Generate the password with `openssl rand -hex 32`.
3. Deploy. You get a URL like `https://garmin-claude-mcp.<subdomain>.workers.dev`.

### Option 2: Manual

```bash
git clone https://github.com/AudiFykse/garmin-claude-mcp
cd garmin-claude-mcp
npm install

npx wrangler kv namespace create OAUTH_KV
# paste the printed id into wrangler.jsonc

npx wrangler secret put INTERVALS_API_KEY
npx wrangler secret put INTERVALS_ATHLETE_ID
npx wrangler secret put MCP_PASSWORD

npm run deploy
```

### Connect it to Claude

In claude.ai, go to Settings > Connectors > Add custom connector. Name it **GarminMCP** (exactly, so the Basekamp training app finds it) and enter your worker URL **with `/mcp` on the end**:

```
https://garmin-claude-mcp.<subdomain>.workers.dev/mcp
```

That path matters. OAuth discovery lives at the domain root, so login will succeed even with the wrong URL, then the connection fails afterward with "Couldn't connect to the server." If you hit that, delete the connector and re-add it with the `/mcp` path rather than editing the URL in place, so the stale registration is discarded.

You will see a password page. Enter your `MCP_PASSWORD`. Once connected on web, it works on mobile too.

## Tools

| Tool | What it does |
| --- | --- |
| `getRecentActivities` | Recent training history |
| `getWellness` | Sleep, HRV, resting HR, recovery signals |
| `searchActivities` | Compact list of activities in a date range, filtered by distance, duration or type |
| `getActivityDetail` | Laps, per-km splits, aerobic drift, time above a heart rate and downsampled streams for one activity |
| `listUpcomingEvents` | What is already on the calendar |
| `createWorkout` | Writes a structured workout, which syncs to Garmin |
| `getSportSettings` | Max HR, threshold HR and heart rate zones per sport |
| `updateHrZones` | Changes those zones in intervals.icu and, if asked, recalculates past activities |
| `getActivityMetrics` | Training effect, recovery time\*, training load and the result of every workout step |
| `getMapTiles`, `searchPlace` | Map and address search for the sport app (PDOK, the Netherlands) |
| `getRunRoute`, `getRoundTrip` | Running route over existing paths, or a loop of a given length, optionally avoiding roads (FOSSGIS) |
| `shareRoute` | Puts a route online as GPX behind a link that cannot be guessed, to open it in Garmin Connect as a course |
| `getGarminDaily`\* | Body Battery, stress, sleep stages and HRV status per day |

\* Needs a Garmin Personal API key.

## Extra Garmin data (optional)

1. Sign in to Garmin Connect on the web and open [Settings > Personal API key](https://connect.garmin.com/app/settings/personalApiToken).
2. Create a key and choose how long it stays valid (at most one year). Garmin shows it once.
3. Store it as a secret: `npx wrangler secret put GARMIN_PERSONAL_API_KEY`, or in the Cloudflare dashboard under your Worker > Settings > Variables and Secrets.

The key is read-only. It is only sent to `personal.connectapi.garmin.com`, and the 24-hour token made from it is kept in memory. When the key expires these tools say so and everything else keeps working.

Recovery time is read from an undocumented part of the original activity file, so Garmin can change it without notice. Training readiness, training status and race predictions are not in the Personal API.

## Map and routes

The route screen of the sport app gets its map and routes through this connector. No keys are needed. Coordinates of a route go to FOSSGIS (`routing.openstreetmap.de`, and `valhalla1.openstreetmap.de` for avoiding roads or when the first is down), at most one request per second each, map positions and searches to PDOK; nothing else is sent. Both are free public services without a guarantee, so the app keeps working when they are down. Map: © Kadaster (CC BY 4.0). Routes: © OpenStreetMap contributors (ODbL).

## Tests

`npm test` (Node 22.6 or newer) checks the FIT reader, the zone conversion and the Garmin client with made-up data.
| `updateWorkout` | Edits an existing planned workout |
| `deleteEvent` | Removes a planned workout |

## First prompt to try

```
Pull my wellness data for the last 7 days and my recent activities for the
last 14 days.

Based on what you see there, recovery, training load, how recent runs have
gone, design one run for tomorrow. Walk me through your reasoning before you
create it.

Then create it, and list my upcoming events so I can confirm it landed.
```

Then open Garmin Connect and check tomorrow's date.

## Known issues and limits

- **Claude's free plan allows one custom connector.** This uses that slot.
- **The password page has no rate limiting and no CSRF token.** It is a single-user server behind a random 64 character password. Fine for that. Not production auth.
- **`updateWorkout` and `deleteEvent` are lightly tested.** The read tools and `createWorkout` are confirmed working end to end, watch included.
- **Token refresh over long periods is untested.** If the connector goes stale, reconnecting takes a few seconds.
- **Anyone with your worker URL sees the password page.** They cannot get further without the password, but the URL is not secret.

## Cost

$0/month. Cloudflare Workers free tier covers 100,000 requests per day. Intervals.icu's free tier includes Garmin sync. Durable Objects have been on the free tier since April 2025, so older guides saying otherwise are out of date.

## License

MIT
