import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import {
    languageMetadata,
    manifestLanguageMetadata,
    normalizeLanguage,
    parseLanguagePreferences,
    rankSources
} from '../src/languages.js';
import { registerLanguageRoutes } from '../src/languageRoutes.js';
import { registerStreamRoutes } from '../src/streamRoutes.js';

test('normalizes language names, ISO aliases, tags and preserves unknown values', () => {
    for (const [input, expected] of Object.entries({
        Turkish: 'tr',
        TUR: 'tr',
        tur: 'tr',
        Türkçe: 'tr',
        English: 'en',
        ENG: 'en',
        Japanese: 'ja',
        jpn: 'ja',
        KOR: 'ko',
        Arabic: 'ar',
        ara: 'ar',
        German: 'de',
        pt_br: 'pt-BR',
        Klingonish: 'Klingonish'
    })) {
        assert.equal(normalizeLanguage(input), expected);
    }
});

test('explicit Turkish labels distinguish dubbed, subtitled and original audio', () => {
    assert.deepEqual(
        languageMetadata({ audio: ['Türkçe Dublaj'] }).audioLanguages,
        ['tr']
    );
    assert.equal(
        languageMetadata({ labels: ['Türkçe Dublaj'] }).audioType,
        'dubbed'
    );
    const sub = languageMetadata({ labels: ['Türkçe Altyazı'] });
    assert.deepEqual(sub.subtitleLanguages, ['tr']);
    assert.deepEqual(sub.audioLanguages, []);
    const original = languageMetadata({ labels: ['Orijinal Dil'] });
    assert.equal(original.audioType, 'original');
    assert.deepEqual(original.audioLanguages, []);
    assert.equal(
        languageMetadata({ audio: ['Japanese'] }).audioType,
        'unknown'
    );
    assert.equal(
        languageMetadata({ audio: ['English'], provenance: 'inferred' })
            .languageMetadataSource,
        'inferred'
    );
});

test('extracts multiple tracks from existing manifests regardless of attribute order', () => {
    const metadata = manifestLanguageMetadata(
        '#EXTM3U\n#EXT-X-MEDIA:GROUP-ID="a",LANGUAGE="tur",TYPE=AUDIO,NAME="Turkish"\n#EXT-X-MEDIA:TYPE=AUDIO,LANGUAGE="eng"\n#EXT-X-MEDIA:TYPE=SUBTITLES,LANGUAGE="tr",URI="tr.m3u8"'
    );
    assert.deepEqual(metadata.audioLanguages, ['tr', 'en']);
    assert.deepEqual(metadata.subtitleLanguages, ['tr']);
    assert.equal(metadata.languageMetadataSource, 'verified');
    assert.deepEqual(manifestLanguageMetadata('#EXTM3U').subtitleLanguages, []);
});

const fixture = [
    {
        id: 'mismatch',
        ...languageMetadata({ audio: ['ja'], subtitles: ['en'] })
    },
    { id: 'unknown', ...languageMetadata({}) },
    {
        id: 'subtitle',
        ...languageMetadata({ audio: ['ja'], subtitles: ['tr'] })
    },
    { id: 'audio', ...languageMetadata({ audio: ['tr'], subtitles: ['en'] }) },
    {
        id: 'both',
        ...languageMetadata({ audio: ['en', 'tr'], subtitles: ['tr', 'en'] })
    }
];
for (const [mode, expected] of [
    ['audio', ['both', 'audio', 'subtitle', 'unknown', 'mismatch']],
    ['subtitle', ['both', 'subtitle', 'audio', 'unknown', 'mismatch']],
    ['balanced', ['both', 'subtitle', 'audio', 'unknown', 'mismatch']]
] as const)
    test(`${mode} ranking retains all fallbacks and stable ties`, () => {
        const results = rankSources(fixture, {
            preferredAudioLanguage: 'tr',
            preferredSubtitleLanguage: 'tr',
            languagePriority: mode
        });
        assert.deepEqual(
            results.map((s) => s.id),
            expected
        );
        assert.deepEqual(
            results.find((s) => s.id === 'unknown')?.languageMatch,
            { audio: null, subtitle: null }
        );
        assert.deepEqual(results[0].languageMatch, {
            audio: true,
            subtitle: true
        });
    });

test('no preferences preserve order; missing/unrecognized tracks are not mismatches', () => {
    assert.deepEqual(
        rankSources(fixture, {}).map((s) => s.id),
        fixture.map((s) => s.id)
    );
    const results = rankSources(fixture, { preferredAudioLanguage: 'ko' });
    assert.equal(results[0].id, 'unknown');
    assert.equal(results.length, fixture.length);
    assert.equal(
        rankSources([languageMetadata({ audio: ['mystery'] })], {
            preferredAudioLanguage: 'tr'
        })[0].languageMatch.audio,
        null
    );
    assert.equal(
        rankSources([languageMetadata({ audio: ['tr-TR'] })], {
            preferredAudioLanguage: 'tr'
        })[0].languageMatch.audio,
        true
    );
});

