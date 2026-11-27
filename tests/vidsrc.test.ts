import { test } from 'node:test';
import assert from 'node:assert/strict';
import { playerConfig, streamToken } from '../src/providers/vidsrc/vidsrc.js';
import { decodeStreams } from '../src/providers/vidsrc/decrypt.js';

test('VidSrc reads JSON configuration and both public token response formats', () => {
    assert.deepEqual(
        playerConfig(
            'window.CONFIG = {"api":"https://example.com"};',
            'CONFIG'
        ),
        { api: 'https://example.com' }
    );
    assert.throws(() => playerConfig('window.CONFIG = alert(1);', 'CONFIG'));
    assert.equal(streamToken('{"token":"session-token"}'), 'session-token');
    assert.equal(streamToken('session-token'), 'session-token');
    assert.throws(() => streamToken('<html>Error</html>'));
    assert.throws(() => streamToken('{"error":"denied"}'));
});
test('VidSrc bounds decoder inputs and rejects invalid WASM without running downloaded JS', async () => {
    await assert.rejects(
        decodeStreams(new Uint8Array(128001), 'abc'),
        /Oversized/
    );
    await assert.rejects(
        decodeStreams(new Uint8Array([1, 2, 3]), 'abc'),
        /Decoder/
    );
});
