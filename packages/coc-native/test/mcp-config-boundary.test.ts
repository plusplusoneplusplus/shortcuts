import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { createMcpConfigCache, mergeMcpServerMaps } from '../src';

const dirs: string[] = [];
function tempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-mcp-config-'));
    dirs.push(dir);
    return dir;
}

afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('MCP config capability', () => {
    it('reads, normalizes and caches a workspace file', () => {
        const file = path.join(tempDir(), 'mcp.json');
        const cache = createMcpConfigCache();
        const missing = cache.load(file, 'workspace', false);
        expect(missing).toMatchObject({ success: true, fileExists: false, serversJson: '{}', fromCache: false, skipped: [] });
        expect(missing.error ?? undefined).toBeUndefined();

        fs.writeFileSync(file, JSON.stringify({
            servers: {
                local: { type: 'stdio', command: 'node', args: ['s.js'], env: { A: '1' } },
                remote: { type: 'http', url: 'https://x.test/mcp' },
                broken: { url: 'https://x.test' },
                odd: 3,
            },
        }));
        expect(cache.load(file, 'workspace', false).fromCache).toBe(true);
        const fresh = cache.load(file, 'workspace', true);
        expect(fresh.fromCache).toBe(false);
        expect(JSON.parse(fresh.serversJson)).toEqual({
            local: { command: 'node', type: 'stdio', args: ['s.js'], env: { A: '1' }, tools: ['*'] },
            remote: { type: 'http', url: 'https://x.test/mcp', tools: ['*'] },
        });
        expect(fresh.skipped).toEqual([
            { name: 'broken', reason: 'unsupported' },
            { name: 'odd', reason: 'not-an-object' },
        ]);
        expect(cache.cached(file)?.serversJson).toBe(fresh.serversJson);
        cache.invalidate(file);
        expect(cache.cached(file) ?? null).toBeNull();
    });

    it('reports a broken global file', () => {
        const file = path.join(tempDir(), 'mcp-config.json');
        fs.writeFileSync(file, '{ nope');
        const cache = createMcpConfigCache();
        const load = cache.load(file, 'global', false);
        expect(load).toMatchObject({ success: false, fileExists: true, serversJson: '{}' });
        expect(load.error).toMatch(/^Failed to parse MCP config: /);
        cache.clear();
        expect(cache.cached(file) ?? null).toBeNull();
    });

    it('merges maps with later sources winning and explicit {} disabling all', () => {
        expect(mergeMcpServerMaps([{ a: 1, b: 2 }, { b: 3 }])).toEqual({ a: 1, b: 3 });
        expect(mergeMcpServerMaps([{ a: 1 }], { c: 4 })).toEqual({ a: 1, c: 4 });
        expect(mergeMcpServerMaps([{ a: 1 }], {})).toEqual({});
        expect(Object.keys(mergeMcpServerMaps([{ z: 1, a: 1 }, { m: 1, z: 2 }]))).toEqual(['z', 'a', 'm']);
    });
});
