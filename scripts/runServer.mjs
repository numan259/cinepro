import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Provider fan-out uses dns.lookup, which shares libuv's worker pool. Slow or
// dead provider domains must not queue healthy-provider and TMDB lookups behind
// the default four workers. Set this BEFORE starting Node, not after imports.
const root = fileURLToPath(new URL('../', import.meta.url));
const dev = process.argv.includes('--dev');
const dnsArgs = /--dns-result-order(?:=|\s)/.test(
    process.env.NODE_OPTIONS ?? ''
)
    ? []
    : ['--dns-result-order=ipv4first'];
const child = spawn(
    process.execPath,
    [
        ...dnsArgs,
        ...(dev
            ? ['node_modules/tsx/dist/cli.mjs', 'watch', 'src/server.ts']
            : ['dist/server.js'])
    ],
    {
        cwd: root,
        stdio: 'inherit',
        env: {
            ...process.env,
            UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE || '64'
        }
    }
);
for (const signal of ['SIGINT', 'SIGTERM'])
    process.on(signal, () => child.kill(signal));
child.on('error', (error) => {
    console.error('Could not start Cinepro:', error.message);
    process.exitCode = 1;
});
child.on('exit', (code) => {
    process.exitCode = code ?? 1;
});
