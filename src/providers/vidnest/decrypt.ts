import { klikxxiResponse } from './vidnest.types.js';
import { createDecipheriv, createHash } from 'node:crypto';

/** Current public player envelope; the response nonce derives its decoding key. */
export function decryptEnvelope(payload: {
    v?: number;
    n?: string;
    d?: string;
}): unknown {
    if (
        payload.v !== 2 ||
        typeof payload.n !== 'string' ||
        typeof payload.d !== 'string'
    )
        throw new Error('Invalid VidNest envelope');
    const key = createHash('sha256')
        .update(`${payload.n}|K3p8vQ2mX9rL5wZ0fN7bG1sH4tJ6dC9_y8S3wM1nQ5pL2`)
        .digest();
    const bytes = Buffer.from(payload.d, 'base64url');
    if (bytes.length < 28) throw new Error('Invalid VidNest ciphertext');
    const decipher = createDecipheriv(
        'aes-256-gcm',
        key,
        bytes.subarray(0, 12)
    );
    decipher.setAuthTag(bytes.subarray(-16));
    return JSON.parse(
        Buffer.concat([
            decipher.update(bytes.subarray(12, -16)),
            decipher.final()
        ]).toString('utf8')
    );
}

/**
 * Custom alphabet taken from VidNest frontend logic.
 */
const VIDNEST_ALPHABET =
    'RB0fpH8ZEyVLkv7c2i6MAJ5u3IKFDxlS1NTsnGaqmXYdUrtzjwObCgQP94hoeW+/=';

/**
 * Precomputed lookup map from character -> numeric value (0..63),
 * unknown characters map to 64 as a sentinel.
 */
const VIDNEST_REVERSE_MAP: Record<string, number> = (() => {
    const map: Record<string, number> = {};
    for (let i = 0; i < VIDNEST_ALPHABET.length; i++) {
        map[VIDNEST_ALPHABET[i]!] = i;
    }
    return map;
})();

/**
 * Decode a VidNest custom-base64 encoded string into a UTF-8 string.
 */
export function decodeVidnestBase64(input: string): string {
    if (!input || typeof input !== 'string') {
        throw new Error('VidNest: invalid payload, expected non-empty string');
    }

    // Pad globally to a multiple of 4, mirroring the browser logic
    let padded = input;
    const mod = padded.length % 4;
    if (mod !== 0) {
        padded += '='.repeat(4 - mod);
    }

    const bytes: number[] = [];

    for (let i = 0; i < padded.length; i += 4) {
        const chunk = padded.slice(i, i + 4);

        let c0 = VIDNEST_REVERSE_MAP[chunk[0]!] ?? 64;
        let c1 = VIDNEST_REVERSE_MAP[chunk[1]!] ?? 64;
        let c2 = chunk[2] === '=' ? 64 : (VIDNEST_REVERSE_MAP[chunk[2]!] ?? 64);
        let c3 = chunk[3] === '=' ? 64 : (VIDNEST_REVERSE_MAP[chunk[3]!] ?? 64);

        // 1st byte: (c0 << 2) | (c1 >> 4)
        bytes.push(((c0 << 2) | (c1 >> 4)) & 0xff);

        // 2nd byte: ((c1 & 15) << 4) | (c2 >> 2)
        if (c2 !== 64) {
            bytes.push((((c1 & 0x0f) << 4) | (c2 >> 2)) & 0xff);
        }

        // 3rd byte: ((c2 & 3) << 6) | c3
        if (c3 !== 64) {
            bytes.push((((c2 & 0x03) << 6) | c3) & 0xff);
        }
    }

    const decoder = new TextDecoder();
    return decoder.decode(new Uint8Array(bytes));
}

export default function decrypt<T>(payload: string): T {
    try {
        const decoded = JSON.parse(decodeVidnestBase64(payload));
        return decoded as T;
    } catch {
        throw new Error('VidNest: failed to parse decrypted payload as JSON');
    }
}
