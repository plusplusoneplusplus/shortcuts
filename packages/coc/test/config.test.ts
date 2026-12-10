/**
 * Tests for CLI configuration loading, validation, and resolution.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const _realHomedir = os.homedir;
vi.mock('os', async (importOriginal) => {
    const actual = await importOriginal<typeof os>();
    return { ...actual, homedir: vi.fn(actual.homedir) };
});

import {
    CONFIG_FILE_NAME,
    COC_DIR,
    DEFAULT_CONFIG,
    CONFIG_SOURCE_KEYS,
    getConfigFilePath,
    loadConfigFile,
    resolveConfig,
    mergeConfig,
    getResolvedConfigWithSource,
    getDefaultValues,
    writeConfigFile,
    resolveLoggingConfig,
    createProcessStore,
} from '../src/config';
import { SqliteProcessStore } from '@plusplusoneplusplus/forge';
import type { CLIConfig, ResolvedCLIConfig, ConfigSourceKey } from '../src/config';

describe('Config', () => {
    // ========================================================================
    // Constants
    // ========================================================================

    describe('Constants', () => {
        it('should have correct config file name', () => {
            expect(CONFIG_FILE_NAME).toBe('config.yaml');
        });

        it('should have correct coc directory name', () => {
            expect(COC_DIR).toBe('.coc');
        });

        it('defaults one-shot calls to HTTP while preserving an explicit SDK choice', () => {
            expect(DEFAULT_CONFIG.copilot.transformTransport).toBe('direct');
            expect(mergeConfig(DEFAULT_CONFIG, {}).copilot.transformTransport).toBe('direct');
            expect(mergeConfig(DEFAULT_CONFIG, { copilot: { transformTransport: 'sdk' } }).copilot.transformTransport).toBe('sdk');
        });

        it('should have correct default config', () => {
            expect(DEFAULT_CONFIG.parallel).toBe(5);
            expect(DEFAULT_CONFIG.output).toBe('table');
            expect(DEFAULT_CONFIG.approvePermissions).toBe(false);
            expect(DEFAULT_CONFIG.persist).toBe(true);
            expect(DEFAULT_CONFIG.showReportIntent).toBe(false);
            expect(DEFAULT_CONFIG.toolCompactness).toBe(3);
            expect(DEFAULT_CONFIG.model).toBeUndefined();
            expect(DEFAULT_CONFIG.mcpConfig).toBeUndefined();
            expect(DEFAULT_CONFIG.timeout).toBeUndefined();
            expect(DEFAULT_CONFIG.chat).toEqual({
                followUpSuggestions: { enabled: true, count: 3 },
                askUser: { enabled: true },
            });
            expect(DEFAULT_CONFIG.terminal).toEqual({ enabled: true });
            expect(DEFAULT_CONFIG.scratchpad).toEqual({ enabled: true, layout: 'vertical' });
            expect(DEFAULT_CONFIG.workflows).toEqual({ enabled: false });
            expect(DEFAULT_CONFIG.pullRequests.autoClassifyTeam).toBe(false);
            expect(DEFAULT_CONFIG.forEach).toEqual({ enabled: false });
            expect(DEFAULT_CONFIG.mapReduce).toEqual({ enabled: false });
            expect(DEFAULT_CONFIG.browserControl).toEqual({ enabled: false, framesEnabled: true, richPasteEnabled: true, backgroundEnabled: true, navigationApprovalEnabled: true, humanTakeoverEnabled: false, cursorOverlayEnabled: true, demoRecordingEnabled: false, annotationEnabled: true });
            expect(DEFAULT_CONFIG.sentinel).toEqual({ enabled: false });
            expect(DEFAULT_CONFIG.canvasExtensions).toEqual({ enabled: false, singletonPerSession: true });
            expect(DEFAULT_CONFIG.dreams).toEqual({
                enabled: false,
                idleCheckIntervalMs: 300_000,
                minIdleMs: 900_000,
                confidenceThreshold: 0.85,
                maxCandidates: 8,
                conversationLimit: 20,
                timeoutMs: 3_600_000,
            });
            expect(DEFAULT_CONFIG.features.gitCrossCloneCherryPick).toBe(true);
            expect(DEFAULT_CONFIG.features.commitChatLens).toBe(true);
            expect(DEFAULT_CONFIG.features.autoAgentProviderRouting).toBe(false);
            expect(DEFAULT_CONFIG.features.scopeSwitcher).toBe(true);
            expect(DEFAULT_CONFIG.features.pinnedScopes).toBe(true);
            expect(DEFAULT_CONFIG.defaultProvider).toBe('copilot');
            expect(DEFAULT_CONFIG.agentProviderRouting.auto.rules.map(rule => rule.provider)).toEqual(['claude', 'codex', 'copilot']);
            expect(DEFAULT_CONFIG.agentProviderRouting.auto.rules.map(rule => rule.minimumRemainingPercent)).toEqual([33, 33, 10]);
            expect(DEFAULT_CONFIG.agentProviderRouting.auto.rules.map(rule => rule.weeklyGuard.minimumRemainingPercent)).toEqual([33, 33, 10]);
            expect(DEFAULT_CONFIG.agentProviderRouting.auto.fallbackProvider).toBe('copilot');
            expect(DEFAULT_CONFIG.workItems.sync.enabled).toBe(false);
            expect(DEFAULT_CONFIG.effortLevels.enabled).toBe(true);
        });

        it('should default terminal feature to enabled', () => {
            expect(DEFAULT_CONFIG.terminal.enabled).toBe(true);
        });
    });

    // ========================================================================
    // getConfigFilePath
    // ========================================================================

    describe('getConfigFilePath', () => {
        it('should return path in ~/.coc/ directory', () => {
            const result = getConfigFilePath();
            expect(result).toBe(path.join(os.homedir(), '.coc', 'config.yaml'));
        });
    });

    // ========================================================================
    // loadConfigFile
    // ========================================================================

    describe('loadConfigFile', () => {
        let tmpDir: string;

        beforeEach(() => {
            tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-config-'));
        });

        afterEach(() => {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        });

        it('should return undefined for non-existent file', () => {
            const result = loadConfigFile(path.join(tmpDir, 'nonexistent.yaml'));
            expect(result).toBeUndefined();
        });

        it('should load valid YAML config', () => {
            const configPath = path.join(tmpDir, 'config.yaml');
            fs.writeFileSync(configPath, `
model: gpt-4
parallel: 10
output: json
approvePermissions: true
mcpConfig: ~/.copilot/mcp-config.json
timeout: 300
`);
            const result = loadConfigFile(configPath);
            expect(result).toBeDefined();
            expect(result!.model).toBe('gpt-4');
            expect(result!.parallel).toBe(10);
            expect(result!.output).toBe('json');
            expect(result!.approvePermissions).toBe(true);
            expect(result!.mcpConfig).toBe('~/.copilot/mcp-config.json');
            expect(result!.timeout).toBe(300);
        });

        it('should handle partial config', () => {
            const configPath = path.join(tmpDir, 'partial.yaml');
            fs.writeFileSync(configPath, 'model: claude-sonnet\n');
            const result = loadConfigFile(configPath);
            expect(result).toBeDefined();
            expect(result!.model).toBe('claude-sonnet');
            expect(result!.parallel).toBeUndefined();
            expect(result!.output).toBeUndefined();
        });

        it('silently ignores unknown / removed feature flags (backward compat)', () => {
            // A config written before an experimental feature flag was removed may
            // still carry it under features.*. Unknown feature keys must be passed
            // through — loading must not throw, warn, or alter behaviour, and a
            // sibling live flag still resolves normally. This is the
            // mechanism that keeps a legacy single-row-shell feature entry harmless.
            const legacyKey = 'anExperimentalFlagRemovedLater';
            const configPath = path.join(tmpDir, 'legacy-feature-flag.yaml');
            fs.writeFileSync(configPath, [
                'features:',
                '  scopeSwitcher: true',
                `  ${legacyKey}: true`,
            ].join('\n') + '\n');
            const result = loadConfigFile(configPath);
            expect(result).toBeDefined();
            expect(result!.features!.scopeSwitcher).toBe(true);
            expect((result!.features as Record<string, unknown>)[legacyKey]).toBe(true);

            // Fully resolved config keeps the live flag and never tracks the unknown
            // key as a config source.
            const resolved = getResolvedConfigWithSource(configPath);
            expect(resolved.resolved.features.scopeSwitcher).toBe(true);
            expect(Object.keys(resolved.sources)).not.toContain(`features.${legacyKey}`);
        });

        it('loads a config still carrying the removed features.unifiedRightPanel key', () => {
            // The unified right panel became the only right panel, so the flag that
            // used to gate it was deleted rather than migrated. A config written
            // while the flag existed — including one that set it to false — must
            // still load, and must not resurrect the key as a resolved setting.
            const configPath = path.join(tmpDir, 'stale-unified-right-panel.yaml');
            fs.writeFileSync(configPath, [
                'features:',
                '  unifiedRightPanel: false',
                '  gitCrossCloneCherryPick: true',
            ].join('\n') + '\n');

            const result = loadConfigFile(configPath);
            expect(result).toBeDefined();
            expect(result!.features!.gitCrossCloneCherryPick).toBe(true);

            const resolved = getResolvedConfigWithSource(configPath);
            expect(resolved.resolved.features.gitCrossCloneCherryPick).toBe(true);
            expect(resolved.resolved.features).not.toHaveProperty('unifiedRightPanel');
            expect(Object.keys(resolved.sources)).not.toContain('features.unifiedRightPanel');
        });

        it('loads a config still carrying the removed features.panelReopenClosedTab key', () => {
            // Right-panel Ctrl/Cmd+Shift+T reopen is always on; a saved `false`
            // must load without becoming a resolved setting that could gate it.
            const configPath = path.join(tmpDir, 'stale-panel-reopen-closed-tab.yaml');
            fs.writeFileSync(configPath, 'features:\n  panelReopenClosedTab: false\n');

            expect(loadConfigFile(configPath)).toBeDefined();
            const resolved = getResolvedConfigWithSource(configPath);
            expect(resolved.resolved.features).not.toHaveProperty('panelReopenClosedTab');
            expect(Object.keys(resolved.sources)).not.toContain('features.panelReopenClosedTab');
        });

        it('should throw for invalid YAML', () => {
            const configPath = path.join(tmpDir, 'invalid.yaml');
            fs.writeFileSync(configPath, '{{invalid yaml content]]');
            expect(() => loadConfigFile(configPath)).toThrow('Failed to parse');
        });

        it.each([true, false])('rejects duplicate feature keys even when the second value is %s', value => {
            const configPath = path.join(tmpDir, 'duplicate-feature.yaml');
            fs.writeFileSync(configPath, [
                'features:',
                '  diffContentSearch: true',
                `  diffContentSearch: ${value}`,
            ].join('\n'));

            expect(() => loadConfigFile(configPath)).toThrow('duplicated mapping key');
        });

        it('should throw for invalid parallel value (string)', () => {
            const configPath = path.join(tmpDir, 'bad-parallel.yaml');
            fs.writeFileSync(configPath, 'parallel: "not-a-number"\n');
            expect(() => loadConfigFile(configPath)).toThrow('Invalid config file');
        });

        it('should throw for negative parallel value', () => {
            const configPath = path.join(tmpDir, 'negative-parallel.yaml');
            fs.writeFileSync(configPath, 'parallel: -5\n');
            expect(() => loadConfigFile(configPath)).toThrow('Invalid config file');
        });

        it('should throw for invalid output format', () => {
            const configPath = path.join(tmpDir, 'bad-output.yaml');
            fs.writeFileSync(configPath, 'output: xml\n');
            expect(() => loadConfigFile(configPath)).toThrow('Invalid config file');
        });

        it('should accept valid output formats', () => {
            for (const fmt of ['table', 'json', 'csv', 'markdown']) {
                const configPath = path.join(tmpDir, `output-${fmt}.yaml`);
                fs.writeFileSync(configPath, `output: ${fmt}\n`);
                const result = loadConfigFile(configPath);
                expect(result).toBeDefined();
                expect(result!.output).toBe(fmt);
            }
        });

        it('should handle empty file', () => {
            const configPath = path.join(tmpDir, 'empty.yaml');
            fs.writeFileSync(configPath, '');
            const result = loadConfigFile(configPath);
            expect(result).toBeUndefined();
        });

        it('should handle file with only comments', () => {
            const configPath = path.join(tmpDir, 'comments.yaml');
            fs.writeFileSync(configPath, '# This is just a comment\n');
            const result = loadConfigFile(configPath);
            expect(result).toBeUndefined();
        });

        it('should throw for fractional parallel values', () => {
            const configPath = path.join(tmpDir, 'float.yaml');
            fs.writeFileSync(configPath, 'parallel: 7.8\n');
            expect(() => loadConfigFile(configPath)).toThrow('Invalid config file');
        });

        it('should throw for non-boolean approvePermissions', () => {
            const configPath = path.join(tmpDir, 'bad-bool.yaml');
            fs.writeFileSync(configPath, 'approvePermissions: "yes"\n');
            expect(() => loadConfigFile(configPath)).toThrow('Invalid config file');
        });

        it('should throw for negative timeout', () => {
            const configPath = path.join(tmpDir, 'bad-timeout.yaml');
            fs.writeFileSync(configPath, 'timeout: -10\n');
            expect(() => loadConfigFile(configPath)).toThrow('Invalid config file');
        });

        it('should load persist: true', () => {
            const configPath = path.join(tmpDir, 'persist-true.yaml');
            fs.writeFileSync(configPath, 'persist: true\n');
            const result = loadConfigFile(configPath);
            expect(result).toBeDefined();
            expect(result!.persist).toBe(true);
        });

        it('should load persist: false', () => {
            const configPath = path.join(tmpDir, 'persist-false.yaml');
            fs.writeFileSync(configPath, 'persist: false\n');
            const result = loadConfigFile(configPath);
            expect(result).toBeDefined();
            expect(result!.persist).toBe(false);
        });

        it('should throw for non-boolean persist', () => {
            const configPath = path.join(tmpDir, 'bad-persist.yaml');
            fs.writeFileSync(configPath, 'persist: "yes"\n');
            expect(() => loadConfigFile(configPath)).toThrow('Invalid config file');
        });

        it('should bypass fallback and migration when explicit configPath is provided', () => {
            const configPath = path.join(tmpDir, 'custom.yaml');
            fs.writeFileSync(configPath, 'model: custom-model\n');
            const result = loadConfigFile(configPath);
            expect(result).toBeDefined();
            expect(result!.model).toBe('custom-model');
        });

        it('should load store.backend: sqlite', () => {
            const configPath = path.join(tmpDir, 'store-sqlite.yaml');
            fs.writeFileSync(configPath, 'store:\n  backend: sqlite\n');
            const result = loadConfigFile(configPath);
            expect(result).toBeDefined();
            expect(result!.store?.backend).toBe('sqlite');
        });

        it('should load store.backend: file', () => {
            const configPath = path.join(tmpDir, 'store-file.yaml');
            fs.writeFileSync(configPath, 'store:\n  backend: file\n');
            const result = loadConfigFile(configPath);
            expect(result).toBeDefined();
            expect(result!.store?.backend).toBe('file');
        });

        it('should throw for unknown store.backend value', () => {
            const configPath = path.join(tmpDir, 'store-bad.yaml');
            fs.writeFileSync(configPath, 'store:\n  backend: postgres\n');
            expect(() => loadConfigFile(configPath)).toThrow('Invalid config file');
        });

        it('should load the Auto routing feature flag without defaultProvider auto', () => {
            const configPath = path.join(tmpDir, 'auto-provider.yaml');
            fs.writeFileSync(configPath, [
                'features:',
                '  autoAgentProviderRouting: true',
            ].join('\n'));
            const result = loadConfigFile(configPath);
            expect(result?.features?.autoAgentProviderRouting).toBe(true);
            expect(result?.defaultProvider).toBeUndefined();
        });

        it('should reject defaultProvider auto even when auto routing feature flag is enabled', () => {
            const configPath = path.join(tmpDir, 'auto-provider-invalid.yaml');
            fs.writeFileSync(configPath, [
                'features:',
                '  autoAgentProviderRouting: true',
                'defaultProvider: auto',
            ].join('\n'));
            expect(() => loadConfigFile(configPath)).toThrow('Invalid config file');
        });

        it('should reject defaultProvider auto when auto routing feature flag is disabled', () => {
            const configPath = path.join(tmpDir, 'auto-provider-disabled.yaml');
            fs.writeFileSync(configPath, 'defaultProvider: auto\n');
            expect(() => loadConfigFile(configPath)).toThrow('Invalid config file');
        });

        it('should reject invalid auto provider routing threshold values', () => {
            const configPath = path.join(tmpDir, 'bad-auto-provider-routing.yaml');
            fs.writeFileSync(configPath, [
                'agentProviderRouting:',
                '  auto:',
                '    rules:',
                '      - provider: claude',
                '        minimumRemainingPercent: 101',
            ].join('\n'));
            expect(() => loadConfigFile(configPath)).toThrow('Invalid config file');
        });
    });

    // ========================================================================
    // Config location fallback and migration
    // ========================================================================

    describe('Config location fallback and migration', () => {
        let fakeHome: string;

        beforeEach(() => {
            fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-home-'));
            vi.mocked(os.homedir).mockReturnValue(fakeHome);
        });

        afterEach(() => {
            vi.mocked(os.homedir).mockImplementation(_realHomedir);
            fs.rmSync(fakeHome, { recursive: true, force: true });
        });

        it('should load from new location (~/.coc/config.yaml)', () => {
            const cocDir = path.join(fakeHome, '.coc');
            fs.mkdirSync(cocDir, { recursive: true });
            fs.writeFileSync(path.join(cocDir, 'config.yaml'), 'model: new-location\n');

            const result = loadConfigFile();
            expect(result).toBeDefined();
            expect(result!.model).toBe('new-location');
        });

        it('should ignore ~/.coc.yaml (legacy path no longer supported)', () => {
            fs.writeFileSync(path.join(fakeHome, '.coc.yaml'), 'model: legacy-location\n');

            const result = loadConfigFile();
            expect(result).toBeUndefined();
        });

        it('should return undefined when no config exists', () => {
            const result = loadConfigFile();
            expect(result).toBeUndefined();
        });
    });

    // ========================================================================
    // mergeConfig
    // ========================================================================

    describe('mergeConfig', () => {
        it('should return base config when no override', () => {
            const result = mergeConfig(DEFAULT_CONFIG);
            expect(result).toEqual(DEFAULT_CONFIG);
        });

        it('should return base config when override is undefined', () => {
            const result = mergeConfig(DEFAULT_CONFIG, undefined);
            expect(result).toEqual(DEFAULT_CONFIG);
        });

        it('should override specific fields', () => {
            const override: CLIConfig = { model: 'gpt-4', parallel: 10 };
            const result = mergeConfig(DEFAULT_CONFIG, override);
            expect(result.model).toBe('gpt-4');
            expect(result.parallel).toBe(10);
            expect(result.output).toBe('table'); // Default preserved
        });

        it('should override all fields', () => {
            const override: CLIConfig = {
                model: 'claude',
                parallel: 20,
                output: 'json',
                approvePermissions: true,
                mcpConfig: '/path/to/mcp.json',
                timeout: 600,
                persist: false,
            };
            const result = mergeConfig(DEFAULT_CONFIG, override);
            expect(result.model).toBe('claude');
            expect(result.parallel).toBe(20);
            expect(result.output).toBe('json');
            expect(result.approvePermissions).toBe(true);
            expect(result.mcpConfig).toBe('/path/to/mcp.json');
            expect(result.timeout).toBe(600);
            expect(result.persist).toBe(false);
        });

        it('should use Dreams namespace fallback defaults when the base namespace is absent', () => {
            const base = {
                ...DEFAULT_CONFIG,
                dreams: undefined as unknown as ResolvedCLIConfig['dreams'],
            };
            const result = mergeConfig(base, {});

            expect(result.dreams).toEqual({
                enabled: false,
                idleCheckIntervalMs: 300_000,
                minIdleMs: 900_000,
                confidenceThreshold: 0.85,
                maxCandidates: 8,
                conversationLimit: 20,
                timeoutMs: 3_600_000,
            });
        });

        it('should not let undefined override overwrite base', () => {
            const base: ResolvedCLIConfig = {
                model: 'gpt-4',
                parallel: 10,
                output: 'json',
                approvePermissions: true,
                persist: false,
                showReportIntent: true,
                chat: { followUpSuggestions: { enabled: true, count: 3 }, askUser: { enabled: true } },
                terminal: { enabled: false },
                myWork: { enabled: false },
                myLife: { enabled: false },
                scratchpad: { enabled: false, layout: 'vertical' },
                workflows: { enabled: false },
                pullRequests: { enabled: false },
                servers: { enabled: false },
                ralph: { enabled: false },
                store: { backend: 'sqlite' },
            };
            const override: CLIConfig = {};
            const result = mergeConfig(base, override);
            expect(result.model).toBe('gpt-4');
            expect(result.parallel).toBe(10);
            expect(result.persist).toBe(false);
            expect(result.showReportIntent).toBe(true);
        });

        it('should override showReportIntent', () => {
            const override: CLIConfig = { showReportIntent: true };
            const result = mergeConfig(DEFAULT_CONFIG, override);
            expect(result.showReportIntent).toBe(true);
        });

        it('should preserve showReportIntent default when not overridden', () => {
            const override: CLIConfig = { model: 'test' };
            const result = mergeConfig(DEFAULT_CONFIG, override);
            expect(result.showReportIntent).toBe(false);
        });

        it('should override toolCompactness', () => {
            const override: CLIConfig = { toolCompactness: 2 };
            const result = mergeConfig(DEFAULT_CONFIG, override);
            expect(result.toolCompactness).toBe(2);
        });

        it('should preserve toolCompactness default when not overridden', () => {
            const override: CLIConfig = { model: 'test' };
            const result = mergeConfig(DEFAULT_CONFIG, override);
            expect(result.toolCompactness).toBe(3);
        });

        it('should override chat.followUpSuggestions.enabled from file', () => {
            const override: CLIConfig = { chat: { followUpSuggestions: { enabled: false } } };
            const result = mergeConfig(DEFAULT_CONFIG, override);
            expect(result.chat.followUpSuggestions.enabled).toBe(false);
            expect(result.chat.followUpSuggestions.count).toBe(3); // default preserved
        });

        it('should override chat.followUpSuggestions.count from file', () => {
            const override: CLIConfig = { chat: { followUpSuggestions: { count: 5 } } };
            const result = mergeConfig(DEFAULT_CONFIG, override);
            expect(result.chat.followUpSuggestions.count).toBe(5);
            expect(result.chat.followUpSuggestions.enabled).toBe(true); // default preserved
        });

        it('should preserve chat defaults when chat section is absent', () => {
            const override: CLIConfig = { model: 'test' };
            const result = mergeConfig(DEFAULT_CONFIG, override);
            expect(result.chat.followUpSuggestions.enabled).toBe(true);
            expect(result.chat.followUpSuggestions.count).toBe(3);
        });

        it('should merge serve.serverName from override', () => {
            const override: CLIConfig = { serve: { serverName: 'MBP' } };
            const result = mergeConfig(DEFAULT_CONFIG, override);
            expect(result.serve?.serverName).toBe('MBP');
            expect(result.serve?.port).toBe(4000); // default preserved
        });

        it('should leave serve.serverName undefined when not set', () => {
            const override: CLIConfig = { serve: { port: 9000 } };
            const result = mergeConfig(DEFAULT_CONFIG, override);
            expect(result.serve?.serverName).toBeUndefined();
        });

        it('should preserve terminal.enabled default when not overridden', () => {
            const result = mergeConfig(DEFAULT_CONFIG, { model: 'x' });
            expect(result.terminal.enabled).toBe(true);
        });

        it('should override terminal.enabled=true from file', () => {
            const result = mergeConfig(DEFAULT_CONFIG, { terminal: { enabled: true } });
            expect(result.terminal.enabled).toBe(true);
        });

        it('should override terminal.enabled=false from file', () => {
            const result = mergeConfig(DEFAULT_CONFIG, { terminal: { enabled: false } });
            expect(result.terminal.enabled).toBe(false);
        });

        it('should preserve scratchpad.enabled default when not overridden', () => {
            const result = mergeConfig(DEFAULT_CONFIG, { model: 'x' });
            expect(result.scratchpad.enabled).toBe(true);
        });

        it('should override scratchpad.enabled from file', () => {
            const result = mergeConfig(DEFAULT_CONFIG, { scratchpad: { enabled: true } });
            expect(result.scratchpad.enabled).toBe(true);
        });

        it('should preserve scratchpad.layout default when not overridden', () => {
            const result = mergeConfig(DEFAULT_CONFIG, { model: 'x' });
            expect(result.scratchpad.layout).toBe('vertical');
        });

        it('should override scratchpad.layout from file', () => {
            const result = mergeConfig(DEFAULT_CONFIG, { scratchpad: { layout: 'vertical' } });
            expect(result.scratchpad.layout).toBe('vertical');
        });

        it('should merge scratchpad fields independently', () => {
            const result = mergeConfig(DEFAULT_CONFIG, { scratchpad: { enabled: true } });
            expect(result.scratchpad.enabled).toBe(true);
            expect(result.scratchpad.layout).toBe('vertical');
        });

        it('should preserve workflows.enabled default when not overridden', () => {
            const result = mergeConfig(DEFAULT_CONFIG, { model: 'x' });
            expect(result.workflows.enabled).toBe(false);
        });

        it('should preserve provider-scoped model settings', () => {
            const result = mergeConfig(DEFAULT_CONFIG, {
                models: {
                    enabled: ['legacy-model'],
                    reasoningEfforts: { 'legacy-model': 'high' },
                    providers: {
                        copilot: {
                            enabled: ['copilot-model'],
                            reasoningEfforts: { 'copilot-model': 'low' },
                            effortTiers: {
                                high: { model: 'configured-high-model', reasoningEffort: 'xhigh' },
                            },
                        },
                    },
                },
            });

            expect(result.models?.enabled).toEqual(['legacy-model']);
            expect(result.models?.reasoningEfforts).toEqual({ 'legacy-model': 'high' });
            expect(result.models?.providers?.copilot?.enabled).toEqual(['copilot-model']);
            expect(result.models?.providers?.copilot?.reasoningEfforts).toEqual({ 'copilot-model': 'low' });
            expect(result.models?.providers?.copilot?.effortTiers?.high).toEqual({
                model: 'configured-high-model',
                reasoningEffort: 'xhigh',
            });
        });

        it('should override workflows.enabled from file', () => {
            const result = mergeConfig(DEFAULT_CONFIG, { workflows: { enabled: true } });
            expect(result.workflows.enabled).toBe(true);
        });

        it('should preserve servers.enabled default when not overridden', () => {
            const result = mergeConfig(DEFAULT_CONFIG, { model: 'x' });
            expect(result.servers.enabled).toBe(true);
        });

        it('should override servers.enabled from file', () => {
            const result = mergeConfig(DEFAULT_CONFIG, { servers: { enabled: true } });
            expect(result.servers.enabled).toBe(true);
        });

        it('should override store.backend from file', () => {
            const result = mergeConfig(DEFAULT_CONFIG, { store: { backend: 'sqlite' } });
            expect(result.store.backend).toBe('sqlite');
        });

        it('should default store.backend to sqlite when omitted', () => {
            const result = mergeConfig(DEFAULT_CONFIG, { model: 'test' });
            expect(result.store.backend).toBe('sqlite');
        });

        it('should preserve store.backend default when store section is absent', () => {
            const result = mergeConfig(DEFAULT_CONFIG, {});
            expect(result.store.backend).toBe('sqlite');
        });

        it('should default cron.enabled to true', () => {
            const result = mergeConfig(DEFAULT_CONFIG, {});
            expect(result.cron.enabled).toBe(true);
        });

        it('should preserve cron.enabled default when not overridden', () => {
            const result = mergeConfig(DEFAULT_CONFIG, { model: 'x' });
            expect(result.cron.enabled).toBe(true);
        });

        it('should override cron.enabled from file', () => {
            const result = mergeConfig(DEFAULT_CONFIG, { cron: { enabled: true } });
            expect(result.cron.enabled).toBe(true);
        });

        it('should default effortLevels.enabled to true', () => {
            const result = mergeConfig(DEFAULT_CONFIG, {});
            expect(result.effortLevels.enabled).toBe(true);
        });

        it('should allow effortLevels.enabled=false as an explicit opt-out', () => {
            const result = mergeConfig(DEFAULT_CONFIG, { effortLevels: { enabled: false } });
            expect(result.effortLevels.enabled).toBe(false);
        });

        it('should default excalidraw.enabled to false', () => {
            const result = mergeConfig(DEFAULT_CONFIG, {});
            expect(result.excalidraw.enabled).toBe(false);
        });

        it('should override excalidraw.enabled from file', () => {
            const result = mergeConfig(DEFAULT_CONFIG, { excalidraw: { enabled: true } });
            expect(result.excalidraw.enabled).toBe(true);
        });

        it.each([undefined, false, true])('resolves canvasExtensions.enabled (%s)', enabled => {
            const result = mergeConfig(DEFAULT_CONFIG, { canvasExtensions: { enabled } });
            expect(result.canvasExtensions.enabled).toBe(enabled ?? false);
        });

        it('should default canvas.enabled to true', () => {
            const result = mergeConfig(DEFAULT_CONFIG, {});
            expect(result.canvas.enabled).toBe(true);
        });

        it('should override canvas.enabled from file', () => {
            const result = mergeConfig(DEFAULT_CONFIG, { canvas: { enabled: true } });
            expect(result.canvas.enabled).toBe(true);
        });

        it('should default kusto.enabled to false', () => {
            const result = mergeConfig(DEFAULT_CONFIG, {});
            expect(result.kusto.enabled).toBe(false);
        });

        it('should override kusto.enabled from file', () => {
            const result = mergeConfig(DEFAULT_CONFIG, { kusto: { enabled: true } });
            expect(result.kusto.enabled).toBe(true);
        });

        it('should default LLMToolSystemOne.enabled to true', () => {
            expect(mergeConfig(DEFAULT_CONFIG, {}).LLMToolSystemOne.enabled).toBe(true);
            expect(mergeConfig(DEFAULT_CONFIG, { LLMToolSystemOne: {} }).LLMToolSystemOne.enabled).toBe(true);
        });

        it('should honor explicit LLMToolSystemOne.enabled from file', () => {
            expect(mergeConfig(DEFAULT_CONFIG, { LLMToolSystemOne: { enabled: false } }).LLMToolSystemOne.enabled).toBe(false);
            expect(mergeConfig(DEFAULT_CONFIG, { LLMToolSystemOne: { enabled: true } }).LLMToolSystemOne.enabled).toBe(true);
        });

        it('should preserve auto provider routing defaults when not overridden', () => {
            const result = mergeConfig(DEFAULT_CONFIG, {});
            expect(result.features.autoAgentProviderRouting).toBe(false);
            expect(result.defaultProvider).toBe('copilot');
            expect(result.agentProviderRouting.auto.rules.map(rule => rule.provider)).toEqual(['claude', 'codex', 'copilot']);
            expect(result.agentProviderRouting.auto.fallbackProvider).toBe('copilot');
        });

        it('should override auto provider routing config from file', () => {
            const result = mergeConfig(DEFAULT_CONFIG, {
                agentProviderRouting: {
                    auto: {
                        rules: [
                            {
                                provider: 'copilot',
                                enabled: true,
                                minimumRemainingPercent: 5,
                                weeklyGuard: { enabled: false, minimumRemainingPercent: 0 },
                            },
                        ],
                        fallbackProvider: 'copilot',
                    },
                },
            });

            expect(result.agentProviderRouting.auto.rules).toEqual([
                {
                    provider: 'copilot',
                    enabled: true,
                    minimumRemainingPercent: 5,
                    weeklyGuard: { enabled: false, minimumRemainingPercent: 0 },
                },
            ]);
            expect(result.agentProviderRouting.auto.fallbackProvider).toBe('copilot');
        });

        it('should default memory promotion AI normalization to disabled', () => {
            const result = mergeConfig(DEFAULT_CONFIG, {});
            expect(result.memoryPromotion.aiNormalization.enabled).toBe(false);
            expect(result.memoryPromotion.batchSize).toBe(50);
            expect(result.memoryPromotion.aiNormalization.timeoutMs).toBe(60000);
        });

        it('should merge memory promotion AI normalization independently', () => {
            const result = mergeConfig(DEFAULT_CONFIG, {
                memoryPromotion: {
                    aiNormalization: { enabled: true, model: 'gpt-test' },
                },
            });
            expect(result.memoryPromotion.aiNormalization.enabled).toBe(true);
            expect(result.memoryPromotion.aiNormalization.model).toBe('gpt-test');
            expect(result.memoryPromotion.aiNormalization.timeoutMs).toBe(60000);
            expect(result.memoryPromotion.batchSize).toBe(50);
        });
    });

    // ========================================================================
    // resolveConfig
    // ========================================================================

    describe('resolveConfig', () => {
        let tmpDir: string;

        beforeEach(() => {
            tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-resolve-'));
        });

        afterEach(() => {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        });

        it('should return defaults when no config file exists', () => {
            const result = resolveConfig(path.join(tmpDir, 'nonexistent.yaml'));
            expect(result).toEqual(DEFAULT_CONFIG);
        });

        it('should merge config file with defaults', () => {
            const configPath = path.join(tmpDir, 'config.yaml');
            fs.writeFileSync(configPath, 'model: gpt-4\noutput: csv\n');
            const result = resolveConfig(configPath);
            expect(result.model).toBe('gpt-4');
            expect(result.output).toBe('csv');
            expect(result.parallel).toBe(5); // Default
        });

        it('should include store.backend: sqlite by default', () => {
            const result = resolveConfig(path.join(tmpDir, 'nonexistent.yaml'));
            expect(result.store.backend).toBe('sqlite');
        });

        it('should resolve store.backend: sqlite from config file', () => {
            const configPath = path.join(tmpDir, 'config-sqlite.yaml');
            fs.writeFileSync(configPath, 'store:\n  backend: sqlite\n');
            const result = resolveConfig(configPath);
            expect(result.store.backend).toBe('sqlite');
        });

        it('should ignore a configured file backend when resolving settings', () => {
            const configPath = path.join(tmpDir, 'config-file.yaml');
            fs.writeFileSync(configPath, 'store:\n  backend: file\n');
            expect(resolveConfig(configPath).store.backend).toBe('sqlite');
        });
    });

    describe('createProcessStore', () => {
        let tmpDir: string;

        beforeEach(() => {
            tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-native-store-'));
        });

        afterEach(() => {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        });

        it.each([undefined, 'sqlite'] as const)('creates a native SQLite store for %s', (backend) => {
            const store = createProcessStore(tmpDir, backend);
            try {
                expect(store).toBeInstanceOf(SqliteProcessStore);
                expect(fs.existsSync(path.join(tmpDir, 'processes.db'))).toBe(true);
            } finally {
                store.close();
            }
        });

        it('warns and ignores a configured file backend', () => {
            const warning = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
            try {
                const store = createProcessStore(tmpDir, 'file');
                try {
                    expect(store).toBeInstanceOf(SqliteProcessStore);
                    expect(warning).toHaveBeenCalledWith(expect.stringContaining('store.backend: file is unsupported'));
                } finally {
                    store.close();
                }
            } finally {
                warning.mockRestore();
            }
        });
    });

    // ========================================================================
    // getResolvedConfigWithSource
    // ========================================================================

    describe('getResolvedConfigWithSource', () => {
        let tmpDir: string;
        let fakeHome: string;

        beforeEach(() => {
            tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-source-'));
            fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-home-src-'));
            vi.mocked(os.homedir).mockReturnValue(fakeHome);
        });

        afterEach(() => {
            fs.rmSync(tmpDir, { recursive: true, force: true });
            fs.rmSync(fakeHome, { recursive: true, force: true });
        });

        it('should mark all sources as default when no config file exists', () => {
            const result = getResolvedConfigWithSource(path.join(tmpDir, 'nonexistent.yaml'));
            expect(result.resolved.parallel).toBe(DEFAULT_CONFIG.parallel);
            expect(result.resolved.output).toBe(DEFAULT_CONFIG.output);
            expect(result.resolved.approvePermissions).toBe(DEFAULT_CONFIG.approvePermissions);
            expect(result.resolved.persist).toBe(DEFAULT_CONFIG.persist);
            const notDefault = CONFIG_SOURCE_KEYS.filter((key) => result.sources[key] !== 'default');
            expect(notDefault).toEqual([]);
        });

        it.each([
            ['unset', 'features: {}\n', true, true, 'default'],
            ['enabled', 'features:\n  toolScriptingMcp: true\n', true, true, 'file'],
            ['opted out', 'features:\n  toolScriptingMcp: false\n', true, false, 'file'],
            ['parent disabled', 'features:\n  toolScripting: false\n', false, true, 'default'],
        ])('resolves MCP scripting defaults and sources with %s', (_label, yaml, scripting, mcp, source) => {
            const configPath = path.join(tmpDir, CONFIG_FILE_NAME);
            fs.writeFileSync(configPath, yaml);
            const result = getResolvedConfigWithSource(configPath);
            expect(result.resolved.features.toolScripting).toBe(scripting);
            expect(result.resolved.features.toolScriptingMcp).toBe(mcp);
            expect(result.sources['features.toolScriptingMcp']).toBe(source);
            expect(resolveConfig(configPath).features).toMatchObject({
                toolScripting: scripting, toolScriptingMcp: mcp,
            });
        });

        it('should mark overridden top-level fields as file', () => {
            const configPath = path.join(tmpDir, 'config.yaml');
            fs.writeFileSync(configPath, 'model: gpt-4\nparallel: 10\noutput: json\n');
            const result = getResolvedConfigWithSource(configPath);

            expect(result.sources['model']).toBe('file');
            expect(result.sources['parallel']).toBe('file');
            expect(result.sources['output']).toBe('file');
            expect(result.sources['approvePermissions']).toBe('default');
            expect(result.sources['mcpConfig']).toBe('default');
            expect(result.sources['timeout']).toBe('default');
            expect(result.sources['persist']).toBe('default');
        });

        it('should mark overridden serve sub-fields as file', () => {
            const configPath = path.join(tmpDir, 'config.yaml');
            fs.writeFileSync(configPath, 'serve:\n  port: 8080\n  theme: dark\n');
            const result = getResolvedConfigWithSource(configPath);

            expect(result.sources['serve.port']).toBe('file');
            expect(result.sources['serve.theme']).toBe('file');
            expect(result.sources['serve.host']).toBe('default');
            expect(result.sources['serve.dataDir']).toBe('default');
            expect(result.sources['serve.serverName']).toBe('default');
        });

        it('should mark serve.serverName as file when set', () => {
            const configPath = path.join(tmpDir, 'sname.yaml');
            fs.writeFileSync(configPath, 'serve:\n  serverName: MBP\n');
            const result = getResolvedConfigWithSource(configPath);

            expect(result.sources['serve.serverName']).toBe('file');
            expect(result.resolved.serve?.serverName).toBe('MBP');
        });

        it('should report file source for chat.followUpSuggestions.enabled when set', () => {
            const configPath = path.join(tmpDir, 'chat.yaml');
            fs.writeFileSync(configPath, 'chat:\n  followUpSuggestions:\n    enabled: false\n');
            const result = getResolvedConfigWithSource(configPath);

            expect(result.sources['chat.followUpSuggestions.enabled']).toBe('file');
            expect(result.sources['chat.followUpSuggestions.count']).toBe('default');
        });

        it('should report default source for chat.followUpSuggestions.count when not set', () => {
            const configPath = path.join(tmpDir, 'chat-default.yaml');
            fs.writeFileSync(configPath, 'model: test\n');
            const result = getResolvedConfigWithSource(configPath);

            expect(result.sources['chat.followUpSuggestions.enabled']).toBe('default');
            expect(result.sources['chat.followUpSuggestions.count']).toBe('default');
        });

        it('should report file source for terminal.enabled when set', () => {
            const configPath = path.join(tmpDir, 'terminal.yaml');
            fs.writeFileSync(configPath, 'terminal:\n  enabled: true\n');
            const result = getResolvedConfigWithSource(configPath);
            expect(result.resolved.terminal.enabled).toBe(true);
            expect(result.sources['terminal.enabled']).toBe('file');
        });

        it('should report default source for terminal.enabled when not set', () => {
            const configPath = path.join(tmpDir, 'no-terminal.yaml');
            fs.writeFileSync(configPath, 'model: gpt-4\n');
            const result = getResolvedConfigWithSource(configPath);
            expect(result.resolved.terminal.enabled).toBe(true);
            expect(result.sources['terminal.enabled']).toBe('default');
        });

        it('does not resolve the removed Notes and panel-Settings availability keys', () => {
            const configPath = path.join(tmpDir, 'removed-keys.yaml');
            fs.writeFileSync(configPath, 'notes:\n  enabled: false\nfeatures:\n  panelSettings: false\n');
            const result = getResolvedConfigWithSource(configPath);
            expect((result.resolved as unknown as Record<string, unknown>).notes).toBeUndefined();
            expect((result.resolved.features as unknown as Record<string, unknown>).panelSettings).toBeUndefined();
            expect(result.sources['notes.enabled']).toBeUndefined();
            expect(result.sources['features.panelSettings']).toBeUndefined();
            expect(DEFAULT_CONFIG).not.toHaveProperty('notes');
            expect(DEFAULT_CONFIG.features).not.toHaveProperty('panelSettings');
        });

        it('should report file source for workflows.enabled when set', () => {
            const configPath = path.join(tmpDir, 'workflows.yaml');
            fs.writeFileSync(configPath, 'workflows:\n  enabled: true\n');
            const result = getResolvedConfigWithSource(configPath);
            expect(result.resolved.workflows.enabled).toBe(true);
            expect(result.sources['workflows.enabled']).toBe('file');
        });

        it('should report default source for workflows.enabled when not set', () => {
            const configPath = path.join(tmpDir, 'no-workflows.yaml');
            fs.writeFileSync(configPath, 'model: gpt-4\n');
            const result = getResolvedConfigWithSource(configPath);
            expect(result.resolved.workflows.enabled).toBe(false);
            expect(result.sources['workflows.enabled']).toBe('default');
        });

        it('should report file source for servers.enabled when set', () => {
            const configPath = path.join(tmpDir, 'servers.yaml');
            fs.writeFileSync(configPath, 'servers:\n  enabled: true\n');
            const result = getResolvedConfigWithSource(configPath);
            expect(result.resolved.servers.enabled).toBe(true);
            expect(result.sources['servers.enabled']).toBe('file');
        });

        it('should report default source for servers.enabled when not set', () => {
            const configPath = path.join(tmpDir, 'no-servers.yaml');
            fs.writeFileSync(configPath, 'model: gpt-4\n');
            const result = getResolvedConfigWithSource(configPath);
            expect(result.resolved.servers.enabled).toBe(true);
            expect(result.sources['servers.enabled']).toBe('default');
        });

        it('should return resolved config with defaults applied', () => {
            const configPath = path.join(tmpDir, 'config.yaml');
            fs.writeFileSync(configPath, 'model: claude\n');
            const result = getResolvedConfigWithSource(configPath);

            expect(result.resolved.model).toBe('claude');
            expect(result.resolved.parallel).toBe(5);
            expect(result.resolved.output).toBe('table');
            expect(result.resolved.persist).toBe(true);
        });

        it('should return configFilePath matching getConfigFilePath()', () => {
            const result = getResolvedConfigWithSource(path.join(tmpDir, 'nonexistent.yaml'));
            expect(result.configFilePath).toBe(path.join(fakeHome, '.coc', 'config.yaml'));
        });

        it('should handle config with all fields overridden', () => {
            const configPath = path.join(tmpDir, 'full.yaml');
            fs.writeFileSync(configPath, [
                'model: gpt-4',
                'parallel: 20',
                'output: csv',
                'approvePermissions: true',
                'mcpConfig: /tmp/mcp.json',
                'timeout: 600',
                'idleTimeout: 900',
                'persist: false',
                'showReportIntent: true',
                'showPlanDepTab: true',
                'toolCompactness: 1',
                'taskCardDensity: dense',
                'groupSingleLineMessages: false',
                'chat:',
                '  followUpSuggestions:',
                '    enabled: false',
                '    count: 2',
                '  askUser:',
                '    enabled: false',
                '  globalSystemPrompt: Always be concise.',
                'serve:',
                '  port: 9000',
                '  host: 127.0.0.1',
                '  dataDir: /tmp/coc',
                '  theme: light',
                '  serverName: MBP',
                'terminal:',
                '  enabled: true',
                'myWork:',
                '  enabled: true',
                '  todayView: true',
                'myLife:',
                '  enabled: true',
                'scratchpad:',
                '  enabled: true',
                '  layout: vertical',
                'workflows:',
                '  enabled: true',
                'pullRequests:',
                '  enabled: true',
                '  suggestions: true',
                '  autoClassifyTeam: true',
                'servers:',
                '  enabled: true',
                'languageServers:',
                '  maxSessions: 40',
                '  maxSessionsPerWorkspace: 12',
                'ralph:',
                '  enabled: true',
                '  finalCheck:',
                '    maxGapFixLoops: 5',
                'forEach:',
                '  enabled: true',
                'mapReduce:',
                '  enabled: true',
                'sentinel:',
                '  enabled: true',
                'voice:',
                '  enabled: true',
                '  engine: foundry-local',
                '  model: small.en',
                '  whisperPath: /opt/whisper/whisper-cli',
                '  language: de',
                '  foundryModel: whisper-medium',
                'browserControl:',
                '  enabled: true',
                '  framesEnabled: false',
                '  richPasteEnabled: false',
                '  backgroundEnabled: false',
                '  navigationApprovalEnabled: false',
                '  humanTakeoverEnabled: true',
                '  cursorOverlayEnabled: false',
                '  demoRecordingEnabled: true',
                '  annotationEnabled: false',
                'teamsIc3OwnCommands:',
                '  workspaceId: ws-fixture',
                'teamsReactionDelegation:',
                '  workspaceId: ws-fixture',
                '  dispatcherSkill: dispatcher-fixture',
                'teamsRouting:',
                '  workspaceId: ws-fixture',
                'teamsOutboundCompliance:',
                '  prompt: Block secrets in replies.',
                'dangerousCommandGuard:',
                '  enabled: true',
                'vimNavigation:',
                '  enabled: true',
                'cron:',
                '  enabled: true',
                'dreams:',
                '  enabled: true',
                '  provider: codex',
                '  model: gpt-test',
                '  idleCheckIntervalMs: 120000',
                '  minIdleMs: 60000',
                '  confidenceThreshold: 0.9',
                '  maxCandidates: 4',
                '  conversationLimit: 10',
                '  timeoutMs: 45000',
                'mcpOauth:',
                '  enabled: true',
                '  autoRefresh:',
                '    enabled: true',
                'excalidraw:',
                '  enabled: true',
                'canvas:',
                '  enabled: true',
                'canvasExtensions:',
                '  enabled: true',
                '  singletonPerSession: false',
                'kusto:',
                '  enabled: true',
                '  azureCli:',
                '    account: fixture-account',
                '    tenant: 11111111-1111-1111-1111-111111111111',
                '    subscription: 22222222-2222-2222-2222-222222222222',
                'LLMToolSystemOne:',
                '  enabled: true',
                'containerDefaultAgent:',
                '  enabled: true',
                'agentProviderRouting:',
                '  auto:',
                '    rules:',
                '      - provider: claude',
                '        enabled: true',
                '        minimumRemainingPercent: 33',
                '        weeklyGuard:',
                '          enabled: true',
                '          minimumRemainingPercent: 33',
                '      - provider: codex',
                '        enabled: true',
                '        minimumRemainingPercent: 33',
                '        weeklyGuard:',
                '          enabled: true',
                '          minimumRemainingPercent: 33',
                '      - provider: copilot',
                '        enabled: true',
                '        minimumRemainingPercent: 10',
                '        weeklyGuard:',
                '          enabled: true',
                '          minimumRemainingPercent: 10',
                '    fallbackProvider: copilot',
                'codex:',
                '  enabled: true',
                'claude:',
                '  enabled: true',
                'opencode:',
                '  enabled: true',
                'freehand:',
                '  enabled: true',
                'defaultProvider: codex',
                'features:',
                '  arxivPaperIngest: true',
                '  autoMemoryPromotion: true',
                '  botManagedConversations: true',
                '  focusedDiff: true',
                '  chatPad: true',
                '  diffContentSearch: true',
                '  diffEngineToggle: true',
                '  diffFilePicker: false',
                '  gitCrossCloneCherryPick: true',
                '  gitWorktreeExecution: true',
                '  teamsAiAnswerRelay: true',
                '  teamsBridgeObservability: true',
                '  teamsMessageReaction: true',
                '  teamsIc3OwnCommands: true',
                '  teamsReactionDelegation: true',
                '  teamsOutboundCompliance: true',
                '  sentinelDesktopMirror: true',
                '  sentinelPrOutcomeWake: true',
                '  sentinelFollowUpResults: true',
                '  sentinelRemoteResults: true',
                '  sentinelNextSteps: true',
                '  sentinelTargetAutocomplete: true',
                '  sentinelTodoDateTimeTriggers: true',
                '  sentinelResultCards: true',
                '  sentinelTodoCategories: true',
                '  sentinelTodoDependencies: true',
                '  sentinelTodoExternalReferences: true',
                '  sentinelTodoInlineNotes: true',
                '  sentinelTodoJobs: true',
                '  sentinelAdditionalInstructions: true',
                '  sentinelTodoScrubber: true',
                '  toolScripting: true',
                '  toolScriptingMcp: true',
                '  queryPullRequestTool: true',
                '  sessionContextAttachments: true',
                '  commitChatLens: true',
                '  commitChatLensDormantMode: pill',
                '  autoAgentProviderRouting: true',
                '  ralphMultiAgentGrill: true',
                '  repoGroupExclusiveWriter: true',
                '  repoGroupAggregatedChats: true',
                '  nativeCliSessions: true',
                '  quickAskSidenotes: true',
                '  scopeSwitcher: true',
                '  pinnedScopes: true',
                '  schedulesInScheduledSlide: true',
                '  chatFolders: true',
                '  adminMachineSwitch: true',
                '  railManualRefresh: true',
                '  chatHistoryPaging: true',
                '  railStatusActions: true',
                '  schedulerDelayHint: false',
                '  composerWordHint: false',
                '  chatProviderSwitching: true',
                '  sensitiveInput: true',
                '  explorerEditorTabs: false',
                '  explorerDelete: true',
                '  mcpServer: true',
                '  markdownPanelPreview: false',
                '  panelSourceSplit: false',
                '  panelTabReordering: true',
                '  panelTabGroups: false',
                '  binaryFileReveal: true',
                '  fileHistory: true',
                '  fileBlame: true',
                '  browserTabShortcuts: false',
                '  chatScopedBrowserTabs: true',
                '  browserFavorites: true',
                '  browserSearchEngine: bing',
                '  htmlPageTab: false',
                '  chatStyleSelector: true',
                '  defaultChatStyle: direct',
                '  chatStylePrompts:',
                '    human: overridden human prompt',
                'memoryPromotion:',
                '  batchSize: 25',
                '  timeoutMs: 80000',
                '  model: gpt-test',
                '  aiNormalization:',
                '    enabled: true',
                '    timeoutMs: 30000',
                '    model: gpt-normalize',
                'workItems:',
                '  aiAuthoring:',
                '    enabled: true',
                '  hierarchy:',
                '    enabled: true',
                '  sync:',
                '    enabled: true',
                '  workflow:',
                '    enabled: true',
                'effortLevels:',
                '  enabled: true',
                'copilot:',
                '  transformTransport: sdk',
            ].join('\n'));
            const result = getResolvedConfigWithSource(configPath);

            // Report the offending keys by name. A bare per-key assertion says
            // only "expected 'default' to be 'file'", which hides *which*
            // setting drifted; the usual cause is a new config key added to
            // CONFIG_SOURCE_KEYS without a matching line in the YAML above.
            const notFromFile = CONFIG_SOURCE_KEYS.filter((key) => result.sources[key] !== 'file');
            expect(notFromFile).toEqual([]);
            expect(result.resolved.features.diffContentSearch).toBe(true);
            expect(result.resolved.features.chatPad).toBe(true);
            expect(result.resolved.features.diffEngineToggle).toBe(true);
            expect(result.resolved.canvasExtensions).toEqual({ enabled: true, singletonPerSession: false });
            expect(result.resolved.browserControl.enabled).toBe(true);
            // Saved false overrides the default-on frame, rich paste and background flags.
            expect(result.resolved.browserControl.framesEnabled).toBe(false);
            expect(result.resolved.browserControl.richPasteEnabled).toBe(false);
            expect(result.resolved.browserControl.backgroundEnabled).toBe(false);
            expect(result.resolved.features.panelTabGroups).toBe(false);
            expect(result.resolved.features.browserTabShortcuts).toBe(false);
            expect(result.resolved.features.chatScopedBrowserTabs).toBe(true);
            expect(result.resolved.features.browserFavorites).toBe(true);
            expect(result.resolved.features.browserSearchEngine).toBe('bing');
            expect(result.resolved.features.fileHistory).toBe(true);
            expect(result.resolved.features.fileBlame).toBe(true);
            expect(result.resolved.browserControl.navigationApprovalEnabled).toBe(false);
            expect(result.resolved.browserControl.humanTakeoverEnabled).toBe(true);
            expect(result.resolved.browserControl.demoRecordingEnabled).toBe(true);
            expect(result.resolved.browserControl.annotationEnabled).toBe(false);
            expect(result.sources['browserControl.annotationEnabled']).toBe('file');
            expect(result.resolved.features.teamsOutboundCompliance).toBe(true);
            expect(result.resolved.teamsOutboundCompliance.prompt).toBe('Block secrets in replies.');
        });

        describe.each([
            'sentinelNextSteps', 'sentinelAdditionalInstructions', 'sentinelTargetAutocomplete',
            'sentinelTodoCategories', 'sentinelTodoDateTimeTriggers', 'sentinelTodoScrubber', 'sentinelTodoJobs',
            'sentinelTodoDependencies', 'sentinelResultCards', 'sentinelPrOutcomeWake', 'sentinelFollowUpResults', 'sentinelRemoteResults',
            'sentinelTodoExternalReferences', 'sentinelTodoInlineNotes', 'railManualRefresh', 'railStatusActions',
            'explorerDelete', 'panelTabReordering', 'panelTabGroups', 'binaryFileReveal', 'browserTabShortcuts', 'chatScopedBrowserTabs',
            'fileHistory', 'fileBlame', 'browserFavorites', 'mcpServer',
        ] as const)('%s', feature => {
            it.each([undefined, false, true])('resolves its value and source (%s)', value => {
                const configPath = path.join(tmpDir, `${feature}.yaml`);
                fs.writeFileSync(configPath, value === undefined
                    ? 'features: {}\n'
                    : `features:\n  ${feature}: ${value}\n`);

                const result = getResolvedConfigWithSource(configPath);
                expect(result.resolved.features[feature]).toBe(value ?? DEFAULT_CONFIG.features[feature]);
                expect(result.sources[`features.${feature}`]).toBe(value === undefined ? 'default' : 'file');
            });
        });

        it('ignores a persisted panel address bar flag; coc:// pages are always on', () => {
            const configPath = path.join(tmpDir, 'stale-panel-address-bar.yaml');
            const yaml = 'features:\n  panelAddressBar: false\n  fileBlame: true\n';
            fs.writeFileSync(configPath, yaml);

            const result = getResolvedConfigWithSource(configPath);
            expect(result.resolved.features).not.toHaveProperty('panelAddressBar');
            expect(result.sources).not.toHaveProperty('features.panelAddressBar');
            expect(result.resolved.features.fileBlame).toBe(true);
            expect(fs.readFileSync(configPath, 'utf-8')).toBe(yaml);
        });

        it.each([false, true])('ignores persisted panel tab categories and preserves groups (%s)', groups => {
            const configPath = path.join(tmpDir, 'stale-panel-categories.yaml');
            const yaml = `features:\n  panelTabCategories: true\n  panelTabGroups: ${groups}\n`;
            fs.writeFileSync(configPath, yaml);

            const result = getResolvedConfigWithSource(configPath);
            expect(result.resolved.features).not.toHaveProperty('panelTabCategories');
            expect(result.sources).not.toHaveProperty('features.panelTabCategories');
            expect(result.resolved.features.panelTabGroups).toBe(groups);
            expect(result.sources['features.panelTabGroups']).toBe('file');
            expect(fs.readFileSync(configPath, 'utf-8')).toBe(yaml);
        });

        it.each([undefined, false, true])('resolves the desktop mirror flag and its source (%s)', value => {
            const configPath = path.join(tmpDir, 'desktop-mirror.yaml');
            fs.writeFileSync(configPath, value === undefined
                ? 'features: {}\n'
                : `features:\n  sentinelDesktopMirror: ${value}\n`);

            const result = getResolvedConfigWithSource(configPath);
            expect(result.resolved.features.sentinelDesktopMirror).toBe(value ?? false);
            expect(result.sources['features.sentinelDesktopMirror']).toBe(value === undefined ? 'default' : 'file');
        });

        it('reads the language-server session limits from the config file', () => {
            const configPath = path.join(tmpDir, 'language-servers.yaml');
            fs.writeFileSync(configPath, [
                'languageServers:',
                '  maxSessions: 40',
                '  maxSessionsPerWorkspace: 12',
            ].join('\n'));

            const result = getResolvedConfigWithSource(configPath);

            expect(result.resolved.languageServers).toEqual({
                maxSessions: 40,
                maxSessionsPerWorkspace: 12,
            });
            expect(result.sources['languageServers.maxSessions']).toBe('file');
            expect(result.sources['languageServers.maxSessionsPerWorkspace']).toBe('file');
        });

        it('falls back to the default language-server session limits', () => {
            const configPath = path.join(tmpDir, 'no-language-servers.yaml');
            fs.writeFileSync(configPath, 'model: gpt-4\n');

            const result = getResolvedConfigWithSource(configPath);

            expect(result.resolved.languageServers).toEqual({
                maxSessions: 24,
                maxSessionsPerWorkspace: 8,
            });
            expect(result.sources['languageServers.maxSessions']).toBe('default');
            expect(result.sources['languageServers.maxSessionsPerWorkspace']).toBe('default');
        });

        it('snapshots comprehensive resolved config and sources', () => {
            const configPath = path.join(tmpDir, 'comprehensive.yaml');
            fs.writeFileSync(configPath, [
                'model: gpt-4.1',
                'parallel: 12',
                'output: markdown',
                'approvePermissions: true',
                'mcpConfig: ${HOME}/mcp.json',
                'timeout: 450',
                'idleTimeout: 720',
                'persist: false',
                'showReportIntent: true',
                'toolCompactness: 2',
                'taskCardDensity: compact',
                'groupSingleLineMessages: false',
                'chat:',
                '  followUpSuggestions:',
                '    enabled: false',
                '    count: 4',
                '  askUser:',
                '    enabled: true',
                'serve:',
                '  port: 8081',
                '  host: 127.0.0.1',
                '  dataDir: ${HOME}/.coc-test',
                '  theme: dark',
                '  serverName: local-dev',
                'queue:',
                '  historyLimit: 25',
                '  restartPolicy: requeue',
                '  restartPickupDelayMs: 250',
                'models:',
                '  enabled:',
                '    - gpt-4.1',
                '    - claude-sonnet',
                'logging:',
                '  level: debug',
                '  dir: ${HOME}/logs',
                '  pretty: false',
                '  stores:',
                '    coc-service:',
                '      level: info',
                '      file: true',
                'terminal:',
                '  enabled: false',
                'myWork:',
                '  enabled: true',
                '  todayView: true',
                'myLife:',
                '  enabled: true',
                'scratchpad:',
                '  enabled: true',
                '  layout: horizontal',
                'workflows:',
                '  enabled: true',
                'pullRequests:',
                '  enabled: true',
                '  suggestions: true',
                '  autoClassifyTeam: true',
                'servers:',
                '  enabled: true',
                'ralph:',
                '  enabled: true',
                'forEach:',
                '  enabled: false',
                'mapReduce:',
                '  enabled: true',
                'sentinel:',
                '  enabled: true',
                'dangerousCommandGuard:',
                '  enabled: true',
                'vimNavigation:',
                '  enabled: true',
                'cron:',
                '  enabled: true',
                'features:',
                '  autoMemoryPromotion: true',
                '  focusedDiff: true',
                '  gitWorktreeExecution: true',
                '  teamsAiAnswerRelay: true',
                '  teamsBridgeObservability: false',
                '  teamsMessageReaction: true',
                'memoryPromotion:',
                '  batchSize: 10',
                '  timeoutMs: 70000',
                '  model: gpt-memory',
                '  aiNormalization:',
                '    enabled: true',
                '    timeoutMs: 45000',
                '    model: gpt-normalizer',
                'store:',
                '  backend: file',
                'monitoring:',
                '  heapCheck:',
                '    enabled: false',
                '    intervalMs: 45000',
                '    warnThreshold: 65',
                '    criticalThreshold: 90',
                'skills:',
                '  autoUpdate: false',
                '  defaultSkills:',
                '    - rethink',
                '    - terse-replies',
            ].join('\n'));

            const result = getResolvedConfigWithSource(configPath);

            expect({
                resolved: result.resolved,
                sources: result.sources,
            }).toMatchInlineSnapshot(`
              {
                "resolved": {
                  "LLMToolSystemOne": {
                    "enabled": true,
                  },
                  "agentProviderRouting": {
                    "auto": {
                      "fallbackProvider": "copilot",
                      "rules": [
                        {
                          "enabled": true,
                          "minimumRemainingPercent": 33,
                          "provider": "claude",
                          "weeklyGuard": {
                            "enabled": true,
                            "minimumRemainingPercent": 33,
                          },
                        },
                        {
                          "enabled": true,
                          "minimumRemainingPercent": 33,
                          "provider": "codex",
                          "weeklyGuard": {
                            "enabled": true,
                            "minimumRemainingPercent": 33,
                          },
                        },
                        {
                          "enabled": true,
                          "minimumRemainingPercent": 10,
                          "provider": "copilot",
                          "weeklyGuard": {
                            "enabled": true,
                            "minimumRemainingPercent": 10,
                          },
                        },
                      ],
                    },
                  },
                  "approvePermissions": true,
                  "browserControl": {
                    "annotationEnabled": true,
                    "backgroundEnabled": true,
                    "cursorOverlayEnabled": true,
                    "demoRecordingEnabled": false,
                    "enabled": false,
                    "framesEnabled": true,
                    "humanTakeoverEnabled": false,
                    "navigationApprovalEnabled": true,
                    "richPasteEnabled": true,
                  },
                  "canvas": {
                    "enabled": true,
                  },
                  "canvasExtensions": {
                    "enabled": false,
                    "singletonPerSession": true,
                  },
                  "chat": {
                    "askUser": {
                      "enabled": true,
                    },
                    "followUpSuggestions": {
                      "count": 4,
                      "enabled": false,
                    },
                  },
                  "claude": {
                    "enabled": false,
                  },
                  "codex": {
                    "enabled": false,
                  },
                  "containerDefaultAgent": {
                    "enabled": false,
                  },
                  "copilot": {
                    "transformTransport": "direct",
                  },
                  "cron": {
                    "enabled": true,
                  },
                  "dangerousCommandGuard": {
                    "enabled": true,
                  },
                  "defaultProvider": "copilot",
                  "dreams": {
                    "confidenceThreshold": 0.85,
                    "conversationLimit": 20,
                    "enabled": false,
                    "idleCheckIntervalMs": 300000,
                    "maxCandidates": 8,
                    "minIdleMs": 900000,
                    "timeoutMs": 3600000,
                  },
                  "effortLevels": {
                    "enabled": true,
                  },
                  "excalidraw": {
                    "enabled": false,
                  },
                  "features": {
                    "adminMachineSwitch": true,
                    "arxivPaperIngest": false,
                    "autoAgentProviderRouting": false,
                    "autoMemoryPromotion": true,
                    "binaryFileReveal": true,
                    "botManagedConversations": false,
                    "browserFavorites": false,
                    "browserSearchEngine": "off",
                    "browserTabShortcuts": true,
                    "chatFolders": false,
                    "chatHistoryPaging": true,
                    "chatPad": false,
                    "chatProviderSwitching": false,
                    "chatScopedBrowserTabs": false,
                    "chatStylePrompts": {},
                    "chatStyleSelector": true,
                    "commitChatLens": true,
                    "commitChatLensDormantMode": "ghost",
                    "composerWordHint": true,
                    "defaultChatStyle": "default",
                    "diffContentSearch": false,
                    "diffEngineToggle": false,
                    "diffFilePicker": true,
                    "explorerDelete": true,
                    "explorerEditorTabs": true,
                    "fileBlame": false,
                    "fileHistory": false,
                    "focusedDiff": true,
                    "gitCommitLookup": false,
                    "gitCrossCloneCherryPick": true,
                    "gitWorktreeExecution": true,
                    "htmlPageTab": true,
                    "markdownPanelPreview": true,
                    "mcpServer": false,
                    "nativeCliSessions": false,
                    "panelSourceSplit": true,
                    "panelTabGroups": true,
                    "panelTabReordering": true,
                    "pinnedScopes": true,
                    "queryPullRequestTool": true,
                    "quickAskSidenotes": true,
                    "railManualRefresh": true,
                    "railStatusActions": true,
                    "ralphMultiAgentGrill": false,
                    "repoGroupAggregatedChats": false,
                    "repoGroupExclusiveWriter": false,
                    "schedulerDelayHint": true,
                    "schedulesInScheduledSlide": true,
                    "scopeSwitcher": true,
                    "sensitiveInput": false,
                    "sentinelAdditionalInstructions": true,
                    "sentinelDesktopMirror": false,
                    "sentinelFollowUpResults": true,
                    "sentinelNextSteps": true,
                    "sentinelPrOutcomeWake": true,
                    "sentinelRemoteResults": true,
                    "sentinelResultCards": true,
                    "sentinelTargetAutocomplete": true,
                    "sentinelTodoCategories": true,
                    "sentinelTodoDateTimeTriggers": true,
                    "sentinelTodoDependencies": true,
                    "sentinelTodoExternalReferences": true,
                    "sentinelTodoInlineNotes": true,
                    "sentinelTodoJobs": true,
                    "sentinelTodoScrubber": true,
                    "sessionContextAttachments": true,
                    "teamsAiAnswerRelay": true,
                    "teamsBridgeObservability": false,
                    "teamsIc3OwnCommands": false,
                    "teamsMessageReaction": true,
                    "teamsOutboundCompliance": false,
                    "teamsReactionDelegation": false,
                    "toolScripting": true,
                    "toolScriptingMcp": true,
                  },
                  "forEach": {
                    "enabled": false,
                  },
                  "freehand": {
                    "enabled": false,
                  },
                  "groupSingleLineMessages": false,
                  "idleTimeout": 720,
                  "kusto": {
                    "azureCli": {
                      "account": "",
                      "subscription": "",
                      "tenant": "",
                    },
                    "enabled": false,
                  },
                  "languageServers": {
                    "maxSessions": 24,
                    "maxSessionsPerWorkspace": 8,
                  },
                  "logging": {
                    "dir": "\${HOME}/logs",
                    "level": "debug",
                    "pretty": false,
                    "stores": {
                      "coc-service": {
                        "file": true,
                        "level": "info",
                      },
                    },
                  },
                  "mapReduce": {
                    "enabled": true,
                  },
                  "mcpConfig": "\${HOME}/mcp.json",
                  "mcpOauth": {
                    "autoRefresh": {
                      "enabled": false,
                    },
                    "enabled": false,
                  },
                  "memoryPromotion": {
                    "aiNormalization": {
                      "enabled": true,
                      "model": "gpt-normalizer",
                      "timeoutMs": 45000,
                    },
                    "batchSize": 10,
                    "model": "gpt-memory",
                    "timeoutMs": 70000,
                  },
                  "model": "gpt-4.1",
                  "models": {
                    "enabled": [
                      "gpt-4.1",
                      "claude-sonnet",
                    ],
                  },
                  "monitoring": {
                    "heapCheck": {
                      "criticalThreshold": 90,
                      "enabled": false,
                      "intervalMs": 45000,
                      "warnThreshold": 65,
                    },
                  },
                  "myLife": {
                    "enabled": true,
                  },
                  "myWork": {
                    "enabled": true,
                    "todayView": true,
                  },
                  "opencode": {
                    "enabled": false,
                  },
                  "output": "markdown",
                  "parallel": 12,
                  "persist": false,
                  "pullRequests": {
                    "autoClassifyTeam": true,
                    "enabled": true,
                    "suggestions": true,
                  },
                  "queue": {
                    "historyLimit": 25,
                    "restartPickupDelayMs": 250,
                    "restartPolicy": "requeue",
                  },
                  "ralph": {
                    "enabled": true,
                    "finalCheck": {
                      "maxGapFixLoops": 3,
                    },
                  },
                  "scratchpad": {
                    "enabled": true,
                    "layout": "horizontal",
                  },
                  "sentinel": {
                    "enabled": true,
                  },
                  "serve": {
                    "dataDir": "\${HOME}/.coc-test",
                    "host": "127.0.0.1",
                    "port": 8081,
                    "serverName": "local-dev",
                    "theme": "dark",
                  },
                  "servers": {
                    "enabled": true,
                  },
                  "showPlanDepTab": false,
                  "showReportIntent": true,
                  "skills": {
                    "autoDetectDefaultFolders": true,
                    "autoUpdate": false,
                    "defaultSkills": [
                      "rethink",
                      "terse-replies",
                    ],
                    "globalExtraFolders": [],
                  },
                  "store": {
                    "backend": "sqlite",
                  },
                  "taskCardDensity": "compact",
                  "teamsIc3OwnCommands": {
                    "workspaceId": "",
                  },
                  "teamsOutboundCompliance": {
                    "prompt": "",
                  },
                  "teamsReactionDelegation": {
                    "dispatcherSkill": "",
                    "workspaceId": "",
                  },
                  "teamsRouting": {
                    "workspaceId": "",
                  },
                  "terminal": {
                    "enabled": false,
                  },
                  "timeout": 450,
                  "toolCompactness": 2,
                  "vimNavigation": {
                    "enabled": true,
                  },
                  "voice": {
                    "enabled": false,
                    "engine": "whisper-cpp",
                    "foundryModel": "whisper-tiny",
                    "language": "auto",
                    "model": "base.en",
                    "whisperPath": undefined,
                  },
                  "workItems": {
                    "aiAuthoring": {
                      "enabled": false,
                    },
                    "hierarchy": {
                      "enabled": true,
                    },
                    "sync": {
                      "enabled": false,
                    },
                    "workflow": {
                      "enabled": false,
                    },
                  },
                  "workflows": {
                    "enabled": true,
                  },
                },
                "sources": {
                  "LLMToolSystemOne.enabled": "default",
                  "agentProviderRouting.auto": "default",
                  "approvePermissions": "file",
                  "browserControl.annotationEnabled": "default",
                  "browserControl.backgroundEnabled": "default",
                  "browserControl.cursorOverlayEnabled": "default",
                  "browserControl.demoRecordingEnabled": "default",
                  "browserControl.enabled": "default",
                  "browserControl.framesEnabled": "default",
                  "browserControl.humanTakeoverEnabled": "default",
                  "browserControl.navigationApprovalEnabled": "default",
                  "browserControl.richPasteEnabled": "default",
                  "canvas.enabled": "default",
                  "canvasExtensions.enabled": "default",
                  "canvasExtensions.singletonPerSession": "default",
                  "chat.askUser.enabled": "file",
                  "chat.followUpSuggestions.count": "file",
                  "chat.followUpSuggestions.enabled": "file",
                  "chat.globalSystemPrompt": "default",
                  "claude.enabled": "default",
                  "codex.enabled": "default",
                  "containerDefaultAgent.enabled": "default",
                  "copilot.transformTransport": "default",
                  "cron.enabled": "file",
                  "dangerousCommandGuard.enabled": "file",
                  "defaultProvider": "default",
                  "dreams.confidenceThreshold": "default",
                  "dreams.conversationLimit": "default",
                  "dreams.enabled": "default",
                  "dreams.idleCheckIntervalMs": "default",
                  "dreams.maxCandidates": "default",
                  "dreams.minIdleMs": "default",
                  "dreams.model": "default",
                  "dreams.provider": "default",
                  "dreams.timeoutMs": "default",
                  "effortLevels.enabled": "default",
                  "excalidraw.enabled": "default",
                  "features.adminMachineSwitch": "default",
                  "features.arxivPaperIngest": "default",
                  "features.autoAgentProviderRouting": "default",
                  "features.autoMemoryPromotion": "file",
                  "features.binaryFileReveal": "default",
                  "features.botManagedConversations": "default",
                  "features.browserFavorites": "default",
                  "features.browserSearchEngine": "default",
                  "features.browserTabShortcuts": "default",
                  "features.chatFolders": "default",
                  "features.chatHistoryPaging": "default",
                  "features.chatPad": "default",
                  "features.chatProviderSwitching": "default",
                  "features.chatScopedBrowserTabs": "default",
                  "features.chatStylePrompts": "default",
                  "features.chatStyleSelector": "default",
                  "features.commitChatLens": "default",
                  "features.commitChatLensDormantMode": "default",
                  "features.composerWordHint": "default",
                  "features.defaultChatStyle": "default",
                  "features.diffContentSearch": "default",
                  "features.diffEngineToggle": "default",
                  "features.diffFilePicker": "default",
                  "features.explorerDelete": "default",
                  "features.explorerEditorTabs": "default",
                  "features.fileBlame": "default",
                  "features.fileHistory": "default",
                  "features.focusedDiff": "file",
                  "features.gitCrossCloneCherryPick": "default",
                  "features.gitWorktreeExecution": "file",
                  "features.htmlPageTab": "default",
                  "features.markdownPanelPreview": "default",
                  "features.mcpServer": "default",
                  "features.nativeCliSessions": "default",
                  "features.panelSourceSplit": "default",
                  "features.panelTabGroups": "default",
                  "features.panelTabReordering": "default",
                  "features.pinnedScopes": "default",
                  "features.queryPullRequestTool": "default",
                  "features.quickAskSidenotes": "default",
                  "features.railManualRefresh": "default",
                  "features.railStatusActions": "default",
                  "features.ralphMultiAgentGrill": "default",
                  "features.repoGroupAggregatedChats": "default",
                  "features.repoGroupExclusiveWriter": "default",
                  "features.schedulerDelayHint": "default",
                  "features.schedulesInScheduledSlide": "default",
                  "features.scopeSwitcher": "default",
                  "features.sensitiveInput": "default",
                  "features.sentinelAdditionalInstructions": "default",
                  "features.sentinelDesktopMirror": "default",
                  "features.sentinelFollowUpResults": "default",
                  "features.sentinelNextSteps": "default",
                  "features.sentinelPrOutcomeWake": "default",
                  "features.sentinelRemoteResults": "default",
                  "features.sentinelResultCards": "default",
                  "features.sentinelTargetAutocomplete": "default",
                  "features.sentinelTodoCategories": "default",
                  "features.sentinelTodoDateTimeTriggers": "default",
                  "features.sentinelTodoDependencies": "default",
                  "features.sentinelTodoExternalReferences": "default",
                  "features.sentinelTodoInlineNotes": "default",
                  "features.sentinelTodoJobs": "default",
                  "features.sentinelTodoScrubber": "default",
                  "features.sessionContextAttachments": "default",
                  "features.teamsAiAnswerRelay": "file",
                  "features.teamsBridgeObservability": "file",
                  "features.teamsIc3OwnCommands": "default",
                  "features.teamsMessageReaction": "file",
                  "features.teamsOutboundCompliance": "default",
                  "features.teamsReactionDelegation": "default",
                  "features.toolScripting": "default",
                  "features.toolScriptingMcp": "default",
                  "forEach.enabled": "file",
                  "freehand.enabled": "default",
                  "groupSingleLineMessages": "file",
                  "idleTimeout": "file",
                  "kusto.azureCli.account": "default",
                  "kusto.azureCli.subscription": "default",
                  "kusto.azureCli.tenant": "default",
                  "kusto.enabled": "default",
                  "languageServers.maxSessions": "default",
                  "languageServers.maxSessionsPerWorkspace": "default",
                  "mapReduce.enabled": "file",
                  "mcpConfig": "file",
                  "mcpOauth.autoRefresh.enabled": "default",
                  "mcpOauth.enabled": "default",
                  "memoryPromotion.aiNormalization.enabled": "file",
                  "memoryPromotion.aiNormalization.model": "file",
                  "memoryPromotion.aiNormalization.timeoutMs": "file",
                  "memoryPromotion.batchSize": "file",
                  "memoryPromotion.model": "file",
                  "memoryPromotion.timeoutMs": "file",
                  "model": "file",
                  "myLife.enabled": "file",
                  "myWork.enabled": "file",
                  "myWork.todayView": "file",
                  "opencode.enabled": "default",
                  "output": "file",
                  "parallel": "file",
                  "persist": "file",
                  "pullRequests.autoClassifyTeam": "file",
                  "pullRequests.enabled": "file",
                  "pullRequests.suggestions": "file",
                  "ralph.enabled": "file",
                  "ralph.finalCheck.maxGapFixLoops": "default",
                  "scratchpad.enabled": "file",
                  "scratchpad.layout": "file",
                  "sentinel.enabled": "file",
                  "serve.dataDir": "file",
                  "serve.host": "file",
                  "serve.port": "file",
                  "serve.serverName": "file",
                  "serve.theme": "file",
                  "servers.enabled": "file",
                  "showPlanDepTab": "default",
                  "showReportIntent": "file",
                  "taskCardDensity": "file",
                  "teamsIc3OwnCommands.workspaceId": "default",
                  "teamsOutboundCompliance.prompt": "default",
                  "teamsReactionDelegation.dispatcherSkill": "default",
                  "teamsReactionDelegation.workspaceId": "default",
                  "teamsRouting.workspaceId": "default",
                  "terminal.enabled": "file",
                  "timeout": "file",
                  "toolCompactness": "file",
                  "vimNavigation.enabled": "file",
                  "voice.enabled": "default",
                  "voice.engine": "default",
                  "voice.foundryModel": "default",
                  "voice.language": "default",
                  "voice.model": "default",
                  "voice.whisperPath": "default",
                  "workItems.aiAuthoring.enabled": "default",
                  "workItems.hierarchy.enabled": "default",
                  "workItems.sync.enabled": "default",
                  "workItems.workflow.enabled": "default",
                  "workflows.enabled": "file",
                },
              }
            `);
        });

        it('should include toolCompactness in resolved with file source', () => {
            const configPath = path.join(tmpDir, 'toolcompactness.yaml');
            fs.writeFileSync(configPath, 'toolCompactness: 1\n');
            const result = getResolvedConfigWithSource(configPath);

            expect(result.resolved.toolCompactness).toBe(1);
            expect(result.sources['toolCompactness']).toBe('file');
        });

        it('should report default source for toolCompactness when absent', () => {
            const configPath = path.join(tmpDir, 'no-toolcompactness.yaml');
            fs.writeFileSync(configPath, 'model: test\n');
            const result = getResolvedConfigWithSource(configPath);

            expect(result.resolved.toolCompactness).toBe(3);
            expect(result.sources['toolCompactness']).toBe('default');
        });
    });

    // ========================================================================
    // getDefaultValues
    // ========================================================================

    describe('getDefaultValues', () => {
        it('should return a value for every tracked config source key', () => {
            const defaults = getDefaultValues();
            for (const key of CONFIG_SOURCE_KEYS) {
                expect(key in defaults).toBe(true);
            }
        });

        it('should return correct default for top-level scalar keys', () => {
            const defaults = getDefaultValues();
            expect(defaults['parallel']).toBe(DEFAULT_CONFIG.parallel);
            expect(defaults['output']).toBe(DEFAULT_CONFIG.output);
            expect(defaults['persist']).toBe(DEFAULT_CONFIG.persist);
            expect(defaults['showReportIntent']).toBe(DEFAULT_CONFIG.showReportIntent);
            expect(defaults['toolCompactness']).toBe(DEFAULT_CONFIG.toolCompactness);
            expect(defaults['defaultProvider']).toBe(DEFAULT_CONFIG.defaultProvider);
        });

        it('should return correct default for nested boolean feature flags', () => {
            const defaults = getDefaultValues();
            expect(defaults['terminal.enabled']).toBe(DEFAULT_CONFIG.terminal.enabled);
            expect(defaults['workflows.enabled']).toBe(DEFAULT_CONFIG.workflows.enabled);
            expect(defaults['excalidraw.enabled']).toBe(DEFAULT_CONFIG.excalidraw.enabled);
            expect(defaults['cron.enabled']).toBe(DEFAULT_CONFIG.cron.enabled);
            expect(defaults['dreams.enabled']).toBe(DEFAULT_CONFIG.dreams.enabled);
            expect(defaults['dreams.provider']).toBe(DEFAULT_CONFIG.dreams.provider);
            expect(defaults['dreams.model']).toBe(DEFAULT_CONFIG.dreams.model);
            expect(defaults['dreams.minIdleMs']).toBe(DEFAULT_CONFIG.dreams.minIdleMs);
            expect(defaults['dreams.confidenceThreshold']).toBe(DEFAULT_CONFIG.dreams.confidenceThreshold);
            expect(defaults['dreams.timeoutMs']).toBe(DEFAULT_CONFIG.dreams.timeoutMs);
            expect(defaults['features.focusedDiff']).toBe(DEFAULT_CONFIG.features.focusedDiff);
            expect(defaults['features.gitCrossCloneCherryPick']).toBe(DEFAULT_CONFIG.features.gitCrossCloneCherryPick);
            expect(defaults['pullRequests.autoClassifyTeam']).toBe(DEFAULT_CONFIG.pullRequests.autoClassifyTeam);
            expect(defaults['effortLevels.enabled']).toBe(DEFAULT_CONFIG.effortLevels.enabled);
        });

        it('should return correct default for deeply nested keys', () => {
            const defaults = getDefaultValues();
            expect(defaults['chat.followUpSuggestions.enabled']).toBe(DEFAULT_CONFIG.chat.followUpSuggestions.enabled);
            expect(defaults['chat.followUpSuggestions.count']).toBe(DEFAULT_CONFIG.chat.followUpSuggestions.count);
            expect(defaults['workItems.hierarchy.enabled']).toBe(DEFAULT_CONFIG.workItems.hierarchy.enabled);
        });

        it('should return undefined for keys with undefined defaults', () => {
            const defaults = getDefaultValues();
            expect(defaults['model']).toBe(DEFAULT_CONFIG.model);
            expect(defaults['timeout']).toBe(DEFAULT_CONFIG.timeout);
        });
    });

    // ========================================================================
    // writeConfigFile
    // ========================================================================

    describe('writeConfigFile', () => {
        let tmpDir: string;

        beforeEach(() => {
            tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-write-'));
        });

        afterEach(() => {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        });

        it('should write config as valid YAML that can be read back', () => {
            const configPath = path.join(tmpDir, 'config.yaml');
            const config: CLIConfig = { model: 'gpt-4', parallel: 10, output: 'json' };
            writeConfigFile(configPath, config);

            const loaded = loadConfigFile(configPath);
            expect(loaded).toBeDefined();
            expect(loaded!.model).toBe('gpt-4');
            expect(loaded!.parallel).toBe(10);
            expect(loaded!.output).toBe('json');
        });

        it('should overwrite an existing config file', () => {
            const configPath = path.join(tmpDir, 'config.yaml');
            writeConfigFile(configPath, { model: 'old-model' });
            writeConfigFile(configPath, { model: 'new-model', parallel: 3 });

            const loaded = loadConfigFile(configPath);
            expect(loaded).toBeDefined();
            expect(loaded!.model).toBe('new-model');
            expect(loaded!.parallel).toBe(3);
        });

        it('should create parent directories when missing', () => {
            const configPath = path.join(tmpDir, 'deep', 'nested', 'config.yaml');
            writeConfigFile(configPath, { timeout: 120 });

            expect(fs.existsSync(configPath)).toBe(true);
            const loaded = loadConfigFile(configPath);
            expect(loaded).toBeDefined();
            expect(loaded!.timeout).toBe(120);
        });

        it('should not leave .tmp file after successful write', () => {
            const configPath = path.join(tmpDir, 'config.yaml');
            writeConfigFile(configPath, { model: 'test' });

            expect(fs.existsSync(configPath + '.tmp')).toBe(false);
            expect(fs.existsSync(configPath)).toBe(true);
        });

        it('should handle empty config object', () => {
            const configPath = path.join(tmpDir, 'empty.yaml');
            writeConfigFile(configPath, {});

            expect(fs.existsSync(configPath)).toBe(true);
        });

        it('should persist serve sub-object correctly', () => {
            const configPath = path.join(tmpDir, 'serve.yaml');
            const config: CLIConfig = {
                serve: { port: 9000, host: '0.0.0.0', dataDir: '/tmp/coc', theme: 'dark' },
            };
            writeConfigFile(configPath, config);

            const loaded = loadConfigFile(configPath);
            expect(loaded).toBeDefined();
            expect(loaded!.serve?.port).toBe(9000);
            expect(loaded!.serve?.host).toBe('0.0.0.0');
            expect(loaded!.serve?.dataDir).toBe('/tmp/coc');
            expect(loaded!.serve?.theme).toBe('dark');
        });

        it('should persist serve.serverName correctly', () => {
            const configPath = path.join(tmpDir, 'serve-name.yaml');
            const config: CLIConfig = {
                serve: { serverName: 'MBP' },
            };
            writeConfigFile(configPath, config);

            const loaded = loadConfigFile(configPath);
            expect(loaded).toBeDefined();
            expect(loaded!.serve?.serverName).toBe('MBP');
        });
    });

    // ========================================================================
    // resolveLoggingConfig
    // ========================================================================

    describe('resolveLoggingConfig', () => {
        it('defaults to info level and auto pretty when no overrides', () => {
            const result = resolveLoggingConfig({});
            expect(result.level).toBe('info');
            expect(result.pretty).toBe('auto');
            expect(result.dir).toBeUndefined();
            expect(result.stores).toEqual({});
        });

        it('CLI logLevel overrides file config level', () => {
            const result = resolveLoggingConfig(
                { logLevel: 'warn' },
                { level: 'debug' }
            );
            expect(result.level).toBe('warn');
        });

        it('file config level is used when CLI logLevel is absent', () => {
            const result = resolveLoggingConfig({}, { level: 'debug' });
            expect(result.level).toBe('debug');
        });

        it('verbose: true forces level to debug', () => {
            const result = resolveLoggingConfig({ verbose: true }, { level: 'warn' });
            expect(result.level).toBe('debug');
        });

        it('verbose: true overrides CLI logLevel', () => {
            const result = resolveLoggingConfig({ logLevel: 'error', verbose: true });
            expect(result.level).toBe('debug');
        });

        it('CLI logDir overrides file config dir', () => {
            const result = resolveLoggingConfig(
                { logDir: '/tmp/cli-logs' },
                { dir: '/tmp/file-logs' }
            );
            expect(result.dir).toBe('/tmp/cli-logs');
        });

        it('file config dir is used when CLI logDir is absent', () => {
            const result = resolveLoggingConfig({}, { dir: '/tmp/file-logs' });
            expect(result.dir).toBe('/tmp/file-logs');
        });

        it('file config pretty is used', () => {
            const result = resolveLoggingConfig({}, { pretty: true });
            expect(result.pretty).toBe(true);
        });

        it('file config pretty: false is used', () => {
            const result = resolveLoggingConfig({}, { pretty: false });
            expect(result.pretty).toBe(false);
        });

        it('file config stores are passed through', () => {
            const stores = { 'ai-service': { level: 'debug' as const, file: true } };
            const result = resolveLoggingConfig({}, { stores });
            expect(result.stores).toEqual(stores);
        });

        it('returns empty stores when not configured', () => {
            const result = resolveLoggingConfig({});
            expect(result.stores).toEqual({});
        });

        it('full config: CLI flags take precedence over file', () => {
            const result = resolveLoggingConfig(
                { logLevel: 'trace', logDir: '/cli/logs' },
                { level: 'info', dir: '/file/logs', pretty: false, stores: { 'coc-service': { level: 'warn' } } }
            );
            expect(result.level).toBe('trace');
            expect(result.dir).toBe('/cli/logs');
            expect(result.pretty).toBe(false);  // from file (not overrideable by CLI)
            expect(result.stores?.['coc-service']?.level).toBe('warn');
        });
    });

    // ========================================================================
    // Config file: logging section is parsed and passed through mergeConfig
    // ========================================================================

    describe('logging config file round-trip', () => {
        let tmpDir: string;

        beforeEach(() => {
            tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-logging-'));
        });

        afterEach(() => {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        });

        it('parses logging section from YAML config', () => {
            const configPath = path.join(tmpDir, 'config.yaml');
            fs.writeFileSync(configPath, [
                'logging:',
                '  level: debug',
                '  dir: ~/.coc/logs',
                '  pretty: auto',
                '  stores:',
                '    ai-service:',
                '      level: trace',
                '      file: true',
            ].join('\n'));

            const result = loadConfigFile(configPath);
            expect(result?.logging?.level).toBe('debug');
            expect(result?.logging?.dir).toBe('~/.coc/logs');
            expect(result?.logging?.pretty).toBe('auto');
            expect(result?.logging?.stores?.['ai-service']?.level).toBe('trace');
            expect(result?.logging?.stores?.['ai-service']?.file).toBe(true);
        });

        it('mergeConfig passes logging through to ResolvedCLIConfig', () => {
            const fileConfig: CLIConfig = {
                logging: { level: 'warn', stores: { 'coc-service': { level: 'info' } } },
            };
            const resolved = mergeConfig(DEFAULT_CONFIG, fileConfig);
            expect(resolved.logging?.level).toBe('warn');
            expect(resolved.logging?.stores?.['coc-service']?.level).toBe('info');
        });

        it('resolveConfig includes logging from file', () => {
            const configPath = path.join(tmpDir, 'config.yaml');
            fs.writeFileSync(configPath, 'logging:\n  level: error\n');
            const resolved = resolveConfig(configPath);
            expect(resolved.logging?.level).toBe('error');
        });
    });

    // ========================================================================
    // monitoring.heapCheck config
    // ========================================================================

    describe('monitoring.heapCheck config', () => {
        let tmpDir: string;

        beforeEach(() => {
            tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-config-monitoring-'));
        });

        afterEach(() => {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        });

        it('DEFAULT_CONFIG includes monitoring defaults', () => {
            expect(DEFAULT_CONFIG.monitoring).toEqual({
                heapCheck: {
                    enabled: true,
                    intervalMs: 30000,
                    warnThreshold: 70,
                    criticalThreshold: 85,
                },
            });
        });

        it('mergeConfig uses defaults when no override', () => {
            const resolved = mergeConfig(DEFAULT_CONFIG, {});
            expect(resolved.monitoring.heapCheck.enabled).toBe(true);
            expect(resolved.monitoring.heapCheck.intervalMs).toBe(30000);
        });

        it('mergeConfig overrides individual heapCheck fields', () => {
            const resolved = mergeConfig(DEFAULT_CONFIG, {
                monitoring: { heapCheck: { enabled: false, intervalMs: 60000 } },
            });
            expect(resolved.monitoring.heapCheck.enabled).toBe(false);
            expect(resolved.monitoring.heapCheck.intervalMs).toBe(60000);
            // Non-overridden fields keep defaults
            expect(resolved.monitoring.heapCheck.warnThreshold).toBe(70);
            expect(resolved.monitoring.heapCheck.criticalThreshold).toBe(85);
        });

        it('mergeConfig overrides thresholds', () => {
            const resolved = mergeConfig(DEFAULT_CONFIG, {
                monitoring: { heapCheck: { warnThreshold: 50, criticalThreshold: 75 } },
            });
            expect(resolved.monitoring.heapCheck.warnThreshold).toBe(50);
            expect(resolved.monitoring.heapCheck.criticalThreshold).toBe(75);
        });

        it('resolveConfig includes monitoring from file', () => {
            const configPath = path.join(tmpDir, 'config.yaml');
            fs.writeFileSync(configPath, [
                'monitoring:',
                '  heapCheck:',
                '    enabled: false',
                '    intervalMs: 60000',
            ].join('\n'));
            const resolved = resolveConfig(configPath);
            expect(resolved.monitoring.heapCheck.enabled).toBe(false);
            expect(resolved.monitoring.heapCheck.intervalMs).toBe(60000);
        });
    });
});
