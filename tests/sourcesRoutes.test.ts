import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { Readable } from 'node:stream';
import Fastify from 'fastify';
import cors from '@fastify/cors';
import {
    BaseProvider,
    ProviderRegistry,
    type ProviderMediaObject,
    type ProviderResult
} from '@omss/framework';
import {
    createMediaLoader,
    registerSourcesRoutes,
    type DiscoveryOptions
} from '../src/sourcesRoutes.js';
import {
    PlaybackTokens,
    publicAddress,
    playbackExpiry,
    type PlaybackFetch
} from '../src/sourcePlayback.js';
import { languageMetadata } from '../src/languages.js';
import { providerFetch } from '../src/providerFetch.js';
import { configureProviderPriority } from '../src/providerPriority.js';
import { registerStreamRoutes } from '../src/streamRoutes.js';
import { corsOrigins } from '../src/cors.js';

const media: ProviderMediaObject = {
    type: 'movie',
    tmdbId: '550',
    title: 'Fixture',
    releaseYear: '2024',
    imdbId: ''
};
const result = (sources: unknown[]): ProviderResult =>
    ({ sources, subtitles: [], diagnostics: [] }) as ProviderResult;
const source = (name: string, extra = {}) => ({
    url: `https://cdn.example/${name}.m3u8`,
    type: 'hls',
    ...extra
});
class FixtureProvider extends BaseProvider {
    readonly BASE_URL = 'https://cdn.example';
    readonly HEADERS = {};
    enabled = true;
    capabilities = {
        supportedContentTypes: ['movies', 'tv'] as ('movies' | 'tv')[]
    };
    calls: ProviderMediaObject[] = [];
    constructor(
        readonly id: string,
        readonly name: string,
        private work: (media: ProviderMediaObject) => Promise<ProviderResult>
    ) {
        super();
    }
    getMovieSources(media: ProviderMediaObject) {
        this.calls.push(media);
        return this.work(media);
    }
    getTVSources(media: ProviderMediaObject) {
        this.calls.push(media);
        return this.work(media);
    }
}
function fixture(id: string, sources: unknown[]) {
    return new FixtureProvider(id, id, async () => result(sources));
}
function setup(
    providers: BaseProvider[],
    overrides: Partial<DiscoveryOptions> = {}
) {
    const app = Fastify();
    registerSourcesRoutes(app, {
        providers,
        publicUrl: 'https://cinepro.example',
        loadMedia: async (query) => ({
            ...media,
            type: query.mediaType,
            tmdbId: query.tmdbId,
            s: query.season,
            e: query.episode
        }),
        providerTimeoutMs: 50,
        metadataTimeoutMs: 100,
        budgetMs: 500,
        ...overrides
    });
    return app;
}
const movieUrl = '/sources?mediaType=movie&tmdbId=550';
test('default discovery starts current provider count together and retains responses after two seconds', async (t) => {
    let started = 0;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
        release = resolve;
    });
    const providers = Array.from(
        { length: 14 },
        (_, index) =>
            new FixtureProvider(
                `provider-${index}`,
                `Provider ${index}`,
                async () => {
                    if (++started === 14) release();
                    await ready;
                    if (index === 13)
                        await new Promise((resolve) =>
                            setTimeout(resolve, 2100)
                        );
                    return result([source(`stream-${index}`)]);
                }
            )
    );
    const app = setup(providers, {
        providerTimeoutMs: undefined,
        budgetMs: 8000
    });
    t.after(() => app.close());
    const response = await app.inject(movieUrl);
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().sources.length, 14);
});
const upstream: PlaybackFetch = async (target) => ({
    status: 200,
    headers: { 'content-type': 'application/vnd.apple.mpegurl' },
    url: target.url,
    body: Readable.from([
        `#EXTM3U\n#EXTINF:10,\n${target.url}.ts\n`
    ]) as http.IncomingMessage
});

