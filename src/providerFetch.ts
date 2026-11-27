import { AsyncLocalStorage } from 'node:async_hooks';

const context = new AsyncLocalStorage<AbortSignal>();

export function withProviderSignal<T>(signal: AbortSignal, work: () => T): T {
    return context.run(signal, work);
}

/** Legacy calls are unchanged; discovery propagates its deadline through all
 * nested resolvers, including providers which already supply their own timeout. */
export function providerFetch(
    input: Parameters<typeof fetch>[0],
    init?: RequestInit
): Promise<Response> {
    const signal = context.getStore();
    if (!signal) return fetch(input, init);
    signal.throwIfAborted();
    const original =
        init?.signal ?? (input instanceof Request ? input.signal : undefined);
    return fetch(input, {
        ...init,
        signal: original ? AbortSignal.any([signal, original]) : signal
    });
}

export async function untilAborted<T>(
    work: Promise<T>,
    signal: AbortSignal
): Promise<T> {
    if (signal.aborted) void work.catch(() => {});
    signal.throwIfAborted();
    let abort: () => void = () => {};
    try {
        return await Promise.race([
            work,
            new Promise<never>((_, reject) => {
                abort = () => reject(signal.reason);
                signal.addEventListener('abort', abort, { once: true });
            })
        ]);
    } finally {
        signal.removeEventListener('abort', abort);
    }
}
