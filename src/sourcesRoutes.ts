import type { BaseProvider, ProviderMediaObject } from '@omss/framework';
import type { FastifyInstance } from 'fastify';
import {
    normalizeLanguage,
    parseLanguagePreferences,
    rankSources,
    type LanguageMetadata,
    type LanguagePreferences
} from './languages.js';
import { decodeProxyData } from './streamRoutes.js';
import {
    cleanUpstreamHeaders,
    httpUrl,
    PlaybackTokens,
    playbackExpiry,
    registerSourcePlayback,
    type PlaybackFetch,
    type PlaybackTarget
} from './sourcePlayback.js';
import { untilAborted, withProviderSignal } from './providerFetch.js';

export type SourceQuery = {
    mediaType: 'movie' | 'tv';
    tmdbId: string;
    season?: number;
    episode?: number;
    preferences: LanguagePreferences;
};
class DiscoveryError extends Error {
    constructor(
        readonly status: number,
        readonly code: string,
        message: string
    ) {
        super(message);
    }
}
function integer(value: unknown, name: string, minimum: number): number {
    if (
        typeof value !== 'string' ||
        !/^\d+$/.test(value) ||
        !Number.isSafeInteger(Number(value)) ||
        Number(value) < minimum
    ) {
        throw new DiscoveryError(
            400,
            'INVALID_SOURCE_QUERY',
            `${name} must be an integer >= ${minimum}`
        );
    }
    return Number(value);
}
export function parseSourceQuery(query: Record<string, unknown>): SourceQuery {
    if (query.mediaType !== 'movie' && query.mediaType !== 'tv')
        throw new DiscoveryError(
            400,
            'INVALID_SOURCE_QUERY',
            'mediaType must be movie or tv'
        );
    const tmdbId = String(integer(query.tmdbId, 'tmdbId', 1));
    const season =
        query.mediaType === 'tv'
            ? integer(query.season, 'season', 0)
            : undefined;
    const episode =
        query.mediaType === 'tv'
            ? integer(query.episode, 'episode', 1)
            : undefined;
    if (
        query.mediaType === 'movie' &&
        (query.season !== undefined || query.episode !== undefined)
    )
        throw new DiscoveryError(
            400,
            'INVALID_SOURCE_QUERY',
            'season and episode apply only to TV'
        );
    try {
        const preferences = parseLanguagePreferences({
            ...query,
            preferredAudioLanguage:
                query.preferredAudioLanguage === ''
                    ? undefined
                    : query.preferredAudioLanguage,
            preferredSubtitleLanguage:
                query.preferredSubtitleLanguage === 'off'
                    ? undefined
                    : query.preferredSubtitleLanguage
        });
        return {
            mediaType: query.mediaType,
            tmdbId,
            season,
            episode,
            preferences
        };
    } catch (error) {
        throw new DiscoveryError(
            400,
            'INVALID_LANGUAGE_PREFERENCE',
            (error as Error).message
        );
    }
}

export type MediaLoader = (
    query: SourceQuery,
    signal: AbortSignal
) => Promise<ProviderMediaObject | null>;

/** OMSS does not expose its TMDB service. Build its existing ProviderMediaObject
 * contract here without reaching into private framework state or triggering the
 * legacy source aggregation/cache. Check the exact episode before extraction. */
