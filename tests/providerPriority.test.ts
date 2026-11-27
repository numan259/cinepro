import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BaseProvider, ProviderRegistry } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult
} from '@omss/framework';
import {
    configureProviderPriority,
    PRIMARY_PROVIDER_IDS
} from '../src/providerPriority.js';

const media: ProviderMediaObject = {
    type: 'tv',
    tmdbId: '243875',
    s: 3,
    e: 6,
    title: 'Fixture',
    imdbId: '',
    releaseYear: ''
};
const empty = (): ProviderResult => ({
    sources: [],
    subtitles: [],
    diagnostics: []
});
const found = (id: string): ProviderResult => ({
    ...empty(),
    sources: [
        {
            url: `https://example.com/${id}.m3u8`,
            type: 'hls',
            quality: '720',
            audioTracks: [],
            provider: { id, name: id }
        }
    ]
});

class Fixture extends BaseProvider {
    readonly name: string;
    readonly BASE_URL = 'https://example.com';
    readonly HEADERS = {};
    calls = 0;
    constructor(
        readonly id: string,
        private handler: (
            media: ProviderMediaObject
        ) => Promise<ProviderResult>,
        readonly enabled = true,
        readonly capabilities: ProviderCapabilities = {
            supportedContentTypes: ['movies', 'tv']
        }
    ) {
        super();
        this.name = id;
    }
    getMovieSources(media: ProviderMediaObject) {
        this.calls++;
        return this.handler(media);
    }
    getTVSources(media: ProviderMediaObject) {
        this.calls++;
        return this.handler(media);
    }
    async healthCheck() {
        return true;
    }
}
function setup(
    providers: Fixture[],
    options: Parameters<typeof configureProviderPriority>[1] = {}
) {
    const registry = new ProviderRegistry();
    providers.forEach((p) => registry.register(p));
    configureProviderPriority(registry, {
        validate: async () => true,
        ...options
    });
    return (request: ProviderMediaObject = { ...media }) =>
        Promise.all(
            registry
                .getProviders()
                .filter(
                    (p) =>
                        p.enabled &&
                        p.capabilities.supportedContentTypes.includes(
                            request.type === 'movie' ? 'movies' : 'tv'
                        )
                )
                .map((p) =>
                    request.type === 'movie'
                        ? p.getMovieSources(request)
                        : p.getTVSources(request)
                )
        );
}

test('primary success never invokes HuraWatch or future providers', async () => {
    const primary = new Fixture('vidsrc', async () => found('vidsrc'));
    const fallback = new Fixture('hurawatch-server2', async () =>
        found('hurawatch-server2')
    );
    const future = new Fixture('future-provider', async () =>
        found('future-provider')
    );
    const results = await setup([primary, fallback, future])();
    assert.equal(primary.calls, 1);
    assert.equal(fallback.calls, 0);
    assert.equal(future.calls, 0);
    assert.equal(results[0].sources[0].provider.id, 'vidsrc');
    assert.equal(results[1].sources.length, 0);
});

test('fallback waits for every primary, even if called first by the framework', async () => {
    let release!: (value: ProviderResult) => void;
    const waiting = new Promise<ProviderResult>((resolve) => {
        release = resolve;
    });
    const primary = new Fixture('vidsrc', async () => waiting);
    const other = new Fixture('vidnest', async () => empty());
    const fallback = new Fixture('hurawatch-server2', async () =>
        found('hurawatch-server2')
    );
    const future = new Fixture('future-provider', async () =>
        found('future-provider')
    );
    const pending = setup([fallback, future, primary, other])();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(primary.calls, 1);
    assert.equal(other.calls, 1);
    assert.equal(fallback.calls, 0);
    release(empty());
    const results = await pending;
    assert.equal(fallback.calls, 1);
    assert.equal(future.calls, 1);
    assert.equal(results[0].sources[0].provider.id, 'hurawatch-server2');
});