test('validates language parameters, including repeated values', () => {
    assert.deepEqual(
        parseLanguagePreferences({
            preferredAudioLanguage: 'TUR',
            preferredSubtitleLanguage: 'English'
        }),
        { preferredAudioLanguage: 'tr', preferredSubtitleLanguage: 'en' }
    );
    for (const value of [
        '',
        'not-a-language',
        'en-<script>',
        'tr-!',
        '<script>',
        ['tr', 'en'],
        1,
        null
    ])
        assert.throws(() =>
            parseLanguagePreferences({ preferredAudioLanguage: value })
        );
    assert.throws(() =>
        parseLanguagePreferences({ languagePriority: 'fastest' })
    );
});

test('movie and TV HTTP endpoints rank shared cached objects independently', async (t) => {
    const app = Fastify();
    t.after(() => app.close());
    const cached = {
        responseId: 'same',
        sources: fixture,
        subtitles: [],
        diagnostics: []
    };
    const before = JSON.stringify(cached);
    // Match OMSS startup: hooks are installed after its routes are registered.
    app.get('/v1/movies/:id', async () => cached);
    app.get('/v1/tv/:id/seasons/:s/episodes/:e', async () => cached);
    registerLanguageRoutes(app);
    for (const path of ['/v1/movies/1', '/v1/tv/1/seasons/1/episodes/1']) {
        const [tr, ja, neutral] = await Promise.all([
            app.inject(
                path +
                    '?preferredAudioLanguage=TUR&preferredSubtitleLanguage=tr'
            ),
            app.inject(path + '?preferredAudioLanguage=ja'),
            app.inject(path)
        ]);
        assert.equal(tr.statusCode, 200);
        assert.equal(tr.json().sources[0].id, 'both');
        assert.equal(ja.json().sources[0].id, 'mismatch');
        assert.deepEqual(
            neutral.json().sources.map((s: { id: string }) => s.id),
            fixture.map((s) => s.id)
        );
        assert.equal(neutral.json().responseId, 'same');
        assert.equal(
            (
                await app.inject(
                    path +
                        '?preferredAudioLanguage=tr&preferredAudioLanguage=en'
                )
            ).statusCode,
            400
        );
    }
    assert.equal(JSON.stringify(cached), before);
});

test('legacy hardcoded tracks and global subtitles are not promoted to verified metadata', async (t) => {
    const app = Fastify();
    t.after(() => app.close());
    registerLanguageRoutes(app);
    app.get('/v1/movies/:id', async () => ({
        sources: [{ audioTracks: [{ language: 'eng' }] }],
        subtitles: [{ label: 'Turkish' }]
    }));
    const response = await app.inject(
        '/v1/movies/1?preferredAudioLanguage=en&preferredSubtitleLanguage=tr'
    );
    assert.deepEqual(response.json().sources[0].languageMatch, {
        audio: null,
        subtitle: null
    });
    assert.equal(response.json().sources[0].audioTracks[0].language, 'eng');
});

test('browser route forwards preferences and language ranking wins over format ties', async (t) => {
    const app = Fastify();
    t.after(() => app.close());
    const proxy = (name: string) =>
        'http://localhost/v1/proxy?data=' +
        encodeURIComponent(
            JSON.stringify({ url: `https://example.com/${name}` })
        );
    app.get('/v1/movies/:id', async (request) => {
        assert.equal(
            (request.query as Record<string, string>).preferredAudioLanguage,
            'tr'
        );
        return {
            sources: [
                {
                    url: proxy('english'),
                    type: 'mp4',
                    ...languageMetadata({ audio: ['en'] })
                },
                {
                    url: proxy('turkish'),
                    type: 'mp4',
                    ...languageMetadata({ audio: ['tr'] })
                }
            ]
        };
    });
    registerLanguageRoutes(app);
    registerStreamRoutes(app);
    t.mock.method(globalThis, 'fetch', async () => new Response('video'));
    const response = await app.inject(
        '/streams/movie/1/master.m3u8?preferredAudioLanguage=TUR'
    );
    assert.equal(response.statusCode, 302);
    const data = new URL(
        response.headers.location!,
        'http://localhost'
    ).searchParams.get('data')!;
    assert.equal(
        JSON.parse(Buffer.from(data.slice(4), 'base64url').toString()).url,
        'https://example.com/turkish'
    );
    assert.equal(
        (await app.inject('/streams/movie/1?languagePriority=invalid'))
            .statusCode,
        400
    );
});

test('proxy preserves upstream audio defaults', async (t) => {
    const app = Fastify();
    t.after(() => app.close());
    registerStreamRoutes(app);
    const manifest =
        '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,LANGUAGE="tur",DEFAULT=YES,AUTOSELECT=YES,URI="tr.m3u8"';
    t.mock.method(
        globalThis,
        'fetch',
        async () =>
            new Response(manifest, {
                headers: { 'content-type': 'application/vnd.apple.mpegurl' }
            })
    );
    const data =
        'b64.' +
        Buffer.from(
            JSON.stringify({ url: 'https://example.com/master.m3u8' })
        ).toString('base64url');
    const response = await app.inject('/streams/proxy?data=' + data);
    assert.equal(response.statusCode, 200);
    assert.match(response.body, /LANGUAGE="tur",DEFAULT=YES,AUTOSELECT=YES/);
});
