import { test } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import { registerStreamRoutes } from '../src/streamRoutes.js';

const media =
    '#EXTM3U\n#EXT-X-TARGETDURATION:10\n#EXTINF:10,\n/streams/proxy?data=segment\n#EXT-X-ENDLIST\n';
const master =
    '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\n/streams/proxy?data=media\n';
const proxy =
    'http://localhost:3000/v1/proxy?data=' +
    encodeURIComponent(
        JSON.stringify({ url: 'https://example.com/movie.m3u8' })
    );

for (const [label, bodies, expected] of [
    [
        'direct media playlist',
        [media, new Uint8Array([0x47, 0x40, 0, 0x10])],
        302
    ],
    [
        'master then media playlist',
        [master, media, new Uint8Array([0x47, 0x40, 0, 0x10])],
        302
    ],
    [
        'HTML masquerading as a segment',
        [media, '<!doctype html><html>Access denied</html>'],
        404
    ],
    ['JSON masquerading as a segment', [media, '{"error":"missing"}'], 404],
    ['empty segment', [media, ''], 404],
    ['non-playlist source', ['<html>No video</html>'], 404],
    ['playlist loop', [master, master, master, master, master], 404]
] as const) {
    test(`stream route handles ${label}`, async (t) => {
        const app = Fastify();
        t.after(() => app.close());
        app.get('/v1/tv/:id/seasons/:s/episodes/:e', async () => ({
            sources: [
                {
                    url: proxy,
                    type: 'hls',
                    provider: { id: 'fixture', name: 'Fixture' }
                }
            ]
        }));
        registerStreamRoutes(app);
        let index = 0;
        t.mock.method(globalThis, 'fetch', async () => {
            assert.ok(index < bodies.length, 'Unexpected extra request');
            return new Response(bodies[index++] as BodyInit, {
                headers: { 'Content-Type': 'application/octet-stream' }
            });
        });
        const response = await app.inject('/streams/tv/243875/3/6/master.m3u8');
        assert.equal(response.statusCode, expected);
        assert.equal(index, bodies.length);
        if (expected === 302)
            assert.match(
                response.headers.location!,
                /^\/streams\/proxy\?data=/
            );
    });
}
