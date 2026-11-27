import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';
import type { FastifyInstance } from 'fastify';
import { rewriteManifest } from './streamRoutes.js';
import { untilAborted } from './providerFetch.js';

export type PlaybackTarget = {
    url: string;
    headers?: Record<string, string>;
    expires: number;
    type?: 'hls' | 'mp4';
    subtitleFormat?: 'vtt' | 'srt';
    binary?: boolean;
    inheritToken?: boolean;
};

export function httpUrl(value: unknown): URL {
    if (typeof value !== 'string' || value.length > 16_384)
        throw new Error('Invalid stream URL');
    const url = new URL(value);
    if (
        !['http:', 'https:'].includes(url.protocol) ||
        url.username ||
        url.password
    )
        throw new Error('Invalid stream URL');
    return url;
}

/** Per-process, authenticated encryption: clients cannot read headers or mint URLs.
 * No per-segment state/cache; a restart invalidates capabilities. */
export class PlaybackTokens {
    private readonly key = randomBytes(32);
    constructor(private readonly now = Date.now) {}
    issue(target: PlaybackTarget): string {
        httpUrl(target.url);
        const payload = JSON.stringify(target);
        if (Buffer.byteLength(payload) > 4096)
            throw new Error('Playback target too large');
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', this.key, iv);
        const data = Buffer.concat([cipher.update(payload), cipher.final()]);
        return Buffer.concat([iv, cipher.getAuthTag(), data]).toString(
            'base64url'
        );
    }
    read(token: string): PlaybackTarget {
        if (!/^[\w-]{40,32768}$/.test(token))
            throw new Error('Invalid playback token');
        const bytes = Buffer.from(token, 'base64url');
        const decipher = createDecipheriv(
            'aes-256-gcm',
            this.key,
            bytes.subarray(0, 12)
        );
        decipher.setAuthTag(bytes.subarray(12, 28));
        const target = JSON.parse(
            Buffer.concat([
                decipher.update(bytes.subarray(28)),
                decipher.final()
            ]).toString()
        ) as PlaybackTarget;
        if (!Number.isFinite(target.expires) || target.expires <= this.now())
            throw new Error('Expired playback token');
        httpUrl(target.url);
        return target;
    }
    path(target: PlaybackTarget): string {
        return `/streams/source/${target.type === 'hls' ? 'master.m3u8' : target.type === 'mp4' ? 'video.mp4' : 'resource'}?token=${this.issue(target)}`;
    }
}

const blocked = new BlockList();
for (const [address, prefix] of [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4]
] as const)
    blocked.addSubnet(address, prefix, 'ipv4');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
blocked.addSubnet('2001::', 23, 'ipv6');
blocked.addSubnet('2001:db8::', 32, 'ipv6');
blocked.addSubnet('2002::', 16, 'ipv6');
blocked.addSubnet('3fff::', 20, 'ipv6');
export function publicAddress(address: string): boolean {
    const family = isIP(address);
    return family === 4
        ? !blocked.check(address, 'ipv4')
        : family === 6 &&
              globalV6.check(address, 'ipv6') &&
              !blocked.check(address, 'ipv6');
}

export type UpstreamResponse = {
    status: number;
    headers: http.IncomingHttpHeaders;
    body: http.IncomingMessage;
    url: string;
};
export type PlaybackFetch = (
    target: PlaybackTarget,
    signal: AbortSignal,
    method: string
) => Promise<UpstreamResponse>;

/** Resolve and pin a public IP for every hop (including redirects). Never use
 * client-supplied URLs, Host headers, cookies, or authorization headers. */
export const fetchPlayback: PlaybackFetch = async (target, signal, method) => {
    let url = httpUrl(target.url);
    const headers = { ...target.headers };
    for (let hop = 0; hop <= 4; hop++) {
        signal.throwIfAborted();
        const addresses = await lookup(url.hostname.replace(/^\[|\]$/g, ''), {
            all: true
        });
        signal.throwIfAborted();
        if (
            !addresses.length ||
            addresses.some(({ address }) => !publicAddress(address))
        )
            throw new Error('Blocked upstream address');
        const selected = addresses[0];
        const response = await new Promise<http.IncomingMessage>(
            (resolve, reject) => {
                const request = (
                    url.protocol === 'https:' ? https : http
                ).request(
                    url,
                    {
                        method,
                        headers,
                        signal,
                        family: selected.family,
                        lookup: (_host, _options, callback) =>
                            callback(null, selected.address, selected.family)
                    },
                    resolve
                );
                request.once('error', reject);
                request.end();
            }
        );
        if (
            [301, 302, 303, 307, 308].includes(response.statusCode ?? 0) &&
            response.headers.location
        ) {
            response.destroy();
            const next = httpUrl(new URL(response.headers.location, url).href);
            if (next.origin !== url.origin)
                for (const name of Object.keys(headers)) {
                    if (
                        /^(cookie|authorization|proxy-authorization)$/i.test(
                            name
                        )
                    )
                        delete headers[name];
                }
            url = next;
            continue;
        }
        return {
            status: response.statusCode ?? 502,
            headers: response.headers,
            body: response,
            url: url.href
        };
    }
    throw new Error('Too many upstream redirects');
};