test('queries all providers, retains variants, deduplicates and gives independent absolute URLs', async (t) => {
    const first = fixture('A', [source('a'), source('a-720'), source('a')]);
    const second = fixture('B', [source('b'), source('a')]);
    const disabled = fixture('disabled', [source('disabled')]);
    disabled.enabled = false;
    const unsupported = fixture('tv-only', []);
    unsupported.capabilities.supportedContentTypes = ['tv'];
    const played: string[] = [];
    const app = setup([first, second, disabled, unsupported], {
        playbackFetch: async (...args) => {
            played.push(args[0].url);
            return upstream(...args);
        }
    });
    t.after(() => app.close());
    const response = await app.inject(movieUrl);
    assert.equal(response.statusCode, 200);
    assert.deepEqual(Object.keys(response.json()), ['sources']);
    const sources = response.json().sources;
    assert.deepEqual(
        sources.map((s: any) => s.provider),
        ['A', 'A', 'B', 'B']
    );
    assert.ok(
        sources.every((s: any) =>
            s.url.startsWith('https://cinepro.example/streams/source/')
        )
    );
    assert.equal(disabled.calls.length + unsupported.calls.length, 0);
    assert.equal(first.calls.length, 1);
    assert.equal(second.calls.length, 1);
    for (const [index, name] of [
        [0, 'a'],
        [2, 'b']
    ] as const) {
        const response = await app.inject(
            new URL(sources[index].url).pathname +
                new URL(sources[index].url).search
        );
        assert.equal(response.statusCode, 200);
        assert.match(response.body, /#EXTM3U/);
    }
    assert.equal(
        first.calls.length + second.calls.length,
        2,
        'playback never resolves providers again'
    );
    assert.deepEqual(played, [
        'https://cdn.example/a.m3u8',
        'https://cdn.example/b.m3u8'
    ]);
});

test('failed, timed out and malformed providers preserve partial successes', async (t) => {
    let aborted = false;
    t.mock.method(
        globalThis,
        'fetch',
        async (_url: unknown, init: RequestInit) =>
            new Promise((_resolve, reject) => {
                init.signal!.addEventListener(
                    'abort',
                    () => {
                        aborted = true;
                        reject(init.signal!.reason);
                    },
                    { once: true }
                );
            })
    );
    const slow = new FixtureProvider('slow', 'slow', async () => {
        await providerFetch('https://example.com');
        return result([]);
    });
    const failed = new FixtureProvider('failed', 'failed', async () => {
        throw new Error('private upstream detail');
    });
    const app = setup([
        slow,
        failed,
        fixture('ok', [
            source('ok'),
            null,
            {},
            source('bad', { url: 'javascript:alert(1)' }),
            source('embed', { type: 'embed' }),
            source('page', { url: 'https://example.com/embed/1' })
        ])
    ]);
    t.after(() => app.close());
    const response = await app.inject(movieUrl);
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().sources.length, 1);
    assert.equal(aborted, true);
    assert.ok(!response.body.includes('private upstream detail'));
});

test('bounded workers reach queued providers and preserve registry order, not completion order', async (t) => {
    let active = 0,
        peak = 0;
    const providers = Array.from(
        { length: 9 },
        (_, i) =>
            new FixtureProvider(String(i), String(i), async () => {
                peak = Math.max(peak, ++active);
                await new Promise((resolve) => setTimeout(resolve, 5));
                active--;
                return result([source(String(i))]);
            })
    );
    const app = setup(providers, { concurrency: 3 });
    t.after(() => app.close());
    const response = await app.inject(movieUrl);
    assert.equal(peak, 3);
    assert.equal(response.json().sources.length, 9);
    assert.deepEqual(
        response.json().sources.map((s: any) => s.provider),
        providers.map((p) => p.id)
    );
});

test('total budget returns partial results and admission bounds noncooperative work', async (t) => {
    const stuck = new FixtureProvider(
        'stuck',
        'stuck',
        () => new Promise(() => {})
    );
    const app = setup([fixture('ok', [source('ok')]), stuck], {
        budgetMs: 35,
        providerTimeoutMs: 500,
        concurrency: 2,
        maxRequests: 1
    });
    t.after(() => app.close());
    const started = Date.now();
    const response = await app.inject(movieUrl);
    assert.equal(response.json().sources.length, 1);
    assert.ok(Date.now() - started < 450);
    const next = await app.inject(movieUrl);
    assert.equal(next.statusCode, 200);
    assert.equal((await app.inject(movieUrl)).statusCode, 503);
});

test('empty results, exact TV coordinates and season zero', async (t) => {
    const provider = fixture('empty', []);
    const app = setup([provider]);
    t.after(() => app.close());
    const response = await app.inject(
        '/sources?mediaType=tv&tmdbId=1396&season=0&episode=1'
    );
    assert.deepEqual(response.json(), { sources: [] });
    assert.equal(provider.calls[0].type, 'tv');
    assert.equal(provider.calls[0].tmdbId, '1396');
    assert.equal(provider.calls[0].s, 0);
    assert.equal(provider.calls[0].e, 1);
});

test('validation rejects malformed/repeated coordinates and languages; accepts default/off', async (t) => {
    const app = setup([]);
    t.after(() => app.close());
    for (const url of [
        '/sources',
        '/sources?mediaType=film&tmdbId=1',
        '/sources?mediaType=tv&tmdbId=1&season=1',
        movieUrl + '&season=1',
        movieUrl + '&tmdbId=2',
        movieUrl + '&languagePriority=invalid',
        movieUrl + '&preferredAudioLanguage=xx-bad!',
        '/sources?mediaType=tv&tmdbId=1&season=-1&episode=0',
        '/sources?mediaType=movie&tmdbId=9007199254740992'
    ]) {
        const response = await app.inject(url);
        assert.equal(response.statusCode, 400, url);
        assert.ok(response.json().error.message);
    }
    assert.equal(
        (
            await app.inject(
                movieUrl +
                    '&preferredAudioLanguage=&preferredSubtitleLanguage=off'
            )
        ).statusCode,
        200
    );
});

