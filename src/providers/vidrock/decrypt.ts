import { createDecipheriv } from 'node:crypto';

// Public response-decoding key from VidRock's player bundle (index-BR3xSMW9.js).
const key = Buffer.from(
    '7f3e9c2a8b5d1f4e6a9c3b7d2e5f8a1c4b6d9e2f5a8c1b4d7e9f2a5c8b1d4e7f',
    'hex'
);

export function decodeStreamUrl(value: string): string {
    let url = value;
    if (!/^https?:\/\//.test(value)) {
        const bytes = Buffer.from(value, 'base64url');
        if (bytes.length < 28) throw new Error('Invalid VidRock response');
        const decipher = createDecipheriv(
            'aes-256-gcm',
            key,
            bytes.subarray(0, 12)
        );
        decipher.setAuthTag(bytes.subarray(-16));
        url = Buffer.concat([
            decipher.update(bytes.subarray(12, -16)),
            decipher.final()
        ]).toString('utf8');
    }
    const parsed = new URL(url);
    if (
        !['http:', 'https:'].includes(parsed.protocol) ||
        parsed.username ||
        parsed.password
    )
        throw new Error('Invalid stream URL');
    return parsed.href;
}
