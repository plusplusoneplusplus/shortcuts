/**
 * The WebSocket server binds native tools, and the desktop's browser relay
 * test runs it as one bundle outside a module (no `__filename`). So binding a
 * tool must not load the agent providers, which resolve their CLIs from there.
 */

import * as path from 'path';
import { buildSync } from 'esbuild';
import { expect, it } from 'vitest';

it('binds native tools without loading the agent providers', () => {
    const { metafile, outputFiles } = buildSync({
        entryPoints: [path.resolve(__dirname, '../../../src/server/streaming/websocket.ts')],
        bundle: true, write: false, metafile: true, platform: 'node', format: 'cjs', packages: 'external',
    });
    const inputs = Object.keys(metafile.inputs);
    expect(inputs.some(input => input.endsWith('llm-tools/native-tool.ts'))).toBe(true);
    expect(inputs.filter(input => /src\/agents\/(?!types\.ts$)/.test(input))).toEqual([]);
    expect(outputFiles[0].text).not.toMatch(/\b__(file|dir)name\b/);
});
