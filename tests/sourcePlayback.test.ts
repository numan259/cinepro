import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import type http from 'node:http';
import Fastify from 'fastify';
import {
    PlaybackTokens,
    registerSourcePlayback,
    publicAddress,
    playbackExpiry,
    fetchPlayback,
    cleanUpstreamHeaders,
    type PlaybackFetch,
    type PlaybackTarget
} from '../src/sourcePlayback.js';

function response(
    url: string,
    body: string | Buffer,
    headers = {},
    status = 200
) {
    return {
        url,
        status,
        headers,
        body: Readable.from([body]) as http.IncomingMessage
    };
}
function target(url: string, type?: 'hls' | 'mp4'): PlaybackTarget {
    return {
        url,
        type,
        expires: Date.now() + 60_000,
        headers: {
            Referer: 'https://player.example',
            Cookie: 'upstream-secret'
        }
    };
}

test('opaque capabilities hide headers, reject tampering/expiration and cannot mint arbitrary targets', async (t) => {
    let now = Date.now();
    const tokens = new PlaybackTokens(() => now);
    const original = target('https://cdn.example/video.mp4', 'mp4');
    const token = tokens.issue(original);
    assert.ok(
        !Buffer.from(token, 'base64url').toString().includes('upstream-secret')
    );
    assert.deepEqual(tokens.read(token), original);
    assert.throws(() =>
        tokens.read(
            token.slice(0, 20) +
                (token[20] === 'a' ? 'b' : 'a') +
                token.slice(21)
        )
    );
    now += 120_000;
    assert.throws(() => tokens.read(token));
    const app = Fastify();
    t.after(() => app.close());
    let calls = 0;
    registerSourcePlayback(app, tokens, async () => {
        calls++;
        throw new Error('must not fetch');
    });
    assert.equal(
        (await app.inject('/streams/source/resource?url=https://example.com'))
            .statusCode,
        410
    );
    assert.equal(
        (await app.inject('/streams/source/resource?token=' + token))
            .statusCode,
        410
    );
    assert.equal(calls, 0);
});

test('HLS preserves tracks, groups and defaults; rewrites variants, subtitles, keys and maps', async (t) => {
    const tokens = new PlaybackTokens();
    const app = Fastify();
    t.after(() => app.close());
    const requested: PlaybackTarget[] = [];
    const upstream: PlaybackFetch = async (value) => {
        requested.push(value);
        if (value.url === 'https://cdn.example/master.m3u8')
            return response(
                value.url,
                '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Turkish",LANGUAGE="tr",DEFAULT=YES,AUTOSELECT=YES,URI="audio/tr.m3u8"\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",NAME="Japanese",LANGUAGE="ja",DEFAULT=NO,URI="audio/ja.m3u8"\n#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",LANGUAGE="en",URI="sub/en.m3u8"\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,AUDIO="audio",SUBTITLES="subs"\nvideo/720.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,AUDIO="audio",SUBTITLES="subs"\nvideo/1080.m3u8\n',
                { 'content-type': 'application/vnd.apple.mpegurl' }
            );
        if (value.url.endsWith('.m3u8'))
            return response(
                value.url,
                '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="../key.bin"\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:6,\nsegment.ts\n#EXT-X-ENDLIST',
                { 'content-type': 'application/vnd.apple.mpegurl' }
            );
        return response(value.url, Buffer.from([0x47, 1, 2, 3]), {
            'content-type': 'application/octet-stream'
        });
    };
    registerSourcePlayback(app, tokens, upstream);
    const master = await app.inject(
        tokens.path(target('https://cdn.example/master.m3u8', 'hls'))
    );
    assert.equal(master.statusCode, 200);
    assert.match(master.body, /LANGUAGE="tr",DEFAULT=YES,AUTOSELECT=YES/);
    assert.match(master.body, /LANGUAGE="ja",DEFAULT=NO/);
    assert.equal(
        (master.body.match(/AUDIO="audio",SUBTITLES="subs"/g) ?? []).length,
        2
    );
    const paths = [...master.body.matchAll(/URI="([^"]+)"/g)]
        .map((m) => m[1])
        .concat(
            master.body
                .split('\n')
                .filter((line) => line.startsWith('/streams/'))
        );
    assert.equal(paths.length, 5);
    for (const path of paths) {
        const playlist = await app.inject(path);
        assert.equal(playlist.statusCode, 200);
        const children = [...playlist.body.matchAll(/URI="([^"]+)"/g)]
            .map((m) => m[1])
            .concat(
                playlist.body
                    .split('\n')
                    .filter((line) => line.startsWith('/streams/'))
            );
        assert.equal(children.length, 3);
        for (const child of children)
            assert.equal((await app.inject(child)).statusCode, 200);
    }
    assert.ok(
        requested.some((r) => r.url === 'https://cdn.example/video/init.mp4')
    );
    assert.ok(requested.some((r) => r.url === 'https://cdn.example/key.bin'));
    assert.ok(requested.every((r) => r.headers?.Cookie === 'upstream-secret'));
    assert.ok(!master.body.includes('upstream-secret'));
});