test('ranking is per request, omits unknown and external-only subtitle metadata, never filters alternatives', async (t) => {
    const sources = [
        source('unknown', {
            audioLanguages: [],
            audioTracks: [{ language: 'eng' }]
        }),
        source('audio', languageMetadata({ audio: ['tr'] })),
        source('subtitle', {
            ...languageMetadata({ subtitles: ['en'] }),
            subtitleTracksEmbedded: true
        }),
        source('both', {
            ...languageMetadata({ audio: ['tr', 'ja'], subtitles: ['en'] }),
            subtitleTracksEmbedded: true
        }),
        source('external', languageMetadata({ subtitles: ['en'] }))
    ];
    const before = JSON.stringify(sources);
    const provider = fixture('fixture', sources);
    const tokens = new PlaybackTokens();
    const app = setup([provider], { tokens });
    t.after(() => app.close());
    const names = (response: any) =>
        response
            .json()
            .sources.map(
                (s: any) =>
                    new URL(
                        tokens.read(new URL(s.url).searchParams.get('token')!)
                            .url
                    ).pathname
            );
    for (const [priority, expected] of [
        ['audio', ['/both.m3u8', '/audio.m3u8', '/subtitle.m3u8']],
        ['subtitle', ['/both.m3u8', '/subtitle.m3u8', '/audio.m3u8']],
        ['balanced', ['/both.m3u8', '/audio.m3u8', '/subtitle.m3u8']]
    ] as const) {
        const response = await app.inject(
            movieUrl +
                `&preferredAudioLanguage=tr&preferredSubtitleLanguage=en&languagePriority=${priority}`
        );
        assert.deepEqual(names(response).slice(0, 3), expected);
        assert.equal(response.json().sources.length, 5);
        assert.ok(!('audioLanguages' in response.json().sources[3]));
        assert.ok(!('subtitleLanguages' in response.json().sources[4]));
    }
    assert.deepEqual(names(await app.inject(movieUrl)), [
        '/unknown.m3u8',
        '/audio.m3u8',
        '/subtitle.m3u8',
        '/both.m3u8',
        '/external.m3u8'
    ]);
    assert.equal(JSON.stringify(sources), before);
});

test('client disconnect aborts upstream provider requests', async (t) => {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => (started = resolve));
    let cancelled!: () => void;
    const aborted = new Promise<void>((resolve) => (cancelled = resolve));
    t.mock.method(
        globalThis,
        'fetch',
        async (_url: unknown, init: RequestInit) => {
            started();
            return new Promise((_resolve, reject) =>
                init.signal!.addEventListener(
                    'abort',
                    () => {
                        cancelled();
                        reject(init.signal!.reason);
                    },
                    { once: true }
                )
            );
        }
    );
    const app = setup(
        [
            new FixtureProvider('slow', 'slow', async () => {
                await providerFetch('https://example.com');
                return result([]);
            })
        ],
        { providerTimeoutMs: 5000 }
    );
    t.after(() => app.close());
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const request = http.get(address + movieUrl);
    request.on('error', () => {});
    await ready;
    request.destroy();
    await Promise.race([
        aborted,
        new Promise((_, reject) => {
            const timer = setTimeout(
                () => reject(new Error('Cancellation did not propagate')),
                500
            );
            timer.unref();
        })
    ]);
});

test('legacy staged registry does not hide fallback providers from discovery', async (t) => {
    const registry = new ProviderRegistry();
    const primary = fixture('vidsrc', [source('primary')]);
    const fallback = fixture('fallback', [source('fallback')]);
    registry.register(primary);
    registry.register(fallback);
    const app = setup(registry.getProviders());
    t.after(() => app.close());
    configureProviderPriority(registry, { validate: async () => true });
    assert.equal((await app.inject(movieUrl)).json().sources.length, 2);
    primary.calls.length = fallback.calls.length = 0;
    await Promise.all(
        registry.getProviders().map((p) => p.getMovieSources(media))
    );
    assert.equal(primary.calls.length, 1);
    assert.equal(fallback.calls.length, 0);
});

