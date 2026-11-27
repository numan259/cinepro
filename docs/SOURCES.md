# Niho provider discovery and manual selection

Endpoint: `GET /sources`. The legacy movie/TV master routes and their staged
primary/fallback policy remain available. Discovery uses the same enabled
provider instances and extraction methods, but tries every applicable provider
within its budget instead of stopping on primary success. No Niho changes or
deployment are performed by this implementation.

## Requests and response

```text
/sources?mediaType=movie&tmdbId=550&preferredAudioLanguage=tr&preferredSubtitleLanguage=en&languagePriority=audio
/sources?mediaType=tv&tmdbId=1396&season=1&episode=1&preferredAudioLanguage=ja&preferredSubtitleLanguage=en&languagePriority=balanced
```

`mediaType` must be `movie` or `tv`; `tmdbId` must be a positive safe integer.
TV requires an integer season >= 0 and episode >= 1. Season 0 is passed through
for providers that support specials. Movie requests reject season/episode.
Repeated or malformed parameters return 400 with a useful `error.code/message`.
TMDB verifies the title and exact episode before providers receive the existing
`ProviderMediaObject`. The framework does not expose its metadata service, so a
small adapter builds that same object without accessing private framework state.
IMDb lookup is optional; metadata infrastructure failures return 502. A missing
title/episode or no provider results returns 200 with `{"sources":[]}`.

Preferences are optional. Empty `preferredAudioLanguage=` and
`preferredSubtitleLanguage=off` disable their respective ranking preference.
`languagePriority` accepts `audio` (default), `subtitle`, or `balanced`.
Preferences affect order only. Both matches rank first, then the preferred
single-match category, unknown metadata, and known mismatches. Balanced ties
audio-only with subtitle-only. Ties preserve registry/provider variant order.

Illustrative response shape (names and tokens here are placeholders, not claims
that these providers returned the example title):

```json
{
  "sources": [
    {
      "url": "https://YOUR-CINEPRO-HOST/streams/source/master.m3u8?token=OPAQUE_A",
      "type": "hls",
      "provider": "Provider A",
      "quality": "Auto",
      "audioLanguages": ["tr", "ja"],
      "subtitleLanguages": ["en"]
    },
    {
      "url": "https://YOUR-CINEPRO-HOST/streams/source/video.mp4?token=OPAQUE_B",
      "type": "mp4",
      "provider": "Provider B",
      "quality": "720p"
    }
  ]
}
```

Movie and TV responses share this exact top-level shape. Provider names come
from the actual registry entry. Only HLS/MP4 results are accepted; duplicate
upstream URLs within the same provider/header combination are removed; distinct providers and variant URLs are retained. DASH, MKV, WebM,
iframe/embed, and other unsupported formats are omitted. Results are not a
static registry or subscription-service list. One or zero real results is valid.

Unknown language fields are omitted, including the older internal `[]` values
that mean unknown. Discovery never emits empty arrays as a guessed absence.
Only verified declarations are exposed, normalized to language codes. Inferred
or legacy hardcoded values are omitted. Each source may also contain `subtitles`:
`[{"url":"https://cinepro.example/streams/source/resource?token=...","format":"vtt","label":"English","language":"en"}]`.
These are playable external tracks, not just language labels. VTT and SRT provider
tracks are proxied using the same expiring, protected capabilities as playback;
SRT is converted to WebVTT. Other formats are omitted. `subtitleLanguages` may
include identified embedded tracks and supported external tracks.

When a provider has no external subtitles, discovery uses the existing VidRock
subtitle catalog independently of its video resolver, matched by exact TMDB ID
and TV season/episode. This lookup runs concurrently with providers and is capped
at 2.5 seconds within the discovery budget. Failure does not block video sources.
Different releases can have subtitle timing differences. Niho loads only the
selected external track, supports Off and language preferences, and removes old
tracks when switching sources. Preferences never remove available tracks.

## Playback and proxy behavior

Each opaque URL resolves exactly one returned stream. It never re-runs automatic
provider selection and never switches providers on failure. Niho handles fallback.
The URL contains authenticated encrypted upstream details, including headers;
clients cannot read cookies/referers or mint a token for an arbitrary URL.
The new playback route accepts no raw upstream URL argument. Existing legacy
proxy interfaces are retained rather than expanded.

HLS rewriting reuses the existing playlist rewriter. It preserves variants,
audio/subtitle groups, DEFAULT/AUTOSELECT, key and initialization tags, and
rewrites URI attributes and media lines into independent signed resource URLs.
Relative resources resolve against the final upstream response URL. Encryption
keys in ordinary authorized HLS are proxied; DRM license systems, FairPlay, and
non-HTTP resources (other than inline data URIs) are not implemented.