test('distinct provider URLs do not silently fallback and MP4 preserves range/HEAD', async (t) => {
    const tokens = new PlaybackTokens();
    const app = Fastify();
    t.after(() => app.close());
    const calls: string[] = [];
    registerSourcePlayback(app, tokens, async (value, _signal, method) => {
        calls.push(value.url);
        if (value.url.includes('broken'))
            return response(value.url, 'private error', {}, 403);
        assert.equal(value.headers?.Referer, 'https://player.example');
        if (method === 'HEAD')
            return response(value.url, '', {
                'content-length': '1000',
                'accept-ranges': 'bytes'
            });
        assert.equal(value.headers?.range, 'bytes=10-13');
        return response(
            value.url,
            Buffer.from([1, 2, 3, 4]),
            {
                'content-range': 'bytes 10-13/1000',
                'content-length': '4',
                'accept-ranges': 'bytes',
                'content-type': 'video/mp4'
            },
            206
        );
    });
    const broken = await app.inject(
        tokens.path(target('https://cdn.example/broken.mp4', 'mp4'))
    );
    assert.equal(broken.statusCode, 502);
    assert.equal(calls.length, 1);
    assert.ok(!broken.body.includes('private error'));
    const good = tokens.path(target('https://cdn.example/good.mp4', 'mp4'));
    const range = await app.inject({
        url: good,
        headers: { range: 'bytes=10-13' }
    });
    assert.equal(range.statusCode, 206);
    assert.equal(range.headers['content-range'], 'bytes 10-13/1000');
    assert.equal(range.rawPayload.length, 4);
    assert.equal(range.headers['accept-ranges'], 'bytes');
    const head = await app.inject({ url: good, method: 'HEAD' });
    assert.equal(head.statusCode, 200);
    assert.equal(head.body, '');
});

test('blocks private, loopback, mapped, reserved upstream addresses and bad schemes', async () => {
    for (const ip of [
        '127.0.0.1',
        '10.1.2.3',
        '169.254.169.254',
        '100.64.0.1',
        '192.168.1.1',
        '::1',
        '::ffff:127.0.0.1',
        'fc00::1',
        'fe80::1',
        '2002:7f00:1::',
        '2001:db8::1'
    ])
        assert.equal(publicAddress(ip), false, ip);
    assert.equal(publicAddress('1.1.1.1'), true);
    assert.equal(publicAddress('2606:4700:4700::1111'), true);
    const signal = AbortSignal.timeout(500);
    await assert.rejects(
        fetchPlayback(target('http://127.0.0.1/'), signal, 'GET')
    );
    assert.throws(() =>
        new PlaybackTokens().issue(target('file:///etc/passwd'))
    );
    assert.deepEqual(
        cleanUpstreamHeaders({
            Host: 'internal',
            Cookie: 'valid',
            'X-Bad': 'value\r\nInjected: true'
        }),
        { Cookie: 'valid', 'Accept-Encoding': 'identity' }
    );
});

test('known signed expiry caps token lifetime, with five-second safety margin', () => {
    const now = 1_800_000_000_000;
    assert.equal(
        playbackExpiry('https://cdn.example/a?exp=1800000060', now),
        now + 55_000
    );
    assert.equal(playbackExpiry('https://cdn.example/a', now), now + 7_200_000);
});

