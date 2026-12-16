// Secrets are set in Cloudflare (or .dev.vars), so `wrangler types` does not know about them.
declare namespace Cloudflare {
  interface Env {
    INTERVALS_API_KEY: string;
    INTERVALS_ATHLETE_ID: string;
    MCP_PASSWORD: string;
    /** Optional. Garmin Connect > Settings > Personal API key. Enables getGarminDaily and recovery time. */
    GARMIN_PERSONAL_API_KEY?: string;
  }
}
