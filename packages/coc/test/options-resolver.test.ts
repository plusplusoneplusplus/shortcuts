/**
 * Tests for the CLI options resolver functions that merge
 * CLI flags with config file defaults.
 */

import { describe, it, expect } from 'vitest';
import {
    resolveServeOptions,
    resolveWipeDataOptions,
} from '../src/commands/options-resolver';
import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import { DEFAULT_CONFIG } from '../src/config';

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
        expect(result.dataDir).toBe('~/.coc');
        expect(result.theme).toBe('auto');
    });

    it('should prefer CLI opts over config serve values', () => {
        const config = makeConfig();
        const opts = {
            port: 8080,
            host: '0.0.0.0',
            dataDir: '/custom/data',
            theme: 'dark',
        };

        const result = resolveServeOptions(opts, config);

        expect(result.port).toBe(8080);
        expect(result.host).toBe('0.0.0.0');
        expect(result.dataDir).toBe('/custom/data');
        expect(result.theme).toBe('dark');
    });

    it('should handle --no-open (commander sets open: false)', () => {
        const config = makeConfig();
        const result = resolveServeOptions({ open: false }, config);

        expect(result.open).toBe(false);
    });

    it('should pass through open: true', () => {
        const config = makeConfig();
        const result = resolveServeOptions({ open: true }, config);

        expect(result.open).toBe(true);
    });

    it('should handle open: undefined (no flag provided)', () => {
        const config = makeConfig();
        const result = resolveServeOptions({}, config);

        expect(result.open).toBeUndefined();
    });

    it('should handle --no-color (commander sets color: false)', () => {
        const config = makeConfig();
        const result = resolveServeOptions({ color: false }, config);

        expect(result.noColor).toBe(true);
    });

    it('should set noColor false when color is not disabled', () => {
        const config = makeConfig();
        const result = resolveServeOptions({ color: true }, config);

        expect(result.noColor).toBe(false);
    });

    it('should handle --no-drain (commander sets drain: false)', () => {
        const config = makeConfig();
        const result = resolveServeOptions({ drain: false }, config);

        expect(result.noDrain).toBe(true);
    });

    it('should set noDrain false when drain is not disabled', () => {
        const config = makeConfig();
        const result = resolveServeOptions({}, config);

        expect(result.noDrain).toBe(false);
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
        expect(result.dataDir).toBeUndefined();
        expect(result.theme).toBeUndefined();
    });
});

// ============================================================================
// resolveWipeDataOptions
// ============================================================================

describe('resolveWipeDataOptions', () => {
    it('should resolve all boolean flags', () => {
        const config = makeConfig();
        const opts = {
            confirm: true,
            dryRun: true,
        };

        const result = resolveWipeDataOptions(opts, config);

        expect(result.confirm).toBe(true);
        expect(result.dryRun).toBe(true);
    });

    it('should default boolean flags to false', () => {
        const config = makeConfig();
        const result = resolveWipeDataOptions({}, config);

        expect(result.confirm).toBe(false);
        expect(result.dryRun).toBe(false);
    });

    it('should resolve dataDir from opts or config', () => {
        const config = makeConfig();
        const result = resolveWipeDataOptions({ dataDir: '/custom' }, config);

        expect(result.dataDir).toBe('/custom');
    });

    it('should fall back to config.serve.dataDir for dataDir', () => {
        const config = makeConfig();
        const result = resolveWipeDataOptions({}, config);

        expect(result.dataDir).toBe(config.serve?.dataDir);
    });

    it('should handle --no-color', () => {
        const config = makeConfig();
        const result = resolveWipeDataOptions({ color: false }, config);

        expect(result.noColor).toBe(true);
    });

    it('should set noColor false when color not disabled', () => {
        const config = makeConfig();
        const result = resolveWipeDataOptions({ color: true }, config);

        expect(result.noColor).toBe(false);
    });
});
