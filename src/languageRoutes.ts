import type { FastifyInstance } from 'fastify';
import {
    languageMetadata,
    parseLanguagePreferences,
    rankSources,
    type LanguageMetadata,
    type LanguagePreferences
} from './languages.js';

const sourcePath =
    /^\/v1\/(?:movies\/[^/]+|tv\/[^/]+\/seasons\/[^/]+\/episodes\/[^/]+)\/?$/;
const browserPath =
    /^\/streams\/(?:movie\/[^/]+(?:\/master\.m3u8)?|tv\/[^/]+\/[^/]+\/[^/]+\/master\.m3u8)\/?$/;

export function registerLanguageRoutes(app: FastifyInstance): void {
    const preferences = new WeakMap<object, LanguagePreferences>();
    app.addHook('onRequest', async (request, reply) => {
        const path = request.url.split('?')[0];
        if (!sourcePath.test(path) && !browserPath.test(path)) return;
        try {
            preferences.set(
                request,
                parseLanguagePreferences(
                    request.query as Record<string, unknown>
                )
            );
        } catch (error) {
            return reply
                .code(400)
                .send({
                    error: {
                        code: 'INVALID_LANGUAGE_PREFERENCE',
                        message: (error as Error).message
                    }
                });
        }
    });
    // The framework has already cached neutral source data before serialization.
    app.addHook('preSerialization', async (request, reply, payload) => {
        if (
            reply.statusCode !== 200 ||
            !sourcePath.test(request.url.split('?')[0])
        )
            return payload;
        const response = payload as { sources?: LanguageMetadata[] } | null;
        if (!response || !Array.isArray(response.sources)) return payload;
        const sources = response.sources.map((source) => ({
            ...languageMetadata({}),
            ...source
        }));
        return {
            ...response,
            sources: rankSources(sources, preferences.get(request) ?? {})
        };
    });
}
