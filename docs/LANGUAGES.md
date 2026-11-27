# Language-aware sources

This document describes the legacy v1/master-route contract. The new
[`GET /sources` discovery endpoint](SOURCES.md) has a separate client contract:
unknown language fields are omitted, empty audio/default and subtitle `off`
preferences are accepted, and all enabled providers are queried within a budget.

Cinepro accepts these optional query parameters on `GET /v1/movies/:id`,
`GET /v1/tv/:id/seasons/:s/episodes/:e`, and the `/streams/movie/:id`,
`/streams/movie/:id/master.m3u8`, `/streams/tv/:id/:season/:episode/master.m3u8`
browser routes:

| Parameter | Values | Default |
| --- | --- | --- |
| `preferredAudioLanguage` | Recognized language name or language tag, e.g. `Turkish`, `tur`, `tr`, `en-US` | Unspecified |
| `preferredSubtitleLanguage` | Same format | Unspecified |
| `languagePriority` | `audio`, `subtitle`, `balanced` | `audio` |

Example: `/v1/movies/123?preferredAudioLanguage=tr&preferredSubtitleLanguage=tr&languagePriority=audio`.
Invalid, empty, or repeated parameters return HTTP 400 with
`error.code: INVALID_LANGUAGE_PREFERENCE`. Unknown unrelated parameters retain
their existing behavior. Names use English or Turkish ICU language names;
common ISO 639-2 aliases are mapped to two-letter codes. Region/script tags are
canonicalized. A base preference such as `en` matches `en-US`; a specific
regional preference requires that tag, rather than assuming a region.

Each source retains its existing fields (including the provider object) and adds:

```json
{
  "audioLanguages": ["tr"],
  "subtitleLanguages": ["tr", "en"],
  "audioType": "dubbed",
  "languageMetadataSource": "verified",
  "languageMatch": { "audio": true, "subtitle": true }
}
```

Empty language arrays mean unknown, not confirmed absence. Unknown provider
strings are preserved safely but cannot establish a match or mismatch.
`audioType` is `dubbed`, `original`, or `unknown`; a language alone does not
establish dubbing. `languageMetadataSource` is `verified`, `inferred`, or
`unknown`. Verified means an upstream declaration, not analysis of the audio.
`languageMatch` uses `null` for unknown metadata or an unspecified preference.
No existing provider is classified by its name/domain.

Both-preference matches rank first. Audio mode then prefers audio-only matches,
subtitle-only matches, unknowns, and known mismatches. Subtitle mode reverses
the single-language matches; balanced mode gives them equal weight. Stable ties
keep the existing order, including browser format preference. All returned
fallback sources remain available. With no preferences, source order is unchanged.

## Provider evidence

- VixSrc: audio and subtitle declarations from its already-fetched HLS manifest;
  the previous fabricated English fallback is removed.
- StreamMafia: manifest declarations and explicit API language fields.
- VidRock: per-stream upstream language fields, including non-English values.
- Peachify: explicit audio/dub fields and subtitles from the same server result;
  language codes are no longer made by truncating names.
- HuraWatch Server 2: per-stream API language labels and returned subtitle labels.

`Türkçe Dublaj`, `Türkçe Altyazı`, and `Orijinal Dil` are distinguished. Other
recognized languages use the same normalization and explicit-label handling.
Providers without integrated evidence retain legacy fields, but their new
metadata is unknown. Legacy hardcoded `audioTracks` values are deliberately not
promoted to verified data. Globally aggregated subtitle lists are not assigned
to every stream. New integrations should call `languageMetadata` with only
evidence associated with that source, or `manifestLanguageMetadata` for a
master playlist already fetched during extraction.

## Caching and limitations

Provider metadata is preference-neutral. The Fastify serialization hook copies
and ranks results after OMSS caching, so movie/episode cache keys stay unchanged
and preferences cannot contaminate other users' responses. Existing cache entries
without the new metadata remain unknown until normal expiry or refresh.

No extra upstream requests, resolver changes, dependencies, deduplication changes,
or provider timeout changes are introduced. Existing primary/fallback discovery
policy still applies: language preferences do not trigger extra fallback discovery
when primaries succeed. Ranking only considers sources actually returned.

Manifest metadata describes tracks offered by the returned master playlist.
The player still chooses audio/subtitle tracks; ranking does not force player
selection. Browser proxy rewriting preserves upstream DEFAULT/AUTOSELECT flags
instead of forcing English. Embedded subtitle metadata does not create separate
subtitle download URLs. DASH-specific manifest extraction is not implemented.

Validation: `npm run build` and `node --import tsx --test tests/*.test.ts`.
Tests use local fixtures and mocked upstream responses; live provider availability
and playback with a real frontend are not verified by these tests.
