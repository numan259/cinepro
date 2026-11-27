import { ProxyService } from '@omss/framework';
import type {
    BaseProvider,
    ProviderMediaObject,
    ProviderRegistry,
    ProviderResult,
    Source
} from '@omss/framework';

// Freeze the providers that existed before HuraWatch was added. Unknown IDs
// deliberately default to fallback; do not append new providers here by default.
export const PRIMARY_PROVIDER_IDS: ReadonlySet<string> = new Set([
    '02moviedownloader',
    'anyembed',
    'CineSu',
    'fmovies4u',
    'fsharetv',
    'Icefy',
    'Peachify',
    'popr',
    'streammafia',
    'tulnex',
    'vidapi',
    'Videasy',
    'vidnest',
    'vidrock',
    'vidsrc',
    'vidzee',
    'vixsrc'
]);

const empty = (): ProviderResult => ({
    sources: [],
    subtitles: [],
    diagnostics: []
});

async function validateSource(source: Source): Promise<boolean> {
    try {
        const data = new URL(source.url).searchParams.get('data');
        if (!data) return false;
        const upstream = ProxyService.decodeProxyData(data);
        const response = await fetch(upstream.url, {
            headers: upstream.headers ?? {},
            signal: AbortSignal.timeout(3_000)
        });
        await response.body?.cancel();
        return response.ok;
    } catch {
        return false;
    }
}

type Options = {
    timeoutMs?: number;
    validate?: (source: Source) => Promise<boolean>;
};

/** The framework invokes all registered providers concurrently with the same
 * media object. Share one request-local plan through provider facades so
 * registry metadata, framework caching, and original provider identities stay
 * intact. Do not modify the framework's private services or node_modules.
 */
export function configureProviderPriority(
    registry: ProviderRegistry,
    options: Options = {}
): void {
    const timeoutMs = options.timeoutMs ?? 15_000;
    const validate = options.validate ?? validateSource;
    const providers = registry.getProviders().map((provider) => ({
        provider,
        movie: provider.getMovieSources.bind(provider),
        tv: provider.getTVSources.bind(provider)
    }));
    const requests = new WeakMap<
        ProviderMediaObject,
        Promise<Map<string, ProviderResult>>
    >();

    async function run(
        entry: (typeof providers)[number],
        media: ProviderMediaObject,
        checkSources: boolean
    ): Promise<ProviderResult> {
        const provider = entry.provider;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const result = await Promise.race([
                Promise.resolve().then(() =>
                    media.type === 'movie'
                        ? entry.movie(media)
                        : entry.tv(media)
                ),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(
                        () => reject(new Error('Provider lookup timed out.')),
                        timeoutMs
                    );
                })
            ]);
            // Match the framework's reachability check before deciding to skip
            // fallbacks. A broken primary URL must not prevent fallback lookup.
            if (checkSources) {
                const checked = await Promise.all(
                    result.sources.map(async (source) => {
                        try {
                            return (await validate(source)) ? source : null;
                        } catch {
                            return null;
                        }
                    })
                );
                return {
                    ...result,
                    sources: checked.filter(
                        (source): source is Source => source !== null
                    )
                };
            }
            return result;
        } catch (error) {
            return {
                ...empty(),
                diagnostics: [
                    {
                        code: 'PROVIDER_ERROR',
                        field: '',
                        severity: 'warning',
                        message: `${provider.name}: ${error instanceof Error && error.message === 'Provider lookup timed out.' ? error.message : 'Provider lookup failed.'}`
                    }
                ]
            };
        } finally {
            clearTimeout(timer);
        }
    }

    async function resolve(
        media: ProviderMediaObject
    ): Promise<Map<string, ProviderResult>> {
        const supported = providers.filter(
            ({ provider }) =>
                provider.enabled &&
                provider.capabilities.supportedContentTypes.includes(
                    media.type === 'movie' ? 'movies' : 'tv'
                )
        );
        const primary = supported.filter(({ provider }) =>
            PRIMARY_PROVIDER_IDS.has(provider.id)
        );
        const fallback = supported.filter(
            ({ provider }) => !PRIMARY_PROVIDER_IDS.has(provider.id)
        );
        const results = new Map<string, ProviderResult>();
        console.log(
            `[ProviderPriority] Primary stage: ${primary.length} provider(s); ${fallback.length} fallback(s) waiting`
        );
        await Promise.all(
            primary.map(async (entry) => {
                results.set(
                    entry.provider.id,
                    await run(entry, media, fallback.length > 0)
                );
            })
        );
        if ([...results.values()].some((result) => result.sources.length > 0)) {
            console.log(
                '[ProviderPriority] Primary sources found; skipping fallback providers'
            );
        } else if (fallback.length) {
            console.log(
                `[ProviderPriority] No primary sources; starting ${fallback.length} fallback provider(s)`
            );
            await Promise.all(
                fallback.map(async (entry) => {
                    results.set(
                        entry.provider.id,
                        await run(entry, media, false)
                    );
                })
            );
        }
        return results;
    }

    function resultFor(
        provider: BaseProvider,
        media: ProviderMediaObject
    ): Promise<ProviderResult> {
        let result = requests.get(media);
        if (!result) {
            result = resolve(media);
            requests.set(media, result);
        }
        return result.then((results) => results.get(provider.id) ?? empty());
    }

    for (const { provider } of providers) {
        // Leave the real instance untouched: future providers may implement
        // getTVSources by calling this.getMovieSources internally.
        const facade = new Proxy(provider, {
            get(target, property) {
                if (
                    property === 'getMovieSources' ||
                    property === 'getTVSources'
                ) {
                    return (media: ProviderMediaObject) =>
                        resultFor(provider, media);
                }
                const value = Reflect.get(target, property, target);
                return typeof value === 'function' ? value.bind(target) : value;
            }
        });
        registry.unregister(provider.id);
        registry.register(facade);
    }
}
