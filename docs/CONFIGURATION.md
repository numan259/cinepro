# Configuration

For `/sources` and independent provider playback, configure `PUBLIC_URL` as the
externally reachable HTTPS origin. `CORS_ORIGIN` accepts a comma-separated list
of exact web/Capacitor origins, or `*` for development. See
[discovery configuration and limits](SOURCES.md) for the complete Niho handoff.

Core loads `.env` through `dotenv/config`. `.env.example` contains safe
placeholders and must not contain real credentials.

| Variable         | Required | Default            | Description                                                              |
| ---------------- | -------- | ------------------ | ------------------------------------------------------------------------ |
| `PORT`           | No       | `3000`             | HTTP listening port.                                                     |
| `HOST`           | No       | `localhost`        | Listening host.                                                          |
| `NODE_ENV`       | No       | unset              | Runtime environment label.                                               |
| `PUBLIC_URL`     | No       | unset              | Public base URL for framework integrations. Do not add a trailing slash. |
| `STREMIO_ADDON`  | No       | `false`            | Set to `true` to enable the native Stremio addon.                        |
| `CORS_ORIGIN`    | No       | `*`                | CORS origin setting. Restrict it in trusted deployments.                 |
| `MCP_ENABLED`    | No       | `false`            | Set to `true` to enable MCP integration.                                 |
| `INTERNAL_DEBUG` | No       | `false`            | Existing ecosystem/debug compatibility flag.                             |
| `TMDB_API_KEY`   | Yes      | none               | TMDB API credential used for validation and media metadata.              |
| `TMDB_CACHE_TTL` | No       | `86400` in example | Ecosystem/framework compatibility setting.                               |
| `CACHE_TYPE`     | No       | `memory`           | Select `memory` or `redis`.                                              |
| `REDIS_HOST`     | No       | `localhost`        | Redis hostname when Redis is selected.                                   |
| `REDIS_PORT`     | No       | `6379`             | Redis port when Redis is selected.                                       |
| `REDIS_PASSWORD` | No       | empty              | Redis password when required.                                            |

When using Docker Compose, the service sets `HOST=0.0.0.0` and connects to the
Compose service named `redis`.


### Server DNS worker pool

Use `npm run dev` or `npm start` so the launcher sets `UV_THREADPOOL_SIZE=64`
before Node starts. This prevents slow provider DNS requests from exhausting the
default four-worker pool. An explicit shell/service `UV_THREADPOOL_SIZE` overrides
this default. The launcher also defaults to IPv4-first DNS, unless `NODE_OPTIONS`
already specifies a DNS result order. Do not disable TLS verification to work
around failed provider domains.
