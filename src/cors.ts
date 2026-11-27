/** Comma-separated exact web/Capacitor origins; wildcard remains a dev option. */
export function corsOrigins(value = '*'): string | string[] {
    if (value.trim() === '*') return '*';
    const origins = value
        .split(',')
        .map((origin) => origin.trim())
        .filter(Boolean);
    if (!origins.length || origins.includes('*'))
        throw new Error('CORS_ORIGIN must contain exact origins or a single *');
    for (const origin of origins) {
        const parsed = new URL(origin);
        if (
            !['http:', 'https:', 'capacitor:'].includes(parsed.protocol) ||
            (parsed.pathname && parsed.pathname !== '/') ||
            parsed.search ||
            parsed.hash ||
            parsed.username ||
            parsed.password
        )
            throw new Error('Invalid CORS_ORIGIN');
    }
    return origins;
}
