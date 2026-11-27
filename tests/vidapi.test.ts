import { test } from 'node:test';
import assert from 'node:assert/strict';
import { VidApiProvider } from '../src/providers/vidapi/vidapi.js';
import type { ProviderMediaObject } from '@omss/framework';
class Probe extends VidApiProvider {
    session(
        media: ProviderMediaObject,
        request: (url: string) => Promise<Response>
    ) {
        return this.playerSession(media, request);
    }
}
test('VidApi discovers its own current player API and preserves exact TV coordinates', async () => {
    const requests: URL[] = [];
    const result = await new Probe().session(
        {
            type: 'tv',
            tmdbId: '1399',
            s: 1,
            e: 2,
            title: 'Game of Thrones',
            imdbId: '',
            releaseYear: '2011'
        },
        async (url) => {
            requests.push(new URL(url));
            return requests.length === 1
                ? Response.json({
                      src: 'https://player.example/embed/tv/1399/1/2'
                  })
                : new Response(
                      'const CONFIG = {"streamDataApiUrl":"https://data.example/api.php","idType":"tmdb","mediaId":"1399","apiToken":"session"};'
                  );
        }
    );
    assert.equal(requests[0].origin, 'https://vaplayer.ru');
    assert.equal(requests[0].searchParams.get('path'), '/embed/tv/1399/1/2');
    const api = new URL(result.config.api);
    assert.equal(api.origin, 'https://data.example');
    assert.equal(api.searchParams.get('season'), '1');
    assert.equal(api.searchParams.get('episode'), '2');
    assert.equal(api.searchParams.get('type'), 'tv');
    assert.equal(api.searchParams.has('stream_urls'), true);
    assert.equal(
        new URL(result.config.metaApi).searchParams.has('stream_urls'),
        false
    );
});