export function createMediaLoader(apiKey: string): MediaLoader {
    const cache = new Map<
        string,
        { media: ProviderMediaObject; expires: number }
    >();
    return async (query, signal) => {
        signal.throwIfAborted();
        const cacheKey = `${query.mediaType}/${query.tmdbId}/${query.season ?? ''}/${query.episode ?? ''}`;
        const cached = cache.get(cacheKey);
        if (cached && cached.expires > Date.now()) return { ...cached.media };
        const get = async (
            path: string
        ): Promise<Record<string, unknown> | null> => {
            let response: Response | undefined;
            for (let attempt = 0; attempt < 2; attempt++) {
                try {
                    response = await fetch(
                        `https://api.themoviedb.org/3/${path}?api_key=${encodeURIComponent(apiKey)}`,
                        { signal }
                    );
                    if (response.status < 500 || attempt === 1) break;
                    await response.body?.cancel();
                } catch (error) {
                    if (signal.aborted || attempt === 1) throw error;
                }
            }
            if (!response) throw new Error('Metadata request failed');
            if (response.status === 404) return null;
            if (!response.ok)
                throw new DiscoveryError(
                    502,
                    'METADATA_UNAVAILABLE',
                    `TMDB metadata returned HTTP ${response.status}`
                );
            const data: unknown = await response.json();
            if (!data || typeof data !== 'object' || Array.isArray(data))
                throw new Error('Invalid metadata');
            return data as Record<string, unknown>;
        };
        const path = `${query.mediaType}/${query.tmdbId}`;
        const [title, external, episode] = await Promise.all([
            get(path),
            get(`${path}/external_ids`).catch(() => null),
            query.mediaType === 'tv'
                ? get(`${path}/season/${query.season}/episode/${query.episode}`)
                : Promise.resolve(undefined)
        ]);
        if (!title || episode === null) return null;
        if (
            String(title.id) !== query.tmdbId ||
            (episode &&
                (episode.season_number !== query.season ||
                    episode.episode_number !== query.episode))
        )
            throw new Error('Mismatched metadata');
        const name = query.mediaType === 'movie' ? title.title : title.name;
        if (typeof name !== 'string' || !name) throw new Error('Missing title');
        const date =
            query.mediaType === 'movie'
                ? title.release_date
                : title.first_air_date;
        const media: ProviderMediaObject = {
            type: query.mediaType,
            tmdbId: query.tmdbId,
            title: name,
            imdbId:
                typeof external?.imdb_id === 'string' ? external.imdb_id : '',
            releaseYear: typeof date === 'string' ? date.slice(0, 4) : '',
            ...(query.mediaType === 'tv'
                ? { s: query.season, e: query.episode }
                : {})
        };
        if (cache.size >= 256) cache.delete(cache.keys().next().value!);
        cache.set(cacheKey, { media, expires: Date.now() + 10 * 60_000 });
        return { ...media };
    };
}

type Candidate = LanguageMetadata & {
    subtitles?: { target: PlaybackTarget; label: string; language?: string }[];
    target: PlaybackTarget;
    provider: string;
    quality?: string;
    type: 'hls' | 'mp4';
};
function externalSubtitles(
    value: unknown
): NonNullable<Candidate['subtitles']> {
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    return value.slice(0, 100).flatMap((entry) => {
        try {
            if (
                !entry ||
                typeof entry !== 'object' ||
                !['vtt', 'srt'].includes(entry.format)
            )
                return [];
            const wrapper = httpUrl(entry.url);
            const encoded = /\/(?:v1|streams)\/proxy$/.test(wrapper.pathname)
                ? wrapper.searchParams.get('data')
                : null;
            const decoded = encoded
                ? decodeProxyData(encoded)
                : { url: wrapper.href, headers: entry.headers };
            const url = httpUrl(decoded.url).href;
            if (seen.has(url)) return [];
            seen.add(url);
            const expires = playbackExpiry(url);
            if (expires <= Date.now() + 10_000) return [];
            const label =
                typeof entry.label === 'string'
                    ? entry.label.slice(0, 200)
                    : 'Subtitles';
            const language = explicitLanguages([entry.language ?? label])?.[0];
            const target: PlaybackTarget = {
                url,
                headers: cleanUpstreamHeaders(decoded.headers),
                expires,
                subtitleFormat: entry.format
            };
            if (Buffer.byteLength(JSON.stringify(target)) > 4096) return [];
            return [{ target, label, ...(language ? { language } : {}) }];
        } catch {
            return [];
        }
    });
}
function explicitLanguages(value: unknown): string[] | undefined {
    if (
        !Array.isArray(value) ||
        !value.length ||
        value.some((v) => typeof v !== 'string')
    )
        return;
    const languages: string[] = [];
    for (const item of value) {
        try {
            const normalized = parseLanguagePreferences({
                preferredAudioLanguage: item
            }).preferredAudioLanguage!;
            languages.push(normalized);
        } catch {
            /* Omit unrecognized labels rather than advertise nonexistent tracks. */
        }
    }
    return languages.length ? [...new Set(languages)] : undefined;
}
function candidate(
    value: unknown,
    provider: BaseProvider
): Candidate | undefined {
    if (!value || typeof value !== 'object') return;
    const source = value as Record<string, unknown>;
    if (source.type !== 'hls' && source.type !== 'mp4') return;
    try {
        const sourceUrl = httpUrl(source.url);
        const encoded = /\/(?:v1|streams)\/proxy$/.test(sourceUrl.pathname)
            ? sourceUrl.searchParams.get('data')
            : null;
        const decoded = encoded
            ? decodeProxyData(encoded)
            : { url: sourceUrl.href, headers: source.headers };
        const url = httpUrl(decoded.url);
        if (
            /\.(?:html?|mpd|mkv|webm|avi)$/i.test(url.pathname) ||
            /\/(?:embed|iframe)(?:\/|$)/i.test(url.pathname)
        )
            return;
        const expires = playbackExpiry(url.href);
        if (expires <= Date.now() + 10_000) return;
        const target: PlaybackTarget = {
            url: url.href,
            headers: cleanUpstreamHeaders(decoded.headers),
            expires,
            type: source.type
        };
        if (
            ['vidsrc', 'vidapi'].includes(provider.id) &&
            source.inheritToken === true
        )
            target.inheritToken = true;
        if (Buffer.byteLength(JSON.stringify(target)) > 4096) return;
        // Existing [] means unknown. Never convert it into discovery's "no tracks".
        const verified = source.languageMetadataSource === 'verified';
        return {
            target,
            type: source.type,
            provider: provider.name || provider.id,
            ...(typeof source.quality === 'string'
                ? { quality: source.quality }
                : {}),
            audioLanguages: verified
                ? explicitLanguages(source.audioLanguages)
                : undefined,
            subtitleLanguages:
                verified && source.subtitleTracksEmbedded === true
                    ? explicitLanguages(source.subtitleLanguages)
                    : undefined,
            languageMetadataSource: verified ? 'verified' : 'unknown'
        };
    } catch {
        return;
    }
}

