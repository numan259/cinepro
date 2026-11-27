import type { ProviderMediaObject } from '@omss/framework';
import { VidSrcProvider } from '../vidsrc/vidsrc.js';
import { httpUrl } from '../../sourcePlayback.js';

// Both public players use the same rotating stream envelope and CDN tokens.
// VidApi has its own entry page and API; never relabel another provider's URLs.
export class VidApiProvider extends VidSrcProvider {
    readonly id = 'vidapi';
    readonly name = 'VidApi';
    readonly BASE_URL = 'https://vaplayer.ru/';

    protected async playerSession(
        media: ProviderMediaObject,
        request: (
            url: string,
            headers?: { Origin: string; Referer: string }
        ) => Promise<Response>
    ) {
        const entry = new URL('embed/va_src.php', this.BASE_URL);
        entry.searchParams.set(
            'path',
            media.type === 'tv'
                ? `/embed/tv/${media.tmdbId}/${media.s}/${media.e}`
                : `/embed/movie/${media.tmdbId}`
        );
        const data = (await (await request(entry.href)).json()) as {
            src: string;
        };
        const player = httpUrl(data.src);
        const html = await (await request(player.href)).text();
        const raw = html.match(
            /(?:const|var|let) CONFIG\s*=\s*({[^\n]+});/
        )?.[1];
        if (!raw) throw new Error('Player configuration unavailable');
        const config = JSON.parse(raw);
        if (typeof config.streamDataApiUrl !== 'string')
            throw new Error('Stream API unavailable');
        const api = httpUrl(config.streamDataApiUrl);
        api.searchParams.set(
            config.idType === 'imdb' ? 'imdb' : 'tmdb',
            String(config.mediaId)
        );
        api.searchParams.set('type', media.type);
        if (media.type === 'tv') {
            api.searchParams.set('season', String(media.s));
            api.searchParams.set('episode', String(media.e));
        }
        config.metaApi = api.href;
        api.searchParams.set('stream_urls', '');
        config.api = api.href;
        return { player, config };
    }
}
