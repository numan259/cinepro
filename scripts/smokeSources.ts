import 'dotenv/config';
import Fastify from 'fastify';
import path from 'node:path';
import { ProviderRegistry } from '@omss/framework';
import {
    createMediaLoader,
    registerSourcesRoutes
} from '../src/sourcesRoutes.js';
import { fetchPlayback } from '../src/sourcePlayback.js';

// Opt-in live check. Print only counts/names/statuses, never credentials,
// upstream URLs, signed playback capabilities, or raw provider responses.
if (!process.env.TMDB_API_KEY) throw new Error('TMDB_API_KEY is required');
const output = console.log.bind(console);
console.log =
    console.info =
    console.warn =
    console.error =
    console.debug =
        () => {};
const app = Fastify();
const registry = new ProviderRegistry({
    proxyBaseUrl: 'http://localhost:3000'
});
try {
    await registry.discoverProviders(path.resolve('src/providers'));
    output(
        JSON.stringify({
            enabledProviders: registry
                .getProviders()
                .filter((provider) => provider.enabled)
                .map((provider) => provider.name)
        })
    );
    registerSourcesRoutes(app, {
        providers: registry.getProviders(),
        publicUrl: 'http://localhost:3000',
        loadMedia: createMediaLoader(process.env.TMDB_API_KEY),
        playbackFetch: (target, signal, method) =>
            fetchPlayback(
                target,
                AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
                method
            )
    });
    for (const query of [
        'mediaType=movie&tmdbId=550',
        'mediaType=tv&tmdbId=1396&season=1&episode=1'
    ]) {
        const started = Date.now();
        const response = await app.inject(
            `/sources?${query}&preferredAudioLanguage=tr&preferredSubtitleLanguage=en`
        );
        const payload = response.json();
        output(
            JSON.stringify({
                query,
                status: response.statusCode,
                elapsedMs: Date.now() - started,
                sourceCount: payload.sources?.length ?? 0,
                providers: [
                    ...new Set(
                        (payload.sources ?? []).map(
                            (source: { provider: string }) => source.provider
                        )
                    )
                ],
                error: payload.error?.code
            })
        );
        for (const source of (payload.sources ?? []).slice(0, 2)) {
            const url = new URL(source.url);
            const playback = await app.inject({
                url: url.pathname + url.search,
                method: source.type === 'mp4' ? 'HEAD' : 'GET'
            });
            output(
                JSON.stringify({
                    playbackProvider: source.provider,
                    type: source.type,
                    status: playback.statusCode,
                    contentType: playback.headers['content-type']
                })
            );
        }
    }
} finally {
    await app.close();
}