export type DiscoveryOptions = {
    providers: BaseProvider[];
    loadMedia: MediaLoader;
    publicUrl: string;
    budgetMs?: number;
    providerTimeoutMs?: number;
    metadataTimeoutMs?: number;
    concurrency?: number;
    maxRequests?: number;
    tokens?: PlaybackTokens;
    playbackFetch?: PlaybackFetch;
    loadSubtitles?: (
        media: ProviderMediaObject,
        signal: AbortSignal
    ) => Promise<unknown>;
};

export function registerSourcesRoutes(
    app: FastifyInstance,
    options: DiscoveryOptions
): void {
    const base = httpUrl(options.publicUrl);
    if (base.search || base.hash || base.pathname !== '/')
        throw new Error('PUBLIC_URL must be an HTTP(S) origin without a path');
    const tokens = options.tokens ?? new PlaybackTokens();
    registerSourcePlayback(app, tokens, options.playbackFetch);
    // Capture real provider methods before the legacy primary/fallback facades.
    const providers = options.providers.map((provider) => ({
        provider,
        movie: provider.getMovieSources.bind(provider),
        tv: provider.getTVSources.bind(provider)
    }));
    const active = new Set<Promise<unknown>>();
    let requests = 0;
    const concurrency = options.concurrency ?? 16;
    const maxRequests = options.maxRequests ?? 2;
    app.get('/sources', async (request, reply) => {
        reply.header('Cache-Control', 'no-store');
        let query: SourceQuery;
        try {
            query = parseSourceQuery(request.query as Record<string, unknown>);
        } catch (error) {
            const e = error as DiscoveryError;
            return reply
                .code(e.status)
                .send({ error: { code: e.code, message: e.message } });
        }
        if (requests >= maxRequests || active.size >= concurrency * maxRequests)
            return reply.code(503).send({
                error: {
                    code: 'DISCOVERY_BUSY',
                    message: 'Discovery is busy; retry shortly'
                }
            });
        requests++;
        const controller = new AbortController();
        const timer = setTimeout(
            () => controller.abort(new Error('Discovery deadline')),
            options.budgetMs ?? 8_000
        );
        const cancel = () => controller.abort(new Error('Client disconnected'));
        request.raw.once('aborted', cancel);
        reply.raw.once('close', cancel);
        try {
            const metadataSignal = AbortSignal.any([
                controller.signal,
                AbortSignal.timeout(options.metadataTimeoutMs ?? 2_500)
            ]);
            let media: ProviderMediaObject | null;
            try {
                media = await untilAborted(
                    options.loadMedia(query, metadataSignal),
                    metadataSignal
                );
            } catch {
                throw new DiscoveryError(
                    502,
                    'METADATA_UNAVAILABLE',
                    'Movie or episode metadata could not be loaded within the discovery budget'
                );
            }
            if (!media) return { sources: [] };
            const subtitleSignal = AbortSignal.any([
                controller.signal,
                AbortSignal.timeout(2500)
            ]);
            const fallbackSubtitles = options.loadSubtitles
                ? untilAborted(
                      options.loadSubtitles(media, subtitleSignal),
                      subtitleSignal
                  )
                      .then(externalSubtitles)
                      .catch(() => [])
                : Promise.resolve([]);
            const applicable = providers.filter(
                ({ provider }) =>
                    provider.enabled &&
                    provider.capabilities.supportedContentTypes.includes(
                        query.mediaType === 'movie' ? 'movies' : 'tv'
                    )
            );
            const results: Candidate[][] = applicable.map(() => []);
            let cursor = 0;
            const worker = async () => {
                while (
                    !controller.signal.aborted &&
                    cursor < applicable.length
                ) {
                    if (active.size >= concurrency * maxRequests) return;
                    const index = cursor++;
                    const entry = applicable[index];
                    const providerController = new AbortController();
                    const signal = AbortSignal.any([
                        controller.signal,
                        providerController.signal
                    ]);
                    const timeout = setTimeout(
                        () => providerController.abort(),
                        options.providerTimeoutMs ?? 8_000
                    );
                    const work = Promise.resolve().then(() =>
                        withProviderSignal(signal, () =>
                            query.mediaType === 'movie'
                                ? entry.movie({ ...media })
                                : entry.tv({ ...media })
                        )
                    );
                    active.add(work);
                    void work.then(
                        () => active.delete(work),
                        () => active.delete(work)
                    );
                    try {
                        const result = await untilAborted(work, signal);
                        if (!signal.aborted && Array.isArray(result?.sources)) {
                            const subtitles = externalSubtitles(
                                result.subtitles
                            );
                            results[index] = result.sources
                                .slice(0, 100)
                                .map((source) =>
                                    candidate(source, entry.provider)
                                )
                                .filter(
                                    (source): source is Candidate => !!source
                                )
                                .map((source) => ({ ...source, subtitles }));
                        }
                    } catch {
                        /* Provider failures/timeouts retain all other successes. */
                    } finally {
                        clearTimeout(timeout);
                        providerController.abort();
                    }
                }
            };
            await Promise.all(
                Array.from(
                    { length: Math.min(concurrency, applicable.length) },
                    worker
                )
            );
            const seen = new Set<string>();
            const fallback = await fallbackSubtitles;
            const sources = results.flat().filter((source) => {
                // Different providers may share a CDN URL but require different
                // headers and offer different subtitles. Keep those choices.
                const identity = JSON.stringify([
                    source.provider,
                    source.type,
                    source.target.url,
                    Object.entries(source.target.headers ?? {}).sort(
                        ([a], [b]) => a.localeCompare(b)
                    )
                ]);
                if (seen.has(identity)) return false;
                seen.add(identity);
                return true;
            });
            for (const source of sources) {
                if (!source.subtitles?.length) source.subtitles = fallback;
                const languages =
                    source.subtitles?.flatMap((track) =>
                        track.language ? [track.language] : []
                    ) ?? [];
                if (languages.length)
                    source.subtitleLanguages = [
                        ...new Set([
                            ...(source.subtitleLanguages ?? []),
                            ...languages
                        ])
                    ];
            }
            return {
                sources: rankSources(sources, query.preferences).map(
                    (source) => ({
                        url: new URL(tokens.path(source.target), base).href,
                        type: source.type,
                        provider: source.provider,
                        ...(source.subtitles?.length
                            ? {
                                  subtitles: source.subtitles.map(
                                      (subtitle) => ({
                                          url: new URL(
                                              tokens.path(subtitle.target),
                                              base
                                          ).href,
                                          format: 'vtt',
                                          label: subtitle.label,
                                          ...(subtitle.language
                                              ? { language: subtitle.language }
                                              : {})
                                      })
                                  )
                              }
                            : {}),
                        ...(source.quality ? { quality: source.quality } : {}),
                        ...(source.audioLanguages
                            ? {
                                  audioLanguages:
                                      source.audioLanguages.map(
                                          normalizeLanguage
                                      )
                              }
                            : {}),
                        ...(source.subtitleLanguages
                            ? {
                                  subtitleLanguages:
                                      source.subtitleLanguages.map(
                                          normalizeLanguage
                                      )
                              }
                            : {})
                    })
                )
            };
        } catch (error) {
            const e =
                error instanceof DiscoveryError
                    ? error
                    : new DiscoveryError(
                          500,
                          'DISCOVERY_FAILED',
                          'Source discovery failed'
                      );
            return reply
                .code(e.status)
                .send({ error: { code: e.code, message: e.message } });
        } finally {
            clearTimeout(timer);
            controller.abort();
            requests--;
            request.raw.removeListener('aborted', cancel);
            reply.raw.removeListener('close', cancel);
        }
    });
}