Each network hop checks all DNS answers and pins a public IP to prevent private
network access and DNS rebinding. Redirects are bounded; cookies/Authorization
are stripped on cross-origin hops/resources. These conservative checks can reject
providers needing cross-domain credential forwarding. Clients supply no upstream
credentials. Error responses contain no upstream URLs/headers.

Binary resources stream without buffering whole MP4s. Range/If-Range, 206/416,
Content-Range, Accept-Ranges, MIME types and HEAD are supported. Manifests are
limited to 2 MiB. Playback has a 30-second connection/header deadline and an
upstream idle timeout; an active MP4 is not cut off after 30 seconds. Client
disconnect cancels upstream work. HLS codecs/device compatibility still depend
on the source and player; no transcoding is performed.

Encrypted upstream URL/header payloads are limited to 4 KiB to keep playback
links within ordinary HTTP request-line limits; oversized candidates are skipped.

## Budgets, caches and URL expiration

- Discovery budget: 8 seconds total, including up to 2.5 seconds for metadata.
- Up to 16 provider lookups await results concurrently per request; each has a
  8-second timeout, additionally capped by the remaining total budget. Remaining providers run as slots become available. Successful
  results survive other providers' failures/timeouts. A provider can internally
  contact several existing resolvers in parallel.
- At most 2 discovery requests and 32 still-running provider invocations per
  process. Timed-out noncooperative promises keep their global slot until they
  settle; they cannot cause unbounded work across repeated requests. Capacity
  exhaustion returns 503 or limits further queued work in the current budget.
- All provider/resolver fetches use a small cancellation-aware wrapper. Outside
  discovery it delegates unchanged, preserving legacy timeouts and behavior.
- No new source or metadata cache is used. Each `/sources` request resolves fresh
  neutral provider data and ranks a copy. No preference cache contamination, stale
  shared signed-URL cache, or unbounded per-resource token cache is introduced.
- Playback tokens expire at most **2 hours after discovery**, capped by recognized
  numeric `exp`, `expire`, `expires`, or `expiry` upstream timestamps, minus a
  5-second margin. Already expired/nearly expired results are skipped.
- Opaque upstream signatures may expire sooner; their lifetime cannot be inferred
  reliably. On 410, rediscover. On 502, let Niho try another source or rediscover.
  Renewed URLs may need new provider extraction; no automatic provider switch or
  silent signature renewal happens inside a playback URL.
- Tokens use an in-memory process key. Restart invalidates all existing URLs.
  Use a single process or sticky routing for discovery and playback; shared-key
  multi-replica deployment is not implemented. Existing legacy OMSS caches are
  unchanged.

Discovery and capability playback responses use `Cache-Control: no-store`.
The response deadline is cooperative with Node's event loop; synchronous provider
CPU work cannot be forcibly interrupted. No extra reachability probe is performed
for every discovery candidate because it would consume the discovery budget.
The playback route validates HLS and rejects HTML/JSON/unsupported responses.

## Configuration and Niho handoff

Set Cinepro's `PUBLIC_URL` to its externally reachable **HTTPS origin** for public
deployment. Returned source URLs use this setting, never a client-controlled Host
header. No internal path or trailing application prefix is supported.

Example Cinepro configuration (replace the two host placeholders):

```dotenv
PUBLIC_URL=https://YOUR-CINEPRO-HOST
CORS_ORIGIN=https://YOUR-NIHO-HOST,capacitor://localhost,http://localhost,https://localhost
```

Use the origins actually sent by your Niho build; local web development may also
need `http://localhost:5173`. The list is comma-separated, uses exact origins, and
allows Range/If-Range preflights plus GET/HEAD/OPTIONS. `*` remains supported for
local development. CORS is applied to discovery and playback resources; the
legacy browser proxy now uses Fastify replies so it honors configured CORS too.
No `.env` secrets or existing deployment configuration were changed.

After restarting/deploying the verified backend, Niho's production settings are:

```dotenv
VITE_CINEPRO_URL=https://YOUR-CINEPRO-HOST
VITE_CINEPRO_SOURCES_URL=https://YOUR-CINEPRO-HOST/sources
VITE_CINEPRO_LANGUAGE_PARAMS=false
```

The currently configured private-network backend address in this workspace is
`http://100.79.160.87:3000`. For testing on devices that can reach that network,
the exact corresponding Niho values are:

```dotenv
VITE_CINEPRO_URL=http://100.79.160.87:3000
VITE_CINEPRO_SOURCES_URL=http://100.79.160.87:3000/sources
VITE_CINEPRO_LANGUAGE_PARAMS=false
```