test('a late primary success still skips all fallbacks', async () => {
    let release!: (value: ProviderResult) => void;
    const waiting = new Promise<ProviderResult>((resolve) => {
        release = resolve;
    });
    const primary = new Fixture('vidsrc', async () => waiting);
    const fallback = new Fixture('hurawatch-server2', async () =>
        found('fallback')
    );
    const pending = setup([primary, fallback])();
    release(found('vidsrc'));
    await pending;
    assert.equal(fallback.calls, 0);
});

test('unreachable primary sources and thrown providers allow fallback', async () => {
    const primary = new Fixture('vidsrc', async () => found('vidsrc'));
    const broken = new Fixture('vidnest', async () => {
        throw new Error('Unavailable');
    });
    const fallback = new Fixture('hurawatch-server2', async () =>
        found('fallback')
    );
    const results = await setup([primary, broken, fallback], {
        validate: async () => false
    })();
    assert.equal(results[0].sources.length, 0);
    assert.equal(results[1].diagnostics.length, 1);
    assert.equal(fallback.calls, 1);
});

test('hung primary times out and late completion cannot replace fallback results', async () => {
    let release!: (value: ProviderResult) => void;
    const primary = new Fixture(
        'vidsrc',
        () =>
            new Promise((resolve) => {
                release = resolve;
            })
    );
    const fallback = new Fixture('hurawatch-server2', async () =>
        found('fallback')
    );
    const results = await setup([primary, fallback], { timeoutMs: 10 })();
    assert.match(results[0].diagnostics[0].message, /timed out/);
    assert.equal(fallback.calls, 1);
    release(found('late'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(results[0].sources.length, 0);
});

test('disabled and unsupported providers are not invoked', async () => {
    const disabled = new Fixture(
        'vidsrc',
        async () => found('disabled'),
        false
    );
    const movies = new Fixture('vidnest', async () => found('movie'), true, {
        supportedContentTypes: ['movies']
    });
    const fallback = new Fixture('new-provider', async () => found('fallback'));
    await setup([disabled, movies, fallback])();
    assert.equal(disabled.calls, 0);
    assert.equal(movies.calls, 0);
    assert.equal(fallback.calls, 1);
});

test('concurrent requests have independent stage decisions and no duplicate calls', async () => {
    const primary = new Fixture('vidsrc', async (request) =>
        request.e === 5 ? found('primary') : empty()
    );
    const fallback = new Fixture('hurawatch-server2', async () =>
        found('fallback')
    );
    const invoke = setup([primary, fallback]);
    const [a, b] = await Promise.all([
        invoke({ ...media, e: 5 }),
        invoke({ ...media, e: 6 })
    ]);
    assert.equal(primary.calls, 2);
    assert.equal(fallback.calls, 1);
    assert.equal(a[0].sources.length, 1);
    assert.equal(a[1].sources.length, 0);
    assert.equal(b[1].sources.length, 1);
});

test('movies follow the same policy and an empty fallback remains empty', async () => {
    const primary = new Fixture('vidsrc', async () => empty());
    const fallback = new Fixture('hurawatch-server2', async () => empty());
    const results = await setup([primary, fallback])({
        ...media,
        type: 'movie'
    });
    assert.equal(primary.calls, 1);
    assert.equal(fallback.calls, 1);
    assert.ok(results.every((result) => result.sources.length === 0));
    assert.equal(PRIMARY_PROVIDER_IDS.has('hurawatch-server2'), false);
    assert.equal(PRIMARY_PROVIDER_IDS.has('new-provider'), false);
});

test('future providers can delegate between their own source methods', async () => {
    class Delegating extends Fixture {
        override getTVSources(request: ProviderMediaObject) {
            return this.getMovieSources(request);
        }
    }
    const primary = new Fixture('vidsrc', async () => empty());
    const fallback = new Delegating('future-provider', async () =>
        found('future-provider')
    );
    const results = await setup([primary, fallback], { timeoutMs: 50 })();
    assert.equal(fallback.calls, 1);
    assert.equal(results[1].sources[0].provider.id, 'future-provider');
});
