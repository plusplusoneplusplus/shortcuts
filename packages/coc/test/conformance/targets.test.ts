import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { newestFile } from '../helpers/coc-server-binary';
import { conformanceTargets, rustFrontUnavailable } from './targets';

describe('conformance targets', () => {
    afterEach(() => { vi.unstubAllEnvs(); });

    it('fails, never skips, when the Rust front is asked for and not built', () => {
        vi.stubEnv('COC_CONFORMANCE_URL', '');
        vi.stubEnv('COC_SERVER_BIN', path.join(os.tmpdir(), 'no-such-coc-server'));
        vi.stubEnv('COC_CONFORMANCE_TARGET', 'mock, Rust-Front');
        expect(() => rustFrontUnavailable()).toThrow('coc-server binary is not built');
        expect(() => conformanceTargets()).toThrow('coc-server binary is not built');
        vi.stubEnv('COC_CONFORMANCE_TARGET', 'mock');
        expect(rustFrontUnavailable()).toContain('does not include rust-front');
        expect(conformanceTargets().map(t => t.name)).toEqual(['mock server']);
    });

    it('takes the newest build', () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-targets-'));
        try {
            const [older, newer] = ['older', 'newer'].map((name, i) => {
                const file = path.join(dir, name);
                fs.writeFileSync(file, '');
                fs.utimesSync(file, 1_000 + i, 1_000 + i);
                return file;
            });
            const missing = path.join(dir, 'missing');
            expect(newestFile([missing, older, newer])).toBe(newer);
            expect(newestFile([newer, older])).toBe(newer);
            expect(newestFile([missing])).toBeUndefined();
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});
