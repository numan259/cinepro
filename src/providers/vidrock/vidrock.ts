import { providerFetch } from '../../providerFetch.js';
import { languageMetadata } from '../../languages.js';
import { BaseProvider } from '@omss/framework';
import type {
    ProviderCapabilities,
    ProviderMediaObject,
    ProviderResult,
    Source,
    Subtitle
} from '@omss/framework';
import { decodeStreamUrl } from './decrypt.js';
import { VidrockStreams, VidrockCDN } from './vidrock.types.js';

const PROXY_PREFIX = 'https://proxy.vidrock.store/';

export class VidRockProvider extends BaseProvider {
    readonly id = 'vidrock';
    readonly name = 'VidRock';
    readonly enabled = true;
    readonly BASE_URL = 'https://vidrock.net/';
    readonly SUB_BASE_URL = 'https://sub.vdrk.site';
    readonly HEADERS = {
        'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150 Safari/537.36',
        Accept: 'application/json, text/javascript, */*; q=0.01',
        'Accept-Language': 'en-US,en;q=0.9',
        Referer: this.BASE_URL,
        Origin: this.BASE_URL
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
        try {
            const pageUrl = await this.buildUrl(media);
            const data = await this.fetchPage(pageUrl);

            if (!data) {
                return this.emptyResult('Failed to fetch page');
            }

            const resp = data as VidrockStreams;
            const sources: Source[] = [];

            for (const entry of Object.values(resp)) {
                if (typeof entry?.url !== 'string') continue;
                let stream: typeof entry;
                try {
                    stream = { ...entry, url: decodeStreamUrl(entry.url) };
                } catch {
                    continue;
                }
                if (!stream.url) continue;

                let finalUrl: string;

                if (stream.url.includes('hls2.vdrk.site')) {
                    const secondData = (await this.fetchPage(stream.url)) as
                        | VidrockCDN[]
                        | null;
                    if (!secondData) continue;

                    secondData.forEach((obj) => {
                        if (obj.url.startsWith(PROXY_PREFIX)) {
                            const encodedPath = obj.url.slice(
                                PROXY_PREFIX.length
                            );
                            finalUrl = decodeURIComponent(
                                encodedPath.replace(/^\//, '')
                            );
                        } else {
                            finalUrl = obj.url;
                        }

                        sources.push({
                            url: this.createProxyUrl(finalUrl, {
                                ...this.HEADERS,
                                Referer: 'https://lok-lok.cc/',
                                Origin: 'https://lok-lok.cc/'
                            }),
                            type: obj.url.includes('.mp4') ? 'mp4' : 'hls',
                            quality: obj.resolution + 'p',
                            ...languageMetadata({
                                audio: stream.language ? [stream.language] : [],
                                labels: stream.language ? [stream.language] : []
                            }),
                            audioTracks: [
                                {
                                    language:
                                        stream.language === 'English'
                                            ? 'eng'
                                            : 'unknown',
                                    label: stream.language ?? 'Unknown'
                                }
                            ],
                            provider: { id: this.id, name: this.name }
                        });
                    });

                    continue;
                } else {
                    finalUrl = this.createProxyUrl(
                        stream.url,
                        stream.url.includes('67streams')
                            ? {
                                  referrer: this.BASE_URL,
                                  origin: this.BASE_URL.replace('net/', 'net')
                              }
                            : { ...this.HEADERS, Referer: this.BASE_URL }
                    );
                }

                sources.push({
                    url: finalUrl,
                    quality: 'Auto',
                    type: stream.type === 'mp4' ? 'mp4' : 'hls',
                    ...languageMetadata({
                        audio: stream.language ? [stream.language] : [],
                        labels: stream.language ? [stream.language] : []
                    }),
                    audioTracks: [
                        {
                            language:
                                stream.language === 'English'
                                    ? 'eng'
                                    : 'unknown',
                            label: stream.language ?? 'Unknown'
                        }
                    ],
                    provider: { id: this.id, name: this.name }
                });
            }

            const subtitles = await this.fetchSubtitles(media);

            return {
                sources,
                subtitles,
                diagnostics: []
            };
        } catch (error) {
            return this.emptyResult(
                error instanceof Error
                    ? error.message
                    : 'Unknown provider error'
            );
        }
    }

    private async fetchSubtitles(
        media: ProviderMediaObject
    ): Promise<Subtitle[]> {
        try {
            let subUrl: string;
            if (media.type === 'tv') {
                subUrl = `${this.SUB_BASE_URL}/v2/tv/${media.tmdbId}/${media.s}/${media.e}`;
            } else {
                subUrl = `${this.SUB_BASE_URL}/v2/movie/${media.tmdbId}`;
            }

            const response = await providerFetch(subUrl, {
                headers: {
                    ...this.HEADERS,
                    Referer: this.BASE_URL
                }
            });

            if (response.status !== 200) {
                return [];
            }

            const subsData = (await response.json()) as Array<{
                label: string;
                file: string;
            }>;

            return subsData.map((sub) => ({
                url: this.createProxyUrl(sub.file, {
                    ...this.HEADERS,
                    Referer: subUrl
                }),
                format: 'vtt',
                label: sub.label
            }));
        } catch {
            return [];
        }
    }

    private async buildUrl(media: ProviderMediaObject): Promise<string> {
        const path =
            media.type === 'tv'
                ? `tv/${media.tmdbId}/${media.s}/${media.e}`
                : `movie/${media.tmdbId}`;
        return `${this.BASE_URL}api/${path}`;
    }

    private async fetchPage(url: string): Promise<any | null> {
        try {
            const response = await providerFetch(url, {
                headers: { ...this.HEADERS, Referer: this.BASE_URL },
                referrer: this.BASE_URL
            });

            if (response.status !== 200) return null;

            const contentType = response.headers.get('content-type') ?? '';

            if (contentType.includes('application/json')) {
                return await response.json();
            }

            return await response.text();
        } catch {
            return null;
        }
    }

    private emptyResult(message: string): ProviderResult {
        return {
            sources: [],
            subtitles: [],
            diagnostics: [
                {
                    code: 'PROVIDER_ERROR',
                    message: `${this.name}: ${message}`,
                    field: '',
                    severity: 'error'
                }
            ]
        };
    }

    async healthCheck(): Promise<boolean> {
        try {
            const response = await providerFetch(this.BASE_URL, {
                method: 'HEAD',
                headers: this.HEADERS
            });
            return response.status === 200;
        } catch {
            return false;
        }
    }
}
