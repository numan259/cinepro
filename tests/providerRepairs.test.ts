import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHash } from 'node:crypto';
import { VidNestProvider } from '../src/providers/vidnest/vidnest.js';
import { VidZeeProvider } from '../src/providers/vidzee/vidzee.js';
import { VixSrcProvider } from '../src/providers/vixsrc/vixsrc.js';
import { decodeStreamResponse } from '../src/providers/vidzee/decrypt.js';
import { decryptEnvelope } from '../src/providers/vidnest/decrypt.js';

const movie = {
    type: 'movie' as const,
    tmdbId: '324857',
    title: 'Fixture',
    releaseYear: '2018',
    imdbId: ''
};
function envelope(root: unknown) {
    const n = 'fixture-response-nonce';
    const key = createHash('sha256')
        .update(`${n}|K3p8vQ2mX9rL5wZ0fN7bG1sH4tJ6dC9_y8S3wM1nQ5pL2`)
        .digest();
    const iv = Buffer.alloc(12, 3);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const bytes = Buffer.concat([
        cipher.update(JSON.stringify(root)),
        cipher.final()
    ]);
    return {
        v: 2,
        n,
        d: Buffer.concat([iv, bytes, cipher.getAuthTag()]).toString('base64url')
    };
}

test('VidNest supplies fresh request nonces and preserves healthy servers when another envelope is invalid', async (t) => {
    const nonces = new Set<string>();
    t.mock.method(globalThis, 'fetch', async (input: URL | string) => {
        const url = new URL(input);
        const nonce = url.searchParams.get('_n')!;
        assert.match(nonce, /^[A-Za-z0-9_-]{22}$/);
        assert.ok(!nonces.has(nonce));
        nonces.add(nonce);
        if (url.pathname.startsWith('/onehd/'))
            return Response.json(
                envelope({
                    streams: [
                        {
                            url: '/hls/fixture',
                            type: 'hls',
                            language: 'English'
                        }
                    ],
                    subtitles: [
                        { url: 'https://cdn.example/en.vtt', lang: 'English' }
                    ]
                })
            );
        if (url.pathname.startsWith('/vidlink/'))
            return Response.json({ v: 2, n: 'wrong', d: 'broken' });
        return Response.json({ error: 'unavailable' }, { status: 404 });
    });
    const result = await new VidNestProvider().getMovieSources(movie);
    assert.equal(result.sources.length, 1);
    assert.equal(result.subtitles.length, 1);
    assert.equal(
        JSON.parse(new URL(result.sources[0].url).searchParams.get('data')!)
            .url,
        'https://vidrift-cf.money-2.workers.dev/hls/fixture'
    );
    assert.equal(result.diagnostics.length, 1);
    assert.throws(() =>
        decryptEnvelope({ ...envelope({ ok: true }), n: 'wrong' })
    );
});

// Known-answer vector produced with the public VidZee player's WASM decoder.
const ciphertext =
    'JHdmKJxbY01g15bnCKQtdTv5LiUdu0TtFN30RxwglCMLRYSK/U++JKy/mRsWWRCyWr5p4xudrGkTFtEX4bD9tc6CFJrKgNWzg+DPQuugKYj6M3u1Tq/Wnxsof+VpHLtR72y4pumTteO/V6lROqbe';
test('VidZee matches the public player decoder and preserves required playback Origin/Referer', async (t) => {
    assert.deepEqual(decodeStreamResponse(ciphertext), {
        url: 'https://cdn.example/master.m3u8',
        language: 'English',
        headers: { Origin: 'https://player.vidzee.wtf' }
    });
    assert.throws(() => decodeStreamResponse('invalid'));
    const paths: string[] = [];
    t.mock.method(globalThis, 'fetch', async (input: string) => {
        paths.push(input);
        return Response.json(
            input.includes('/subs/')
                ? [{ file: 'https://cdn.example/en.vtt', label: 'English' }]
                : { c: ciphertext }
        );
    });
    const result = await new VidZeeProvider().getTVSources({
        ...movie,
        type: 'tv',
        tmdbId: '1396',
        s: 1,
        e: 1
    });
    assert.ok(paths.some((p) => p.endsWith('/streams/tv/1396/1/1?s=peak&e=1')));
    assert.equal(result.sources.length, 1);
    const decoded = JSON.parse(
        new URL(result.sources[0].url).searchParams.get('data')!
    );
    assert.equal(decoded.headers.Origin, 'https://player.vidzee.wtf');
    assert.equal(decoded.headers.Referer, 'https://player.vidzee.wtf/');
    assert.equal(result.subtitles.length, 1);
});

test('VixSrc preserves signed playlist parameters without adding obsolete h=1', async (t) => {
    const expiry = Math.floor(Date.now() / 1000) + 3600;
    t.mock.method(
        globalThis,
        'fetch',
        async (input: string, init?: RequestInit) => {
            const url = new URL(input);
            if (url.pathname.startsWith('/api/'))
                return Response.json({
                    src: 'https://vixsrc.to/embed/fixture'
                });
            if (url.pathname.startsWith('/embed/'))
                return new Response(
                    `url: 'https://cdn.example/master.m3u8?existing=yes', 'token': 'fixture', 'expires': '${expiry}'`
                );
            assert.equal(url.searchParams.get('h'), null);
            assert.equal(url.searchParams.get('existing'), 'yes');
            assert.equal(
                (init?.headers as Record<string, string>).Referer,
                'https://vixsrc.to/embed/fixture'
            );
            return new Response(
                '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=1280x720\n720.m3u8'
            );
        }
    );
    assert.equal(
        (await new VixSrcProvider().getMovieSources(movie)).sources.length,
        1
    );
});
