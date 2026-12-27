import { S3Event } from "aws-lambda";
import * as path from "node:path";

import { Cloudflare } from "cloudflare";

const MAX_ATTEMPTS = 3;
// Total sleep per invocation. It must stay well below the function timeout: a
// timed out invocation is an error, and AWS runs the event again.
const MAX_WAIT_MS = 10_000;
const REQUEST_TIMEOUT_MS = 5_000;
// Single-file purge matches the exact cache key. The console flow preview loads
// assets with `?_=true`, and the zone cache rules keep `_` in the cache key.
// The rules exclude the Origin header from the key, so no header variants.
const QUERY_VARIANTS = ["", "?_=true"];

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// S3 event keys are URL encoded, with `+` for a space
const decodeKey = (key: string) => decodeURIComponent(key.replace(/\+/g, " "));

// Encodes the path the same way a browser does, so it matches the cache key
const objectUrl = (baseUrl: string, key: string) => {
  const url = new URL(baseUrl.includes("://") ? baseUrl : `https://${baseUrl}`);
  url.pathname = `${url.pathname.replace(/\/$/, "")}/${key.replace(/%/g, "%25")}`;
  return url.href;
};

export const handler = async (event: S3Event) => {
  for (const envVar of [
    "CLOUDFLARE_API_TOKEN",
    "CLOUDFLARE_ZONE_ID",
    "BASE_URL",
  ]) {
    if (!process.env[envVar]) throw new Error(`${envVar} is not set`);
  }

  // Optional second zone support - both variables must be set
  const hasSecondZone = process.env.CLOUDFLARE_ZONE_ID_2 && process.env.BASE_URL_2;

  // Optional filter: purge only objects whose directory contains this string
  const keyFilter = process.env.KEY_FILTER;

  const keys = event.Records.map(r => decodeKey(r.s3.object.key)).filter(
    key => !keyFilter || path.posix.dirname(key).includes(keyFilter),
  );

  if (keys.length === 0) {
    console.info({ message: "No key matches KEY_FILTER, skipping purge.", keyFilter });
    return;
  }

  const zones = [
    { zoneId: process.env.CLOUDFLARE_ZONE_ID!, baseUrl: process.env.BASE_URL! },
  ];

  if (hasSecondZone) {
    zones.push({
      zoneId: process.env.CLOUDFLARE_ZONE_ID_2!,
      baseUrl: process.env.BASE_URL_2!,
    });
  }

  // Retries are handled here, so the SDK must not add its own on top
  const cloudflare = new Cloudflare({
    apiToken: process.env.CLOUDFLARE_API_TOKEN,
    maxRetries: 0,
    timeout: REQUEST_TIMEOUT_MS,
  });

  let waitBudget = MAX_WAIT_MS;
  const failures: string[] = [];

  // Purge cache in all zones
  for (const { zoneId, baseUrl } of zones) {
    const files = keys.flatMap(key => {
      const url = objectUrl(baseUrl, key);
      return QUERY_VARIANTS.map(query => url + query);
    });

    console.info({ message: "Purging cache", zoneId, files });

    for (let attempt = 1; ; attempt++) {
      try {
        await cloudflare.cache.purge({ zone_id: zoneId, files });
        break;
      } catch (err) {
        const rateLimited = err instanceof Cloudflare.RateLimitError;
        const retryAfterMs = err instanceof Cloudflare.RateLimitError
          ? Number(err.headers?.["retry-after"]) * 1000
          : NaN;
        const waitMs = retryAfterMs > 0
          ? retryAfterMs + Math.random() * 1000
          : (500 + Math.random() * 500) * 2 ** (attempt - 1);

        if (attempt < MAX_ATTEMPTS && waitMs <= waitBudget) {
          waitBudget -= waitMs;
          await delay(waitMs);
          continue;
        }

        if (rateLimited) {
          // Do not throw: AWS would run the event again and add to the rate limit.
          // The cached copy stays until the edge TTL ends.
          console.error(JSON.stringify({
            message: "Cache purge rate limited, giving up",
            zoneId,
            files,
            attempts: attempt,
            error: String(err),
          }));
        } else {
          failures.push(`${zoneId}: ${err}`);
        }
        break;
      }
    }
  }

  if (failures.length > 0) {
    throw new Error(`Failed to purge cache in ${failures.length} zone(s): ${failures.join(", ")}`);
  }
};