test('metadata loader checks exact episode and separates upstream failure from no match', async (t) => {
    const paths: string[] = [];
    t.mock.method(globalThis, 'fetch', async (input: string) => {
        paths.push(new URL(input).pathname);
        return Response.json(
            input.includes('external_ids')
                ? { imdb_id: 'tt123' }
                : input.includes('/episode/')
                  ? { season_number: 0, episode_number: 1 }
                  : {
                        id: 1396,
                        name: 'Series title',
                        first_air_date: '2008-01-20'
                    }
        );
    });
    const loaded = await createMediaLoader('fixture')(
        {
            mediaType: 'tv',
            tmdbId: '1396',
            season: 0,
            episode: 1,
            preferences: {}
        },
        new AbortController().signal
    );
    assert.equal(loaded?.title, 'Series title');
    assert.equal(loaded?.s, 0);
    assert.ok(paths.includes('/3/tv/1396/season/0/episode/1'));
    const app = setup([], {
        loadMedia: async () => {
            throw new Error('secret');
        }
    });
    t.after(() => app.close());
    assert.equal((await app.inject(movieUrl)).statusCode, 502);
});

test('CORS allows configured Niho and Capacitor origins and range preflight', async (t) => {
    const app = Fastify();
    t.after(() => app.close());
    await app.register(cors, {
        origin: corsOrigins(
            'https://niho.example,capacitor://localhost,http://localhost,https://localhost'
        ),
        methods: ['GET', 'HEAD', 'OPTIONS'],
        allowedHeaders: ['Range', 'If-Range'],
        exposedHeaders: ['Content-Range', 'Accept-Ranges']
    });
    registerSourcesRoutes(app, {
        providers: [],
        loadMedia: async () => media,
        publicUrl: 'https://cinepro.example'
    });
    for (const origin of [
        'https://niho.example',
        'capacitor://localhost',
        'http://localhost',
        'https://localhost'
    ]) {
        const response = await app.inject({
            url: movieUrl,
            headers: { origin }
        });
        assert.equal(response.headers['access-control-allow-origin'], origin);
        const preflight = await app.inject({
            method: 'OPTIONS',
            url: '/streams/source/video.mp4?token=fixture',
            headers: {
                origin,
                'access-control-request-method': 'GET',
                'access-control-request-headers': 'range'
            }
        });
        assert.equal(preflight.statusCode, 204);
        assert.match(
            String(preflight.headers['access-control-allow-headers']),
            /range/i
        );
    }
    assert.equal(
        (
            await app.inject({
                url: movieUrl,
                headers: { origin: 'https://untrusted.example' }
            })
        ).headers['access-control-allow-origin'],
        undefined
    );
});

test('discovery retains external subtitles and uses independent fallback only when absent', async (t) => {
    const tokens = new PlaybackTokens();
    const own = new FixtureProvider('own', 'Own', async () => ({
        ...result([source('own')]),
        subtitles: [
            {
                url: 'https://subs.example/own.srt',
                label: 'Turkish',
                format: 'srt'
            }
        ]
    }));
    const app = setup([own, fixture('fallback', [source('fallback')])], {
        tokens,
        loadSubtitles: async () => [
            {
                url: 'https://subs.example/english.vtt',
                label: 'English',
                format: 'vtt'
            },
            { url: 'javascript:alert(1)', label: 'Bad', format: 'vtt' }
        ]
    });
    t.after(() => app.close());
    const { sources } = (await app.inject(movieUrl)).json();
    assert.equal(sources.length, 2);
    for (const s of sources) {
        assert.equal(s.subtitles.length, 1);
        const track = s.subtitles[0];
        assert.equal(track.format, 'vtt');
        const target = tokens.read(
            new URL(track.url).searchParams.get('token')!
        );
        assert.equal(
            target.subtitleFormat,
            s.provider === 'Own' ? 'srt' : 'vtt'
        );
        assert.equal(track.language, s.provider === 'Own' ? 'tr' : 'en');
        assert.ok(!track.url.includes('subs.example'));
    }
});

test('metadata retries transient failures and caches only verified exact-title results', async (t) => {
    let titleCalls = 0;
    let totalCalls = 0;
    t.mock.method(globalThis, 'fetch', async (input: string) => {
        totalCalls++;
        if (input.includes('external_ids'))
            return Response.json({ imdb_id: 'tt123' });
        if (++titleCalls === 1) throw new TypeError('fetch failed');
        return Response.json({
            id: 550,
            title: 'Fight Club',
            release_date: '1999-10-15'
        });
    });
    const loader = createMediaLoader('fixture');
    const query = {
        mediaType: 'movie' as const,
        tmdbId: '550',
        preferences: {}
    };
    const first = await loader(query, new AbortController().signal);
    assert.equal(first?.title, 'Fight Club');
    first!.title = 'Caller mutation';
    assert.equal(
        (await loader(query, new AbortController().signal))?.title,
        'Fight Club'
    );
    assert.equal(totalCalls, 3);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(loader(query, controller.signal));
});
