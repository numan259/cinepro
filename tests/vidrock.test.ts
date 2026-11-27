import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv } from 'node:crypto';
import { decodeStreamUrl } from '../src/providers/vidrock/decrypt.js';
import { VidRockProvider } from '../src/providers/vidrock/vidrock.js';

function encrypted(url: string) {
    const iv = Buffer.alloc(12, 7);
    const key = Buffer.from(
        '7f3e9c2a8b5d1f4e6a9c3b7d2e5f8a1c4b6d9e2f5a8c1b4d7e9f2a5c8b1d4e7f',
        'hex'
    );
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    const bytes = Buffer.concat([cipher.update(url), cipher.final()]);
    return Buffer.concat([iv, bytes, cipher.getAuthTag()]).toString(
        'base64url'
    );
}

test('VidRock decodes authenticated URL envelopes and rejects corruption or unsafe URLs', () => {
    const value = encrypted('https://cdn.example/master.m3u8');
    assert.equal(decodeStreamUrl(value), 'https://cdn.example/master.m3u8');
    assert.throws(() => decodeStreamUrl('broken'));
    assert.throws(() => decodeStreamUrl(encrypted('javascript:alert(1)')));
    assert.throws(() =>
        decodeStreamUrl(
            value.slice(0, 20) +
                (value[20] === 'a' ? 'b' : 'a') +
                value.slice(21)
        )
    );
});

test('VidRock uses current TV path and keeps valid entries when another entry is malformed', async (t) => {
    const paths: string[] = [];
    t.mock.method(globalThis, 'fetch', async (input: string) => {
        paths.push(input);
        return Response.json(
            input.includes('sub.vdrk.site')
                ? []
                : {
                      Good: {
                          url: encrypted('https://cdn.example/video.mp4'),
                          type: 'mp4',
                          language: 'English'
                      },
                      Bad: { url: 'invalid' }
                  }
        );
    });
    const result = await new VidRockProvider().getTVSources({
        type: 'tv',
        tmdbId: '1421',
        s: 1,
        e: 1,
        title: 'Modern Family',
        imdbId: '',
        releaseYear: '2009'
    });
    assert.equal(paths[0], 'https://vidrock.net/api/tv/1421/1/1');
    assert.equal(result.sources.length, 1);
    assert.equal(result.sources[0].type, 'mp4');
    assert.equal(result.sources[0].quality, 'Auto');
});
