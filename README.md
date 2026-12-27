# S3 Cloudflare Purge

Lambda function to purge Cloudflare cache when updating S3 files

The function purges the exact URL of each created object (single-file purge), and the same URL with `?_=true`.

| Environment variable | Required | Use |
|---|---|---|
| `CLOUDFLARE_API_TOKEN` | yes | Token with the cache purge permission |
| `CLOUDFLARE_ZONE_ID`, `BASE_URL` | yes | Zone and public host of the bucket |
| `CLOUDFLARE_ZONE_ID_2`, `BASE_URL_2` | no | Second zone, set both |
| `KEY_FILTER` | no | Purge only objects whose directory contains this string. Unset: purge all |

The cache rules of the zone must exclude the `Origin` header from the cache key. A purge that stays rate limited is logged and dropped: the old file stays cached until the edge TTL ends.