That HTTP address is not suitable for an HTTPS-hosted web frontend (mixed content)
and Android cleartext policy may also restrict it. Use the production HTTPS origin
for public web/Android deployment. The JSON endpoint always accepts preferences;
the final flag controls only legacy master query parameters. Vite needs a dev
server restart or a production rebuild. Discovery remains opt-in; Niho can fall
back to legacy masters for unavailable, timed-out, empty or invalid discovery.

## Verification and modified files

Run:

```text
npm run build
node --import tsx --test tests/*.test.ts
node --import tsx scripts/smokeSources.ts
```

The last command is an optional live network check using the local TMDB key. It
prints only counts, provider names, timings and statuses, not playback tokens or
secrets. The TypeScript build and all 56 tests passed. Mocked tests cover
successes/variants, malformed output, deduplication,
failures/timeouts, admission and cancellation, exact movie/TV/specials requests,
validation/ranking/default/off/unknown metadata, two independent playback URLs,
HLS tracks/variants/keys/maps/subtitles, ranges/HEAD, token security, expiry, CORS,
and legacy staging/playback regressions.

Live check on 2026-11-25: final attempts returned HTTP 200 and zero sources for
movie 550 (about 4.3s) and TV 1396/S1/E1 (about 3.0s). An earlier movie attempt
returned 502 during metadata loading; its TV attempt returned 200/empty (5.3s).
The enabled provider set exercised was CineSu, FshareTV, HuraWatch Server 2,
Icefy, Peachify, Popr, MafiaEmbed, Tulnex, VidApi, Videasy, VidNest, VidRock,
VidSrc, VidZee, and VixSrc. Those initial titles produced no playable results. The Modern Family follow-up
below subsequently verified live media delivery; Android UI playback remains unverified.

Files added: `src/sourcesRoutes.ts`, `src/sourcePlayback.ts`,
`src/providerFetch.ts`, `src/cors.ts`, `tests/sourcesRoutes.test.ts`,
`tests/sourcePlayback.test.ts`, `scripts/smokeSources.ts`, and this document.
Updated: `src/server.ts`, `src/streamRoutes.ts`, `src/languages.ts`, README,
configuration/language documentation, `.env.example`, all 18 provider entry
modules under `src/providers`, and `videasy/decryptor.ts`. Provider entry changes
route existing fetches through the cancellation wrapper; StreamMafia additionally
marks manifest subtitle evidence. Existing uncommitted work was preserved.

Deployment/restart remains necessary. No provider availability or minimum number
of sources per title is guaranteed, and no Niho repository files were modified.


### Modern Family live follow-up

Modern Family (TMDB 1421), season 1 episode 1, returned two independent HuraWatch
Server 2 variants (`HLS` and `1080`) in about 8.1 seconds. Both URLs served valid
master/media playlists and video segment bytes. The 1080 segment returned HTTP
206 for a range request. This verifies media delivery from one provider with two
variants, not two distinct providers or playback/switching in the Android UI.
No selectable audio/subtitle renditions were declared in the inspected playlists.

This check exposed an overly short two-second provider deadline. Discovery now
allows up to sixteen concurrent lookups and gives each the remaining eight-second
request budget (with its own eight-second upper bound). The total budget remains
below Niho's ten-second timeout. A regression test covers results taking longer
than two seconds and starting the current provider count without queue delays.

TMDB connections intermittently reset on this machine. The running Cinepro watcher
was restarted with Node preferring IPv4. To reproduce that private-server startup
in PowerShell after stopping any existing instance:

```powershell
$env:NODE_OPTIONS = '--dns-result-order=ipv4first'
npm run dev
```

This is a process networking preference, not public deployment. It improved TMDB
connectivity in the checks, but occasional upstream connection failures still
occurred. Niho's discovery endpoint remains
`http://100.79.160.87:3000/sources`; configure it in `VITE_CINEPRO_SOURCES_URL`.


### Provider reliability update (2026-11-26)

`npm run dev` and `npm start` now use `scripts/runServer.mjs`, which initializes
Node with 64 libuv workers and IPv4-first DNS by default. Many concurrent provider
lookups otherwise queue behind slow DNS failures and delay healthy providers and
TMDB. Explicit `UV_THREADPOOL_SIZE` and DNS options in `NODE_OPTIONS` are respected.
TMDB lookups retry one transient network/server failure within the same deadline;
verified metadata is cached for ten minutes, bounded to 256 exact title/episode
entries. This is metadata caching only; source URLs are still resolved fresh.

Different providers sharing a CDN URL remain separate choices, including their
own request headers and subtitles. Signed binary children of media playlists can
carry encrypted media even when an upstream incorrectly labels it `text/html`;
the proxy preserves those bytes as octet-stream and still rejects actual HTML or
JSON error documents. See `PROVIDER_STATUS.md` for the live checks and limitations.
