# Provider repair verification - 2026-11-26

The updated Niho debug APK was installed with `adb install -r` on the connected
Samsung SM-S918B and launched as `com.numan259.niho`. App data was preserved.
APK: `../netflix/android/app/build/outputs/apk/debug/app-debug.apk`.
Subsequent changes below are backend-only and do not require another APK install.

## Verified repairs

| Provider | Website/example title | Live verification |
| --- | --- | --- |
| VidSrc | https://vsembed.ru/embed/movie?tmdb=68721 - Iron Man 3; TV 1399 S1E1 - Game of Thrones | Discovery, master/quality playlists, and media bytes through Cinepro; HTTP 200; 7/22 fallback subtitle tracks |
| VidApi | https://vaplayer.ru/embed/movie/68721 - Iron Man 3; /embed/tv/1399/1/1 - Game of Thrones | Discovery, master/quality playlists, and media bytes through Cinepro; HTTP 200; 7/22 fallback subtitle tracks |
| VidNest | https://vidnest.fun/movie/324857 - Spider-Man: Into the Spider-Verse | Discovery, HLS playlists, and media bytes through Cinepro; final probe returned HTTP 206 |
| VixSrc | https://vixsrc.to/movie/786892/ - Furiosa: A Mad Max Saga | Discovery, HLS playlists, and media bytes through Cinepro; HTTP 206 |
| VidZee | https://player.vidzee.wtf/embed/movie/687163 - Project Hail Mary | Discovery, HLS playlists, and media bytes through Cinepro; HTTP 206 |
| VidZee | https://player.vidzee.wtf/embed/tv/1396/1/1 - Breaking Bad S1E1 | Discovery, HLS playlists, and media bytes through Cinepro; HTTP 206 |

VidNest now uses the current public server catalog, random request nonces, v2
AES-GCM response envelopes, current relative-media routing, and single-URL as
well as multi-stream responses. Malformed responses no longer discard healthy
server results. Individual upstream alternatives can still expire or fail.

VidZee's obsolete `/api-key` and `/api/server` workflow was replaced with the
current `/streams/...` and `/subs/...` API and the public player's RC4-drop2048
response format. The CDN requires both Origin and Referer. A known-answer test
vector was generated using the public player's WASM implementation.

VixSrc's obsolete `h=1` parameter caused HTTP 403. Removing it restores playlist
access. Its encrypted segments can be incorrectly labelled HTML; the proxy now
handles signed binary children without allowing actual upstream error documents.

The latest discovery probes listed seven provider identities: HuraWatch Server 2,
VidApi, VidNest, VidRock, VidSrc, VidZee, and VixSrc. Shared CDN URLs no longer erase other provider
identities and their distinct headers/subtitles. This does not imply every
variant is playable or every title is available.

Repeat these bounded live checks with:

```powershell
node --import tsx scripts/checkProviderRepairs.ts
```

VidSrc and VidApi now follow their own public player-session APIs, advertised
stream hosts, rotating WASM stream envelopes, and normal CDN session tokens.
The decoder runs in an isolated worker with no WASM host imports and bounded
input/output/runtime. The proxy now treats extensionless HLS variants as
playlists and preserves CDN tokens on same-origin child requests only.
Regression tests cover this token isolation and both player integration formats.
Build and all 69 backend tests passed. No frontend change or APK reinstall is
needed for these repairs. A transient TMDB metadata failure occurred during TV
verification; the subsequent full discovery and playback probe passed.

## Remaining upstream/integration failures

| Provider | Observed evidence / remaining work |
| --- | --- |
| CineSu | Website now redirects to Koddo. Shawshank Redemption is listed, but source loading presents a Cloudflare challenge. Old `/v1/stream/master/...` route is obsolete. Not repaired. |
| Peachify | Public site returned Cloudflare 523 (origin unreachable); configured eat-peach API names returned NXDOMAIN via public DNS. |
| Tulnex | Configured api.tulnex.com returned NXDOMAIN via public DNS. |
| Videasy | api2.videasy.net returned NXDOMAIN; the main API timed out. Player/domain accessibility was inconsistent from this connection. |
| Icefy | Stream host returned a Cloudflare challenge (403); adapter requests returned 404/500. Latest icefy.top homepage returned HTTP 451. |
| Popr | API paths returned 404; domain resolution/connectivity was inconsistent. |
| StreamMafia | Configured player.nhdapi.com timed out from this connection. |
| FshareTV | Movie lookup failed; TV is not supported by this adapter. |

Some nonexistent API names were resolved locally to 192.168.1.1, producing the
router's ZTE certificate rather than a provider certificate. TLS verification
was left enabled; trusting that certificate would not restore the missing APIs.
No router, system DNS, or public deployment settings were changed.

Live tests verify delivery of playlists and a bounded sample of media bytes,
not complete film playback, subtitle synchronization, or playback of each
provider on the installed Android app. Provider availability remains variable.
