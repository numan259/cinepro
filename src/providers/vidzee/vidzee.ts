import { providerFetch } from '../../providerFetch.js';
import { languageMetadata } from '../../languages.js';
import {
    BaseProvider,
    type ProviderMediaObject,
    type ProviderResult,
    type ProviderCapabilities,
    type Subtitle
} from '@omss/framework';
import { decodeStreamResponse } from './decrypt.js';

function httpUrl(value: unknown): string | undefined {
    if (typeof value !== 'string') return;
    try {
        const url = new URL(value);
        if (
            ['http:', 'https:'].includes(url.protocol) &&
            !url.username &&
            !url.password
        )
            return url.href;
    } catch {
        /* Invalid upstream entry. */
    }
}

export class VidZeeProvider extends BaseProvider {
    readonly id = 'vidzee';
    readonly name = 'VidZee';
    readonly enabled = true;
    readonly BASE_URL = 'https://core.vidzee.wtf';
    readonly PLAYER_URL = 'https://player.vidzee.wtf';
    readonly HEADERS = {
        Accept: 'application/json',
        Referer: this.PLAYER_URL + '/',
        Origin: this.PLAYER_URL
    };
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
        const path =
            media.type === 'tv'
                ? `tv/${media.tmdbId}/${media.s}/${media.e}`
                : `movie/${media.tmdbId}`;
        const signal = AbortSignal.timeout(6500);
        try {
            const [response, subtitleData] = await Promise.all([
                providerFetch(`${this.BASE_URL}/streams/${path}?s=peak&e=1`, {
                    headers: this.HEADERS,
                    signal
                }),
                providerFetch(`${this.BASE_URL}/subs/${path}`, {
                    headers: this.HEADERS,
                    signal: AbortSignal.any([signal, AbortSignal.timeout(2500)])
                })
                    .then(async (r) => (r.ok ? await r.json() : []))
                    .catch(() => [])
            ]);
            if (!response.ok)
                return this.empty(
                    `Stream API returned HTTP ${response.status}`
                );
            const envelope = (await response.json()) as { c?: string };
            const decoded =
                typeof envelope.c === 'string'
                    ? decodeStreamResponse(envelope.c)
                    : envelope;
            if (!decoded || typeof decoded !== 'object')
                return this.empty('Invalid stream response');
            const stream = decoded as {
                url?: unknown;
                language?: unknown;
                headers?: Record<string, string>;
            };
            const url = httpUrl(stream.url);
            if (!url) return this.empty('No playable stream returned');
            const subtitles: Subtitle[] = Array.isArray(subtitleData)
                ? subtitleData.slice(0, 200).flatMap((entry) => {
                      const file = httpUrl(entry?.file ?? entry?.url);
                      if (!file || !/\.(vtt|srt)(?:\?|$)/i.test(file))
                          return [];
                      return [
                          {
                              url: this.createProxyUrl(file),
                              label:
                                  typeof entry.label === 'string'
                                      ? entry.label
                                      : 'Unknown',
                              format: new URL(file).pathname.endsWith('.srt')
                                  ? ('srt' as const)
                                  : ('vtt' as const)
                          }
                      ];
                  })
                : [];
            const language =
                typeof stream.language === 'string' &&
                !['Auto', 'Original'].includes(stream.language)
                    ? stream.language
                    : undefined;
            return {
                sources: [
                    {
                        url: this.createProxyUrl(url, {
                            ...this.HEADERS,
                            ...stream.headers
                        }),
                        type: /\.mp4(?:\?|$)/i.test(url) ? 'mp4' : 'hls',
                        quality: 'Auto',
                        ...languageMetadata({
                            audio: language ? [language] : []
                        }),
                        audioTracks: language
                            ? [{ language, label: language }]
                            : [],
                        provider: { id: this.id, name: this.name }
                    }
                ],
                subtitles,
                diagnostics: []
            };
        } catch {
            return this.empty('Could not resolve the stream');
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
                await providerFetch(this.PLAYER_URL, {
                    method: 'HEAD',
                    signal: AbortSignal.timeout(5000)
                })
            ).ok;
        } catch {
            return false;
        }
    }
}
