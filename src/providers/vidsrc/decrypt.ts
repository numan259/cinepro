import { Worker } from 'node:worker_threads';

// Run the public player's rotating decoder without host imports. Bound input,
// output and runtime; do not execute JavaScript downloaded from the provider.
export function decodeStreams(
    module: Uint8Array,
    encrypted: string
): Promise<string[]> {
    if (module.length > 128_000 || encrypted.length > 64_000)
        return Promise.reject(new Error('Oversized decoder response'));
    return new Promise((resolve, reject) => {
        const worker = new Worker(
            `
            const {parentPort, workerData} = require('node:worker_threads');
            (async () => {
                const mod = await WebAssembly.compile(workerData.module);
                if (WebAssembly.Module.imports(mod).length) throw new Error('Unexpected imports');
                const {exports: ex} = await WebAssembly.instantiate(mod, {});
                const data = Buffer.from(workerData.encrypted, 'base64');
                if (data.length < 13) throw new Error('Invalid ciphertext');
                const ptr = ex.alloc(data.length);
                new Uint8Array(ex.memory.buffer, ptr, data.length).set(data);
                const length = ex.decrypt(ptr, data.length);
                if (length < 1 || length > 48000) throw new Error('Invalid decoded length');
                parentPort.postMessage(new TextDecoder().decode(new Uint8Array(ex.memory.buffer, ptr + 12, length)));
            })().catch(() => process.exit(1));
        `,
            {
                eval: true,
                execArgv: [],
                workerData: { module, encrypted },
                resourceLimits: { maxOldGenerationSizeMb: 32 }
            }
        );
        const timer = setTimeout(
            () => finish(new Error('Decoder timed out')),
            1000
        );
        let done = false;
        function finish(error?: Error, value?: string) {
            if (done) return;
            done = true;
            clearTimeout(timer);
            void worker.terminate();
            if (error) reject(error);
            else
                resolve((value ?? '').split(/\s+/).filter(Boolean).slice(0, 8));
        }
        worker.once('message', (value) => finish(undefined, String(value)));
        worker.once('error', () => finish(new Error('Decoder failed')));
        worker.once('exit', () => finish(new Error('Decoder exited')));
    });
}
