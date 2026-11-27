import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HuraWatchServer2 } from '../src/providers/hurawatch/hurawatch.js';
import { VixSrcProvider } from '../src/providers/vixsrc/vixsrc.js';
import { PeachifyProvider } from '../src/providers/peachify/peachify.js';
import { StreamMafiaProvider } from '../src/providers/streammafia/streammafia.js';
import type { ProviderMediaObject } from '@omss/framework';

const movie: ProviderMediaObject = {
    type: 'movie',
    tmdbId: '1',
    title: 'Fixture',
    releaseYear: '2024',
    imdbId: ''
};

test('HuraWatch attaches language evidence per stream without changing resolution', async (t) => {
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => {
        calls++;
        return Response.json({
            success: true,
            type: 'movie',
            tmdb_id: '1',
            sources: [
                {
                    url: 'https://example.com/tr.m3u8',
                    language: 'Türkçe Dublaj'
                },
                { url: 'https://example.com/ja.m3u8', language: 'Japanese' },
                { url: 'https://example.com/unknown.m3u8' }
            ],
            subtitles: [
                { url: 'https://example.com/tr.vtt', language: 'Turkish' }
            ]
        });
    });
    const result = await new HuraWatchServer2().getMovieSources(movie);
    assert.equal(calls, 1);
    assert.equal(result.sources.length, 3);
    assert.deepEqual(result.sources[0].audioLanguages, ['tr']);
    assert.equal(result.sources[0].audioType, 'dubbed');
    assert.deepEqual(result.sources[1].audioLanguages, ['ja']);
    assert.deepEqual(result.sources[2].audioLanguages, []);
    assert.deepEqual(result.sources[2].subtitleLanguages, ['tr']);
});

test('VixSrc consumes existing manifest evidence and never fabricates English', () => {
    const provider = new VixSrcProvider();
    const variant =
        '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720\n720.m3u8';
    const parse = (manifest: string) =>
        provider['parsePlaylist'](
            manifest,
            'https://example.com/master.m3u8',
            'https://example.com/player',
            movie
        ).sources[0];
    assert.deepEqual(parse(variant).audioTracks, []);
    assert.deepEqual(parse(variant).audioLanguages, []);
    assert.deepEqual(
        parse(
            variant +
                '\n#EXT-X-MEDIA:TYPE=AUDIO,LANGUAGE="tur"\n#EXT-X-MEDIA:TYPE=AUDIO,LANGUAGE="jpn"'
        ).audioLanguages,
        ['tr', 'ja']
    );
});

test('Peachify uses explicit audio fields, not titles or default Original labels', () => {
    const provider = new PeachifyProvider();
    const parse = (fields: Record<string, string>) =>
        provider['parseSource'](
            { url: 'https://example.com/stream.m3u8', ...fields },
            'fixture'
        )!;
    assert.deepEqual(
        parse({ language: 'Japanese' }).languageMetadata.audioLanguages,
        ['ja']
    );
    assert.equal(
        parse({ dub: 'Türkçe Dublaj' }).languageMetadata.audioType,
        'dubbed'
    );
    assert.deepEqual(
        parse({ title: 'English' }).languageMetadata.audioLanguages,
        []
    );
    assert.equal(parse({}).languageMetadata.audioType, 'unknown');
});

test('StreamMafia reuses fetched manifest and API evidence', async (t) => {
    let calls = 0;
    t.mock.method(globalThis, 'fetch', async () => {
        calls++;
        return new Response(
            '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,LANGUAGE="ja"\n#EXT-X-MEDIA:TYPE=SUBTITLES,LANGUAGE="eng"'
        );
    });
    const provider = new StreamMafiaProvider();
    const sources = await provider['extractSourcesFromApi'](
        { stream: { hls_streaming: 'https://example.com/master.m3u8' } },
        { language: 'tr', label: 'Turkish' }
    );
    assert.equal(calls, 1);
    assert.deepEqual(sources[0].audioLanguages, ['ja']);
    assert.deepEqual(sources[0].subtitleLanguages, ['en']);
});
