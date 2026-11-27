// Opt-in live verification against the running private Cinepro server.
// Prints only provider names/counts/statuses, never signed URLs or credentials.
const base = process.env.CINEPRO_TEST_URL ?? 'http://localhost:3000';
const cases = [
    {
        title: 'Iron Man 3',
        query: 'mediaType=movie&tmdbId=68721',
        provider: 'VidApi'
    },
    {
        title: 'Game of Thrones S1E1',
        query: 'mediaType=tv&tmdbId=1399&season=1&episode=1',
        provider: 'VidApi'
    },
    {
        title: 'Iron Man 3',
        query: 'mediaType=movie&tmdbId=68721',
        provider: 'VidSrc'
    },
    {
        title: 'Game of Thrones S1E1',
        query: 'mediaType=tv&tmdbId=1399&season=1&episode=1',
        provider: 'VidSrc'
    },
    {
        title: 'Spider-Man: Into the Spider-Verse',
        query: 'mediaType=movie&tmdbId=324857',
        provider: 'VidNest'
    },
    {
        title: 'Furiosa: A Mad Max Saga',
        query: 'mediaType=movie&tmdbId=786892',
        provider: 'VixSrc'
    },
    {
        title: 'Project Hail Mary',
        query: 'mediaType=movie&tmdbId=687163',
        provider: 'VidZee'
    },
    {
        title: 'Breaking Bad S1E1',
        query: 'mediaType=tv&tmdbId=1396&season=1&episode=1',
        provider: 'VidZee'
    }
];
for (const item of cases) {
    if (
        process.env.CINEPRO_TEST_PROVIDER &&
        item.provider !== process.env.CINEPRO_TEST_PROVIDER
    )
        continue;
    try {
        const response = await fetch(`${base}/sources?${item.query}`, {
            signal: AbortSignal.timeout(12000)
        });
        const result = (await response.json()) as {
            sources?: {
                url: string;
                provider: string;
                subtitles?: unknown[];
            }[];
            error?: { code: string };
        };
        const candidates =
            result.sources?.filter(
                (source) => source.provider === item.provider
            ) ?? [];
        console.log(
            JSON.stringify({
                title: item.title,
                discoveryStatus: response.status,
                providers: [...new Set(result.sources?.map((s) => s.provider))],
                selectedProvider: item.provider,
                alternatives: candidates.length,
                subtitles: candidates[0]?.subtitles?.length ?? 0,
                error: result.error?.code
            })
        );
        let playable = false;
        for (const source of candidates.slice(0, 12)) {
            try {
                let url = source.url;
                for (let depth = 0; depth < 4; depth++) {
                    const playlist = await fetch(url, {
                        signal: AbortSignal.timeout(8000)
                    });
                    const text = await playlist.text();
                    if (!playlist.ok || !text.startsWith('#EXTM3U'))
                        throw new Error(`Playlist HTTP ${playlist.status}`);
                    const next = text
                        .split(/\r?\n/)
                        .find((line) => line.trim() && !line.startsWith('#'));
                    if (!next) throw new Error('Empty playlist');
                    url = new URL(next, url).href;
                    if (!text.includes('#EXT-X-STREAM-INF')) {
                        const segment = await fetch(url, {
                            headers: { Range: 'bytes=0-1023' },
                            signal: AbortSignal.timeout(8000)
                        });
                        const reader = segment.body?.getReader();
                        const chunk = await reader?.read();
                        await reader?.cancel();
                        playable = segment.ok && !!chunk?.value?.length;
                        console.log(
                            JSON.stringify({
                                title: item.title,
                                provider: item.provider,
                                segmentStatus: segment.status,
                                bytesRead: chunk?.value?.length ?? 0
                            })
                        );
                        break;
                    }
                }
            } catch (error) {
                console.log(
                    JSON.stringify({
                        title: item.title,
                        provider: item.provider,
                        error:
                            error instanceof Error &&
                            error.message.startsWith('Playlist HTTP')
                                ? error.message
                                : 'Playback request failed'
                    })
                );
            }
            if (playable) break;
        }
        if (!playable) process.exitCode = 1;
    } catch {
        console.log(
            JSON.stringify({
                title: item.title,
                error: 'Discovery request failed'
            })
        );
        process.exitCode = 1;
    }
}
