import { describe, it, expect } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import { resolveSandboxLocation } from '../../../src/server/sandboxes/sandbox-location';

describe('resolveSandboxLocation', () => {
    const dataDir = path.join(os.tmpdir(), 'coc-data');

    it('defaults to the data directory', () => {
        expect(resolveSandboxLocation(dataDir, undefined)).toBe(path.join(dataDir, 'sandboxes'));
        expect(resolveSandboxLocation(dataDir, '  ')).toBe(path.join(dataDir, 'sandboxes'));
    });

    it('expands ~ to the home folder', () => {
        expect(resolveSandboxLocation(dataDir, '~')).toBe(os.homedir());
        expect(resolveSandboxLocation(dataDir, '~/work/sandboxes')).toBe(path.join(os.homedir(), 'work', 'sandboxes'));
    });

    it('keeps absolute paths and resolves relative ones from the data directory', () => {
        const absolute = path.join(os.tmpdir(), 'sb');
        expect(resolveSandboxLocation(dataDir, absolute)).toBe(absolute);
        expect(resolveSandboxLocation(dataDir, 'wt')).toBe(path.join(dataDir, 'wt'));
    });
});
