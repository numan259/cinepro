export type LanguagePriority = 'audio' | 'subtitle' | 'balanced';
export type LanguagePreferences = {
    preferredAudioLanguage?: string;
    preferredSubtitleLanguage?: string;
    languagePriority?: LanguagePriority;
};
export type LanguageMetadata = {
    audioLanguages?: string[];
    subtitleLanguages?: string[];
    audioType?: 'dubbed' | 'original' | 'unknown';
    languageMetadataSource?: 'verified' | 'inferred' | 'unknown';
};

const aliases = new Map<string, string>();
const codes = new Set<string>();
const key = (value: string) =>
    value
        .trim()
        .toLocaleLowerCase('en')
        .normalize('NFD')
        .replace(/\p{M}/gu, '')
        .replace(/ı/g, 'i');
// ICU supplies standardized names without a runtime network request/dependency.
for (const locale of ['en', 'tr']) {
    const names = new Intl.DisplayNames([locale], {
        type: 'language',
        fallback: 'none'
    });
    for (let a = 97; a <= 122; a++)
        for (let b = 97; b <= 122; b++) {
            const code = String.fromCharCode(a, b);
            const name = names.of(code);
            if (name) {
                codes.add(code);
                aliases.set(key(name), code);
                aliases.set(code, code);
            }
        }
}
for (const group of [
    'tr tur turkce',
    'en eng',
    'ja jpn',
    'ko kor',
    'ar ara',
    'de deu ger',
    'fr fra fre',
    'es spa',
    'it ita',
    'pt por',
    'ru rus',
    'zh zho chi',
    'hi hin',
    'vi vie',
    'nl nld dut',
    'el ell gre',
    'fa fas per',
    'pl pol',
    'uk ukr',
    'sv swe',
    'no nor',
    'da dan',
    'fi fin',
    'cs ces cze',
    'ro ron rum',
    'hu hun',
    'he heb',
    'id ind',
    'th tha',
    'bn ben',
    'ta tam',
    'te tel',
    'ms msa may',
    'ur urd'
]) {
    const [code, ...values] = group.split(' ');
    for (const value of values) aliases.set(value, code);
}

/** Unknown provider values are preserved, never converted into a guessed code. */
export function normalizeLanguage(value: string): string {
    const cleaned = value.trim();
    const direct = aliases.get(key(cleaned));
    if (direct) return direct;
    try {
        const canonical = Intl.getCanonicalLocales(
            cleaned.replace(/_/g, '-')
        )[0];
        const base = canonical.split('-')[0];
        if (codes.has(base)) return canonical;
    } catch {
        /* Free-text labels are valid provider data, not locale tags. */
    }
    return cleaned;
}

function known(value: string): boolean {
    try {
        const tag = Intl.getCanonicalLocales(normalizeLanguage(value))[0];
        return !!tag && codes.has(tag.split('-')[0]);
    } catch {
        return false;
    }
}

export function parseLanguagePreferences(
    query: Record<string, unknown>
): LanguagePreferences {
    const result: LanguagePreferences = {};
    for (const field of [
        'preferredAudioLanguage',
        'preferredSubtitleLanguage'
    ] as const) {
        const value = query[field];
        if (value === undefined) continue;
        if (
            typeof value !== 'string' ||
            value.length > 80 ||
            !value.trim() ||
            !known(value)
        ) {
            throw new Error(
                `Invalid ${field}: use a recognized language name or language tag`
            );
        }
        result[field] = normalizeLanguage(value);
    }
    const priority = query.languagePriority;
    if (priority !== undefined) {
        if (
            priority !== 'audio' &&
            priority !== 'subtitle' &&
            priority !== 'balanced'
        ) {
            throw new Error(
                'Invalid languagePriority: use audio, subtitle, or balanced'
            );
        }
        result.languagePriority = priority;
    }
    return result;
}

export type LanguageEvidence = {
    audio?: string[];
    subtitles?: string[];
    labels?: string[];
    provenance?: 'verified' | 'inferred';
};

