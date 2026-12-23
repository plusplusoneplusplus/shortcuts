/**
 * Tests for the CLI options resolver functions that merge
 * CLI flags with config file defaults.
 */

import { describe, it, expect } from 'vitest';
import * as os from 'os';
import * as path from 'path';
import {
    resolveServeOptions,
    resolveWipeDataOptions,
} from '../src/commands/options-resolver';
import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import { DEFAULT_CONFIG } from '../src/config';
import { resolveDataDir } from '../src/data-dir';

// ============================================================================
// Helpers
// ============================================================================

function makeConfig(overrides: Partial<ResolvedCLIConfig> = {}): ResolvedCLIConfig {
    return { ...DEFAULT_CONFIG, ...overrides };
}

// ============================================================================
// resolveServeOptions
// ============================================================================

describe('resolveServeOptions', () => {
    it('should use config serve defaults when opts are empty', () => {
        const config = makeConfig();
        const result = resolveServeOptions({}, config);

        expect(result.port).toBe(4000);
        expect(result.host).toBe('127.0.0.1');
        expect(result.dataDir).toBe(resolveDataDir());
        expect(result.theme).toBe('auto');
    });

    it('should prefer CLI opts over config serve values', () => {
        const config = makeConfig();
        const opts = {
            port: 8080,
            host: '0.0.0.0',
            dataDir: path.join(os.tmpdir(), 'custom', 'data'),
            theme: 'dark',
        };

        const result = resolveServeOptions(opts, config);

        expect(result.port).toBe(8080);
        expect(result.host).toBe('0.0.0.0');
        expect(result.dataDir).toBe(opts.dataDir);
        expect(result.theme).toBe('dark');
    });

    it('should handle --no-open (commander sets open: false)', () => {
        const config = makeConfig();
        const result = resolveServeOptions({ open: false }, config);

        expect(result.open).toBe(false);
    });

    it('should handle --no-color (commander sets color: false)', () => {
        const config = makeConfig();
        const result = resolveServeOptions({ color: false }, config);

        expect(result.noColor).toBe(true);
    });

    it('should handle --no-drain (commander sets drain: false)', () => {
        const config = makeConfig();
        const result = resolveServeOptions({ drain: false }, config);

        expect(result.noDrain).toBe(true);
    });

    it('should pass through drainTimeout', () => {
        const config = makeConfig();
        const result = resolveServeOptions({ drainTimeout: 30 }, config);

        expect(result.drainTimeout).toBe(30);
    });

    it('should use ?? for port (allowing 0)', () => {
        const config = makeConfig();
        const result = resolveServeOptions({ port: 0 }, config);

        expect(result.port).toBe(0);
    });

    it('should fall back to config when no serve config exists', () => {
        const config: ResolvedCLIConfig = {
            parallel: 5,
            output: 'table',
            approvePermissions: false,
            persist: true,
        };
        const result = resolveServeOptions({}, config);

        expect(result.port).toBeUndefined();
        expect(result.host).toBeUndefined();
        expect(result.dataDir).toBe(resolveDataDir());
        expect(result.theme).toBeUndefined();
    });
});

// ============================================================================
// resolveWipeDataOptions
// ============================================================================

describe('resolveWipeDataOptions', () => {
    it('should resolve all boolean flags', () => {
        const opts = {
            confirm: true,
            dryRun: true,
        };

        const result = resolveWipeDataOptions(opts);

        expect(result.confirm).toBe(true);
        expect(result.dryRun).toBe(true);
    });

    it('should default boolean flags to false', () => {
        const result = resolveWipeDataOptions({});

        expect(result.confirm).toBe(false);
        expect(result.dryRun).toBe(false);
    });

    it('should resolve dataDir from opts', () => {
        const dataDir = path.join(os.tmpdir(), 'custom');
        const result = resolveWipeDataOptions({ dataDir });

        expect(result.dataDir).toBe(dataDir);
    });

    it('should handle --no-color', () => {
        const result = resolveWipeDataOptions({ color: false });

        expect(result.noColor).toBe(true);
    });
});
