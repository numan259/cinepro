import type { ProviderMediaObject, Subtitle } from '@omss/framework';

/** Existing VidRock subtitle catalog, independent of its video resolver. */
export async function loadSubtitleFallback(
    media: ProviderMediaObject,
    signal: AbortSignal
): Promise<Subtitle[]> {
    const path =
        media.type === 'tv'
            ? `tv/${media.tmdbId}/${media.s}/${media.e}`
            : `movie/${media.tmdbId}`;
    try {
        const response = await fetch(`https://sub.vdrk.site/v2/${path}`, {
            signal
        });
        if (!response.ok) return [];
        const data: unknown = await response.json();
        if (!Array.isArray(data)) return [];
        return data.slice(0, 100).flatMap((entry) => {
            if (
                !entry ||
                typeof entry.file !== 'string' ||
                typeof entry.label !== 'string'
            )
                return [];
            try {
                const url = new URL(entry.file);
                if (
                    url.protocol !== 'https:' ||
                    url.username ||
                    url.password ||
                    !url.pathname.endsWith('.vtt')
                )
                    return [];
                return [
                    {
                        url: url.href,
                        label: entry.label,
                        format: 'vtt' as const
                    }
                ];
            } catch {
                return [];
            }
        });
    } catch {
        return [];
    }
}
