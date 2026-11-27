import { providerFetch } from '../../providerFetch.js';
import { languageMetadata } from '../../languages.js';
import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult,
    Source,
    Subtitle,
    SubtitleFormat
} from '@omss/framework';

type RecordValue = Record<string, unknown>;
const record = (value: unknown): value is RecordValue =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

function httpUrl(value: unknown): string | undefined {
    if (typeof value !== 'string') return;
    try {
        const url = new URL(value);
        if (url.protocol === 'https:' && !url.username && !url.password) {
            return url.href;
        }
    } catch {
        /* Ignore malformed upstream entries. */
    }
}

/** Unitcod is a source resolver used by HuraWatch's Server 2 player.
 * Keep its signed proxy URLs intact; they are not embed-page URLs.
 */
export class HuraWatchServer2 extends BaseProvider {
    readonly id = 'hurawatch-server2';
    readonly name = 'HuraWatch Server 2 (Unitcod)';
    readonly enabled = true;
    readonly BASE_URL = 'https://unitcod.forilas852.workers.dev';
    readonly HEADERS = { Accept: 'application/json' };
    readonly capabilities: ProviderCapabilities = {
        supportedContentTypes: ['movies', 'tv']
    };

    async getMovieSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return this.getSources(media);
    }

    async getTVSources(media: ProviderMediaObject): Promise<ProviderResult> {
        return this.getSources(media);
    }

    private async getSources(
        media: ProviderMediaObject
    ): Promise<ProviderResult> {
        if (!/^\d+$/.test(media.tmdbId) || Number(media.tmdbId) <= 0) {
            return this.empty('Invalid TMDB ID.');
        }
        if (
            media.type === 'tv' &&
            (!Number.isInteger(media.s) ||
                media.s! < 0 ||
                !Number.isInteger(media.e) ||
                media.e! < 1)
        ) {
            return this.empty('A valid season and episode are required.');
        }
        const path =
            media.type === 'tv'
                ? `/tv/${media.tmdbId}/${media.s}/${media.e}`
                : `/movie/${media.tmdbId}`;
        try {
            const response = await providerFetch(this.BASE_URL + path, {
                headers: this.HEADERS,
                signal: AbortSignal.timeout(12_000)
            });
            if (!response.ok)
                return this.empty(`Resolver returned HTTP ${response.status}.`);
            const data: unknown = await response.json();
            if (
                !record(data) ||
                data.success !== true ||
                !Array.isArray(data.sources)
            ) {
                return this.empty('No sources returned for this title.');
            }
            // Never silently return another title/episode if an upstream cache is wrong.
            if (
                String(data.tmdb_id) !== media.tmdbId ||
                data.type !== media.type ||
                (media.type === 'tv' &&
                    (Number(data.season) !== media.s ||
                        Number(data.episode) !== media.e))
            ) {
                return this.empty(
                    'Resolver returned a different title or episode.'
                );
            }
            const sources: Source[] = [];
            const seen = new Set<string>();
            for (const entry of data.sources) {
                if (!record(entry)) continue;
                const url = httpUrl(entry.url);
                const format =
                    typeof entry.format === 'string'
                        ? entry.format.toLowerCase()
                        : '';
                const type =
                    format === 'hls' || /\.m3u8(?:\?|$)/i.test(url ?? '')
                        ? 'hls'
                        : format === 'mp4' || /\.mp4(?:\?|$)/i.test(url ?? '')
                          ? 'mp4'
                          : undefined;
                if (!url || !type || seen.has(url)) continue;
                seen.add(url);
                const language =
                    typeof entry.language === 'string'
                        ? entry.language
                        : 'Unknown';
                sources.push({
                    url: this.createProxyUrl(url),
                    type,
                    quality:
                        typeof entry.quality === 'string'
                            ? entry.quality.replace(/p$/i, '')
                            : 'Auto',
                    ...languageMetadata({
                        audio: language === 'Unknown' ? [] : [language],
                        labels: [language]
                    }),
                    audioTracks: [
                        {
                            label: language,
                            language:
                                language.toLowerCase() === 'english'
                                    ? 'eng'
                                    : language
                        }
                    ],
                    provider: { id: this.id, name: this.name }
                });
            }
            const subtitles: Subtitle[] = [];
            for (const entry of Array.isArray(data.subtitles)
                ? data.subtitles
                : []) {
                if (!record(entry)) continue;
                const url = httpUrl(entry.url ?? entry.file);
                if (!url) continue;
                const format = String(
                    entry.format ?? new URL(url).pathname.split('.').pop()
                ).toLowerCase();
                if (!['vtt', 'srt', 'ass', 'ssa', 'ttml'].includes(format))
                    continue;
                subtitles.push({
                    url: this.createProxyUrl(url),
                    label: String(entry.label ?? entry.language ?? 'Unknown'),
                    format: format as SubtitleFormat
                });
            }
            return sources.length
                ? {
                      sources: sources.map((source) => ({
                          ...source,
                          ...languageMetadata({
                              audio: source.audioTracks
                                  ?.map((track) => track.language)
                                  .filter((value) => value !== 'Unknown'),
                              labels: source.audioTracks?.map(
                                  (track) => track.label
                              ),
                              subtitles: subtitles.map(
                                  (subtitle) => subtitle.label
                              )
                          })
                      })),
                      subtitles,
                      diagnostics: []
                  }
                : this.empty('No compatible HLS or MP4 streams returned.');
        } catch (error) {
            return this.empty(
                error instanceof Error &&
                    ['TimeoutError', 'AbortError'].includes(error.name)
                    ? 'Resolver timed out.'
                    : 'Could not load the resolver response.'
            );
        }
    }

    private empty(message: string): ProviderResult {
        return {
            sources: [],
            subtitles: [],
            diagnostics: [
                {
                    code: 'PROVIDER_ERROR',
                    message: `${this.name}: ${message}`,
                    field: '',
                    severity: 'warning'
                }
            ]
        };
    }

    async healthCheck(): Promise<boolean> {
        try {
            return (
                await providerFetch(this.BASE_URL, {
                    method: 'HEAD',
                    signal: AbortSignal.timeout(5_000)
                })
            ).ok;
        } catch {
            return false;
        }
    }
}