test('cross-origin child resources strip cookies and authorize only signed targets', async (t) => {
    const tokens = new PlaybackTokens();
    const app = Fastify();
    t.after(() => app.close());
    registerSourcePlayback(app, tokens, async (value) =>
        response(
            value.url,
            '#EXTM3U\n#EXTINF:5,\nhttps://other.example/segment.ts',
            { 'content-type': 'application/vnd.apple.mpegurl' }
        )
    );
    const playlist = await app.inject(
        tokens.path(target('https://cdn.example/master.m3u8', 'hls'))
    );
    assert.equal(playlist.statusCode, 200, playlist.body);
    const child = playlist.body.split('\n').at(-1)!;
    const decoded = tokens.read(
        new URL(child, 'http://localhost').searchParams.get('token')!
    );
    assert.equal(decoded.headers?.Cookie, undefined);
    assert.equal(decoded.headers?.Referer, 'https://player.example');
});

test('external subtitles convert SRT to VTT and reject invalid upstream bodies', async (t) => {
    const tokens = new PlaybackTokens();
    const app = Fastify();
    t.after(() => app.close());
    let body = '1\n00:00:01,000 --> 00:00:02,000\nHello\n';
    registerSourcePlayback(app, tokens, async (target) =>
        response(target.url, body)
    );
    const url = tokens.path({
        ...target('https://subs.example/file.srt'),
        subtitleFormat: 'srt'
    });
    const res = await app.inject(url);
    assert.equal(res.statusCode, 200);
    assert.match(res.headers['content-type']!, /text\/vtt/);
    assert.match(res.body, /WEBVTT/);
    assert.match(res.body, /00:00:01\.000 --> 00:00:02\.000/);
    body = '<html>blocked</html>';
    assert.equal((await app.inject(url)).statusCode, 502);
});

test('mislabelled encrypted HLS resources preserve bytes but actual HTML errors remain rejected', async (t) => {
    const app = Fastify();
    const tokens = new PlaybackTokens();
    t.after(() => app.close());
    let body: Buffer | string = Buffer.alloc(1024, 0x81);
    registerSourcePlayback(app, tokens, async (target) =>
        response(target.url, body, { 'content-type': 'text/html' }, 206)
    );
    const path = tokens.path({
        ...target('https://cdn.example/encrypted'),
        binary: true
    });
    const result = await app.inject({
        url: path,
        headers: { range: 'bytes=0-1023' }
    });
    assert.equal(result.statusCode, 206);
    assert.equal(result.headers['content-type'], 'application/octet-stream');
    assert.deepEqual(result.rawPayload, body);
    body = '<!DOCTYPE html><html>Access denied</html>';
    assert.equal((await app.inject(path)).statusCode, 502);
});

test('extensionless HLS variants are rewritten and session tokens stay on their original host', async (t) => {
    const tokens = new PlaybackTokens();
    const app = Fastify();
    t.after(() => app.close());
    registerSourcePlayback(app, tokens, async (value) =>
        response(
            value.url,
            value.url.includes('/master')
                ? '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nquality\n#EXT-X-STREAM-INF:BANDWIDTH=2000\nhttps://other.example/quality\n'
                : '#EXTM3U\n#EXTINF:10,\nsegment.html\n#EXTINF:10,\nexplicit.html?token=child\n',
            { 'content-type': 'text/plain' }
        )
    );
    const root = {
        ...target('https://cdn.example/master?token=secret', 'hls'),
        inheritToken: true
    };
    const master = await app.inject(tokens.path(root));
    const paths = master.body
        .split('\n')
        .filter((line) => line && !line.startsWith('#'));
    const read = (path: string) =>
        tokens.read(
            new URL(path, 'https://local.example').searchParams.get('token')!
        );
    const variant = read(paths[0]);
    assert.equal(variant.type, 'hls');
    assert.equal(variant.url, 'https://cdn.example/quality?token=secret');
    const cross = read(paths[1]);
    assert.equal(cross.url, 'https://other.example/quality');
    assert.equal(cross.inheritToken, undefined);
    const media = await app.inject(paths[0]);
    const segments = media.body
        .split('\n')
        .filter((line) => line && !line.startsWith('#'))
        .map(read);
    assert.equal(
        segments[0].url,
        'https://cdn.example/segment.html?token=secret'
    );
    assert.equal(segments[0].binary, true);
    assert.equal(
        segments[1].url,
        'https://cdn.example/explicit.html?token=child'
    );
});
