import {
    BaseProvider,
    type ProviderCapabilities,
    type ProviderMediaObject,
    type ProviderResult
} from '@omss/framework';
import { providerFetch } from '../../providerFetch.js';
import { httpUrl } from '../../sourcePlayback.js';
import { decodeStreams } from './decrypt.js';

export function playerConfig(
    html: string,
    name: 'CFG' | 'CONFIG'
): Record<string, any> {
    const value = html.match(
        new RegExp('window\\.' + name + '\\s*=\\s*(\\{[^\\n]+\\});')
    )?.[1];
    if (!value) throw new Error('Player configuration unavailable');
    return JSON.parse(value);
}
export function streamToken(text: string): string {
    let value: unknown = text.trim();
    try {
        const parsed = JSON.parse(String(value));
        value =
            typeof parsed === 'string'
                ? parsed
                : (parsed.token ??
                  parsed.data ??
                  parsed.string ??
                  parsed.result);
    } catch {
        /* Plain-text token. */
    }
    if (
        typeof value !== 'string' ||
        !value ||
        value.length > 2048 ||
        /[\s<>]/.test(value)
    )
        throw new Error('Invalid stream token');
    return value;
}

export class VidSrcProvider extends BaseProvider {
    readonly id: string = 'vidsrc';
    readonly name: string = 'VidSrc';
    readonly enabled = true;
    readonly BASE_URL: string = 'https://vsembed.ru/';
    get HEADERS() {
        return {
            Referer: this.BASE_URL,
            Origin: new URL(this.BASE_URL).origin
        };
    }
    readonly capabilities: ProviderCapabilities = {
        supportedContentTypes: ['movies', 'tv']
    };
    async getMovieSources(media: ProviderMediaObject) {
        return this.getSources(media);
    }
    async getTVSources(media: ProviderMediaObject) {
        return this.getSources(media);
    }

    protected async playerSession(
        media: ProviderMediaObject,
        request: (
            url: string,
            headers?: { Origin: string; Referer: string }
        ) => Promise<Response>
    ) {
        const entry = new URL('vs_src.php', this.BASE_URL);
        entry.searchParams.set('type', media.type);
        entry.searchParams.set('id', String(media.tmdbId));
        if (media.type === 'tv') {
            entry.searchParams.set('season', String(media.s));
            entry.searchParams.set('episode', String(media.e));
        }
        const landing = httpUrl(
            ((await (await request(entry.href)).json()) as { src: string }).src
        ).href;
        const cfg = playerConfig(await (await request(landing)).text(), 'CFG');
        const player = new URL(cfg.playerUrl, landing);
        const config = playerConfig(
            await (
                await request(player.href, {
                    ...this.HEADERS,
                    Referer: landing
                })
            ).text(),
            'CONFIG'
        );
        return { player, config };
    }

    private async getSources(
        media: ProviderMediaObject
    ): Promise<ProviderResult> {
        const signal = AbortSignal.timeout(7000);
        const request = async (url: string, headers = this.HEADERS) => {
            const response = await providerFetch(httpUrl(url), {
                headers,
                signal
            });
            if (!response.ok)
                throw new Error(
                    `Player request returned HTTP ${response.status}`
                );
            return response;
        };
        try {
            const { player, config } = await this.playerSession(media, request);
            if (!config.apiToken || config.gate || config.rateLimited)
                throw new Error('Player did not grant a stream session');
            const headers = {
                Origin: player.origin,
                Referer: player.origin + '/'
            };
            const meta = (await (
                await request(new URL(config.metaApi, player).href, headers)
            ).json()) as any;
            const streamApi =
                media.type === 'tv' && config.streamBase
                    ? `${config.streamBase}&season=${media.s}&episode=${media.e}&stream_urls`
                    : config.api;
            if (typeof streamApi !== 'string')
                throw new Error('Stream API unavailable');
            const api = new URL(streamApi, player);
            if (typeof meta.data?.stream_urls_api_host === 'string')
                api.host = meta.data.stream_urls_api_host;
            api.searchParams.set('api_token', config.apiToken);
            const result = (await (
                await request(api.href, headers)
            ).json()) as any;
            const envelope = result.vs ?? result.vp ?? result.va;
            if (
                typeof result.data?.stream_urls !== 'string' ||
                !envelope?.wasm_url
            )
                throw new Error('No stream data returned');
            const wasmResponse = await request(
                new URL(envelope.wasm_url, api).href,
                headers
            );
            const chunks: Uint8Array[] = [];
            let length = 0;
            for await (const chunk of wasmResponse.body!) {
                length += chunk.length;
                if (length > 128_000) throw new Error('Oversized decoder');
                chunks.push(chunk);
            }
            const urls = await decodeStreams(
                Buffer.concat(chunks),
                result.data.stream_urls
            );
            const tokens = new Map<string, Promise<string>>();
            const sources = (
                await Promise.allSettled(
                    urls.map(async (raw) => {
                        const url = httpUrl(raw);
                        if (!tokens.has(url.origin)) {
                            const endpoint = new URL('/generate.php', url);
                            endpoint.searchParams.set(
                                'api_token',
                                config.apiToken
                            );
                            tokens.set(
                                url.origin,
                                request(endpoint.href, headers)
                                    .then((r) => r.text())
                                    .then(streamToken)
                            );
                        }
                        url.searchParams.set(
                            'token',
                            await tokens.get(url.origin)!
                        );
                        return {
                            url: this.createProxyUrl(url.href, headers),
                            type: 'hls' as const,
                            inheritToken: true,
                            quality: 'Auto',
                            audioTracks: [],
                            provider: { id: this.id, name: this.name }
                        };
                    })
                )
            ).flatMap((value) =>
                value.status === 'fulfilled' ? [value.value] : []
            );
            if (!sources.length) throw new Error('No playable stream returned');
            return { sources, subtitles: [], diagnostics: [] };
        } catch (error) {
            return {
                sources: [],
                subtitles: [],
                diagnostics: [
                    {
                        code: 'PROVIDER_ERROR',
                        message: `${this.name}: ${error instanceof Error ? error.message : 'Stream resolution failed'}`,
                        field: '',
                        severity: 'warning'
                    }
                ]
            };
        }
    }
    async healthCheck() {
        try {
            return (
                await providerFetch(this.BASE_URL, {
                    method: 'HEAD',
                    signal: AbortSignal.timeout(5000)
                })
            ).ok;
        } catch {
            return false;
        }
    }
}