export function cleanUpstreamHeaders(value: unknown): Record<string, string> {
    const headers: Record<string, string> = {};
    if (!value || typeof value !== 'object' || Array.isArray(value))
        return headers;
    for (const [name, entry] of Object.entries(value)) {
        if (
            typeof entry !== 'string' ||
            /[\r\n]/.test(entry) ||
            entry.length > 8192 ||
            !/^[\w-]+$/.test(name)
        )
            continue;
        if (
            /^(host|connection|content-length|transfer-encoding|accept-encoding|proxy-authorization|range|if-range)$/i.test(
                name
            )
        )
            continue;
        headers[name] = entry;
    }
    headers['Accept-Encoding'] = 'identity';
    return headers;
}

export function playbackExpiry(url: string, now = Date.now()): number {
    let expiry = now + 2 * 60 * 60_000;
    for (const [name, value] of httpUrl(url).searchParams) {
        if (
            /^(exp|expires?|expiry)$/i.test(name) &&
            /^\d{10,13}$/.test(value)
        ) {
            const timestamp = Number(value) * (value.length === 13 ? 1 : 1000);
            expiry = Math.min(expiry, timestamp - 5_000);
        }
    }
    return expiry;
}

export function registerSourcePlayback(
    app: FastifyInstance,
    tokens: PlaybackTokens,
    upstream: PlaybackFetch = fetchPlayback
): void {
    app.get<{ Querystring: { token: string } }>(
        '/streams/source/:file',
        async (request, reply) => {
            reply.header('Cache-Control', 'no-store');
            let target: PlaybackTarget;
            try {
                target = tokens.read(request.query.token);
            } catch {
                return reply.code(410).send({
                    error: {
                        code: 'SOURCE_EXPIRED',
                        message:
                            'Request /sources again for a fresh playback URL'
                    }
                });
            }
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), 30_000);
            const close = () => {
                clearTimeout(timer);
                controller.abort();
            };
            reply.raw.once('close', close);
            reply.raw.once('finish', close);
            try {
                const headers = { ...target.headers };
                for (const name of ['range', 'if-range'])
                    if (typeof request.headers[name] === 'string')
                        headers[name] = request.headers[name];
                const response = await untilAborted(
                    upstream(
                        { ...target, headers },
                        controller.signal,
                        request.method
                    ),
                    controller.signal
                );
                clearTimeout(timer);
                response.body.setTimeout?.(30_000, () =>
                    response.body.destroy()
                );
                if (![200, 206].includes(response.status)) {
                    response.body.destroy();
                    if (
                        response.status === 416 &&
                        response.headers['content-range']
                    )
                        reply.header(
                            'Content-Range',
                            response.headers['content-range']
                        );
                    return reply
                        .code(response.status === 416 ? 416 : 502)
                        .send({
                            error: {
                                code: 'SOURCE_UNAVAILABLE',
                                message:
                                    'This source failed; select another source or rediscover'
                            }
                        });
                }
                const contentType = String(
                    response.headers['content-type'] ?? ''
                );
                if (target.subtitleFormat) {
                    if (request.method === 'HEAD') {
                        response.body.destroy();
                        return reply.type('text/vtt; charset=utf-8').send();
                    }
                    const chunks: Buffer[] = [];
                    let size = 0;
                    for await (const chunk of response.body) {
                        size += chunk.length;
                        if (size > 2 * 1024 * 1024) {
                            response.body.destroy();
                            throw new Error('Subtitle too large');
                        }
                        chunks.push(Buffer.from(chunk));
                    }
                    let text = Buffer.concat(chunks)
                        .toString('utf8')
                        .replace(/^\uFEFF/, '')
                        .replace(/\r\n?/g, '\n');
                    if (target.subtitleFormat === 'srt') {
                        if (!/\d{2}:\d{2}:\d{2},\d{3}\s+-->/.test(text))
                            throw new Error('Invalid SRT');
                        text =
                            'WEBVTT\n\n' +
                            text.replace(
                                /(\d{2}:\d{2}:\d{2}),(\d{3})/g,
                                '$1.$2'
                            );
                    }
                    if (!/^WEBVTT(?:\s|$)/.test(text))
                        throw new Error('Invalid WebVTT');
                    return reply.type('text/vtt; charset=utf-8').send(text);
                }
                const manifest =
                    target.type === 'hls' ||
                    /mpegurl/i.test(contentType) ||
                    /\.m3u8(?:\?|$)/i.test(response.url);
                if (manifest && request.method !== 'HEAD') {
                    const chunks: Buffer[] = [];
                    let size = 0;
                    for await (const chunk of response.body) {
                        size += chunk.length;
                        if (size > 2 * 1024 * 1024) {
                            response.body.destroy();
                            throw new Error('Manifest too large');
                        }
                        chunks.push(Buffer.from(chunk));
                    }
                    const body = Buffer.concat(chunks).toString('utf8');
                    if (!body.trimStart().startsWith('#EXTM3U'))
                        throw new Error('Not an HLS playlist');
                    const rewritten = rewriteManifest(
                        body,
                        response.url,
                        undefined,
                        (url) => {
                            if (url.startsWith('data:')) return url;
                            // Master variants and media groups are playlists even
                            // when the CDN omits .m3u8 and sends a generic MIME.
                            const childPlaylist =
                                body.includes('#EXT-X-STREAM-INF') &&
                                body.split(/\r?\n/).some((line) => {
                                    const ref = line
                                        .trim()
                                        .startsWith('#EXT-X-MEDIA:')
                                        ? line.match(/URI="([^"]+)"/)?.[1]
                                        : line.trim() &&
                                            !line.trim().startsWith('#')
                                          ? line.trim()
                                          : undefined;
                                    return (
                                        ref &&
                                        new URL(ref, response.url).href === url
                                    );
                                });
                            const child = httpUrl(url);
                            const parent = httpUrl(target.url);
                            const inheritToken =
                                target.inheritToken === true &&
                                child.origin === parent.origin &&
                                httpUrl(response.url).origin === parent.origin;
                            if (
                                inheritToken &&
                                !child.searchParams.has('token')
                            ) {
                                const token = parent.searchParams.get('token');
                                if (token)
                                    child.searchParams.set('token', token);
                            }
                            url = child.href;
                            const childHeaders = { ...target.headers };
                            if (
                                httpUrl(url).origin !==
                                httpUrl(target.url).origin
                            )
                                for (const name of Object.keys(childHeaders)) {
                                    if (/^(cookie|authorization)$/i.test(name))
                                        delete childHeaders[name];
                                }
                            return tokens.path({
                                url,
                                ...(childPlaylist
                                    ? { type: 'hls' as const }
                                    : {}),
                                ...(inheritToken ? { inheritToken: true } : {}),
                                binary:
                                    !body.includes('#EXT-X-STREAM-INF') &&
                                    !/\.m3u8(?:\?|$)/i.test(url),
                                headers: childHeaders,
                                expires: Math.min(
                                    target.expires,
                                    playbackExpiry(url)
                                )
                            });
                        }
                    );
                    return reply
                        .type('application/vnd.apple.mpegurl')
                        .send(rewritten);
                }
                let responseBody: Readable = response.body;
                let binaryMime = false;
                if (
                    /text\/html|application\/(json|dash\+xml)/i.test(
                        contentType
                    ) &&
                    request.method !== 'HEAD'
                ) {
                    if (!target.binary) {
                        response.body.destroy();
                        throw new Error('Unsupported media response');
                    }
                    // Some CDNs mislabel encrypted HLS segments/keys as HTML.
                    // Only signed children of a media playlist qualify. Reject
                    // actual error documents; preserve encrypted bytes exactly.
                    const iterator = response.body[Symbol.asyncIterator]();
                    const prefix: Buffer[] = [];
                    let size = 0;
                    while (size < 512) {
                        const next = await iterator.next();
                        if (next.done) break;
                        const chunk = Buffer.from(next.value);
                        prefix.push(chunk);
                        size += chunk.length;
                    }
                    const text = Buffer.concat(prefix)
                        .subarray(0, 512)
                        .toString('utf8')
                        .trimStart();
                    if (
                        !size ||
                        /^(?:<!doctype|<html|<head|<body|<\?xml|\{\s*"(?:error|message|status)"|\[\s*\{)/i.test(
                            text
                        )
                    ) {
                        response.body.destroy();
                        throw new Error('Upstream error document');
                    }
                    binaryMime = true;
                    responseBody = Readable.from(
                        (async function* () {
                            try {
                                for (const chunk of prefix) yield chunk;
                                for (;;) {
                                    const next = await iterator.next();
                                    if (next.done) break;
                                    yield next.value;
                                }
                            } finally {
                                response.body.destroy();
                            }
                        })()
                    );
                }
                reply.code(response.status);
                const extension = new URL(response.url).pathname
                    .split('.')
                    .pop()
                    ?.toLowerCase();
                const mime: Record<string, string> = {
                    vtt: 'text/vtt',
                    ts: 'video/mp2t',
                    mp4: 'video/mp4',
                    m4s: 'video/iso.segment',
                    aac: 'audio/aac'
                };
                const mediaType =
                    !contentType ||
                    /application\/octet-stream/i.test(contentType)
                        ? mime[extension ?? ''] || 'application/octet-stream'
                        : contentType;
                reply.type(
                    manifest
                        ? 'application/vnd.apple.mpegurl'
                        : target.type === 'mp4'
                          ? 'video/mp4'
                          : binaryMime
                            ? 'application/octet-stream'
                            : mediaType
                );
                for (const name of [
                    'content-range',
                    'accept-ranges',
                    'etag',
                    'last-modified',
                    'content-length'
                ]) {
                    const value = response.headers[name];
                    if (value !== undefined) reply.header(name, value);
                }
                if (request.method === 'HEAD') {
                    response.body.destroy();
                    return reply.send();
                }
                return reply.send(responseBody);
            } catch {
                return reply.code(502).send({
                    error: {
                        code: 'SOURCE_UNAVAILABLE',
                        message: 'This source could not be played'
                    }
                });
            }
        }
    );
}
