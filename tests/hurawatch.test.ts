import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HuraWatchServer2 } from '../src/providers/hurawatch/hurawatch.js';
import type { ProviderMediaObject } from '@omss/framework';

const episode: ProviderMediaObject = {
    type: 'tv',
    tmdbId: '243875',
    s: 3,
    e: 6,
    title: 'Fixture',
    releaseYear: '2024',
    imdbId: ''
};
const payload = {
    success: true,
    type: 'tv',
    tmdb_id: '243875',
    season: 3,
    episode: 6,
    sources: [
        {
            url: 'https://unitcod.forilas852.workers.dev/signed/opaque',
            format: 'hls',
            quality: '720p',
            language: 'English'
        }
    ]
};

test('maps opaque HLS URLs and supported subtitles through the local proxy', async (t) => {
    let requested = '';
    t.mock.method(
        globalThis,
        'fetch',
        async (url: string, options: RequestInit) => {
            requested = String(url);
            assert.ok(options.signal);
            return Response.json({
                ...payload,
                subtitles: [
                    {
                        file: 'https://example.com/english.vtt',
                        label: 'English'
                    }
                ]
            });
        }
    );
    const result = await new HuraWatchServer2().getTVSources(episode);
    assert.equal(
        requested,
        'https://unitcod.forilas852.workers.dev/tv/243875/3/6'
    );
    assert.equal(result.sources.length, 1);
    const source = result.sources[0];
    assert.equal(source.type, 'hls');
    assert.equal(source.quality, '720');
    assert.equal(source.audioTracks[0].language, 'eng');
    assert.equal(
        JSON.parse(new URL(source.url).searchParams.get('data')!).url,
        payload.sources[0].url
    );
    assert.equal(result.subtitles[0].format, 'vtt');
});

test('uses the movie endpoint without season or episode', async (t) => {
    t.mock.method(globalThis, 'fetch', async (url: string) => {
        assert.equal(
            String(url),
            'https://unitcod.forilas852.workers.dev/movie/550'
        );
        return Response.json({ ...payload, type: 'movie', tmdb_id: '550' });
    });
    assert.equal(
        (
            await new HuraWatchServer2().getMovieSources({
                ...episode,
                type: 'movie',
                tmdbId: '550'
            })
        ).sources.length,
        1
    );
});

test('ignores duplicate, malformed and unsupported sources', async (t) => {
    t.mock.method(globalThis, 'fetch', async () =>
        Response.json({
            ...payload,
            sources: [
                ...payload.sources,
                ...payload.sources,
                null,
                { url: 'javascript:alert(1)', format: 'hls' },
                { url: 'https://example.com/embed', format: 'embed' },
                {
                    url: 'https://user:password@example.com/movie.mp4',
                    format: 'mp4'
                },
                { url: 'https://example.com/movie.mp4', format: 'mp4' }
            ]
        })
    );
    assert.deepEqual(
        (await new HuraWatchServer2().getTVSources(episode)).sources.map(
            (s) => s.type
        ),
        ['hls', 'mp4']
    );
});

test('rejects an upstream response for the wrong episode', async (t) => {
    t.mock.method(globalThis, 'fetch', async () =>
        Response.json({ ...payload, episode: 5 })
    );
    const result = await new HuraWatchServer2().getTVSources(episode);
    assert.equal(result.sources.length, 0);
    assert.match(result.diagnostics[0].message, /different title or episode/);
});

test('does not make requests for invalid identifiers', async (t) => {
    const mock = t.mock.method(globalThis, 'fetch', async () => {
        throw new Error('Unexpected network call');
    });
    const provider = new HuraWatchServer2();
    for (const media of [
        { ...episode, tmdbId: '../550' },
        { ...episode, e: undefined },
        { ...episode, s: -1 }
    ]) {
        assert.equal((await provider.getTVSources(media)).sources.length, 0);
    }
    assert.equal(mock.mock.callCount(), 0);
});

test('reports HTTP errors, malformed responses and timeouts without leaking URLs', async (t) => {
    const responses = [
        () => Promise.resolve(new Response('', { status: 429 })),
        () => Promise.resolve(new Response('not json')),
        () => Promise.resolve(Response.json({ success: false, sources: [] })),
        () =>
            Promise.reject(
                new DOMException('signed-secret-url', 'TimeoutError')
            )
    ];
    const mock = t.mock.method(globalThis, 'fetch', responses[0]);
    for (const response of responses) {
        mock.mock.mockImplementation(response);
        const result = await new HuraWatchServer2().getTVSources(episode);
        assert.equal(result.sources.length, 0);
        assert.equal(result.diagnostics.length, 1);
        assert.doesNotMatch(result.diagnostics[0].message, /signed-secret-url/);
    }
});