/** Call only with actual track/API fields or explicit language labels. */
export function languageMetadata(
    evidence: LanguageEvidence
): Required<LanguageMetadata> {
    const audio = [...(evidence.audio ?? [])];
    const subtitles = [...(evidence.subtitles ?? [])];
    let audioType: Required<LanguageMetadata>['audioType'] = 'unknown';
    for (const label of [...(evidence.labels ?? []), ...audio]) {
        const text = key(label);
        if (/^(orijinal dil|original(?: audio| language)?)$/.test(text))
            audioType = 'original';
        const dubbed = text.match(/^(.+?)\s+(?:dublaj|dubbed|dub)$/);
        const subbed = text.match(/^(.+?)\s+(?:altyazi|subtitles?|subbed)$/);
        if (dubbed && known(dubbed[1])) {
            audio.push(dubbed[1]);
            audioType = 'dubbed';
        }
        if (subbed && known(subbed[1])) subtitles.push(subbed[1]);
    }
    const normalize = (values: string[]) => [
        ...new Set(values.filter((v) => v.trim()).map(normalizeLanguage))
    ];
    const audioLanguages = normalize(
        audio.filter((value) => {
            const text = key(value);
            if (/^(orijinal dil|original(?: audio| language)?)$/.test(text))
                return false;
            const decorated = text.match(
                /^(.+?)\s+(?:dublaj|dubbed|dub|altyazi|subtitles?|subbed)$/
            );
            return !decorated || !known(decorated[1]);
        })
    );
    const subtitleLanguages = normalize(subtitles);
    return {
        audioLanguages,
        subtitleLanguages,
        audioType,
        languageMetadataSource:
            audioLanguages.some(known) ||
            subtitleLanguages.some(known) ||
            audioType !== 'unknown'
                ? (evidence.provenance ?? 'verified')
                : 'unknown'
    };
}

/** Parse only declarations from a manifest already fetched by a provider. */
export function manifestLanguageMetadata(
    manifest: string
): Required<LanguageMetadata> & { subtitleTracksEmbedded: true } {
    const audio: string[] = [],
        subtitles: string[] = [];
    for (const line of manifest.split(/\r?\n/)) {
        if (!line.trim().startsWith('#EXT-X-MEDIA:')) continue;
        const attrs = Object.fromEntries(
            [...line.matchAll(/([A-Z-]+)=(?:"([^"]*)"|([^,\s]+))/g)].map(
                (m) => [m[1], m[2] ?? m[3]]
            )
        );
        const lang =
            attrs.LANGUAGE ||
            (attrs.NAME && known(attrs.NAME) ? attrs.NAME : undefined);
        if (lang && attrs.TYPE === 'AUDIO') audio.push(lang);
        if (lang && attrs.TYPE === 'SUBTITLES') subtitles.push(lang);
    }
    return {
        ...languageMetadata({ audio, subtitles }),
        subtitleTracksEmbedded: true
    };
}

function match(
    values: string[] | undefined,
    preference: string | undefined
): boolean | null {
    if (!preference || !values?.length) return null;
    const requested = normalizeLanguage(preference);
    const matches = values.some((value) => {
        const actual = normalizeLanguage(value);
        return (
            known(actual) &&
            (actual === requested ||
                (!requested.includes('-') &&
                    actual.split('-')[0] === requested))
        );
    });
    if (matches) return true;
    return values.every(known) ? false : null;
}

/** Stable ties preserve existing quality/reliability order; inputs are never mutated. */
export function rankSources<T extends LanguageMetadata>(
    sources: readonly T[],
    preferences: LanguagePreferences
): Array<
    T & {
        languageMatch: { audio: boolean | null; subtitle: boolean | null };
    }
> {
    const ranked = sources.map((source) => {
        const trusted = source.languageMetadataSource !== 'unknown';
        const audio = trusted
            ? match(source.audioLanguages, preferences.preferredAudioLanguage)
            : null;
        const subtitle = trusted
            ? match(
                  source.subtitleLanguages,
                  preferences.preferredSubtitleLanguage
              )
            : null;
        return { ...source, languageMatch: { audio, subtitle } };
    });
    const score = (source: (typeof ranked)[number]) => {
        const { audio, subtitle } = source.languageMatch;
        if (audio === true && subtitle === true) return 4;
        if (audio === true)
            return preferences.languagePriority === 'subtitle' ? 2 : 3;
        if (subtitle === true)
            return preferences.languagePriority === 'audio' ||
                !preferences.languagePriority
                ? 2
                : 3;
        return (preferences.preferredAudioLanguage && audio === null) ||
            (preferences.preferredSubtitleLanguage && subtitle === null)
            ? 1
            : 0;
    };
    return ranked.sort((a, b) => score(b) - score(a));
}
