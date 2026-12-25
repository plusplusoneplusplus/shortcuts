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
    DEFAULT_CONFIG,
    CONFIG_SOURCE_KEYS,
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
import type { ConfigSourceKey } from '../src/config';
import type { CLIConfig, ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';

describe('Config', () => {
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
                '  mcpServer: true',
                `  ${legacyKey}: true`,
            ].join('\n') + '\n');
            const result = loadConfigFile(configPath);
            expect(result).toBeDefined();
            expect(result!.features!.mcpServer).toBe(true);
            expect((result!.features as Record<string, unknown>)[legacyKey]).toBe(true);

            // Fully resolved config keeps the live flag and never tracks the unknown
            // key as a config source.
            const resolved = getResolvedConfigWithSource(configPath);
            expect(resolved.resolved.features.mcpServer).toBe(true);
            expect(Object.keys(resolved.sources)).not.toContain(`features.${legacyKey}`);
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
                '  mcpServer: true',
                `  mcpServer: ${value}`,
            ].join('\n'));

            expect(() => loadConfigFile(configPath)).toThrow('duplicated mapping key');
        });

        it('should throw for invalid parallel value (string)', () => {
            const configPath = path.join(tmpDir, 'bad-parallel.yaml');
            fs.writeFileSync(configPath, 'parallel: "not-a-number"\n');
            expect(() => loadConfigFile(configPath)).toThrow('Invalid config file');
        });

        it('should handle empty file', () => {
            const configPath = path.join(tmpDir, 'empty.yaml');
            fs.writeFileSync(configPath, '');
            const result = loadConfigFile(configPath);
            expect(result).toBeUndefined();
        });

        it('ignores retired OpenCode routing entries in existing config files', () => {
            const configPath = path.join(tmpDir, 'retired-opencode.yaml');
            fs.writeFileSync(configPath, [
                'opencode:',
                '  enabled: false',
                'agentProviderRouting:',
                '  auto:',
                '    fallbackProvider: opencode',
                '    rules:',
                '      - provider: opencode',
                '      - provider: claude',
                '        minimumRemainingPercent: 42',
            ].join('\n'));
            const warning = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
            try {
                const config = loadConfigFile(configPath);
                expect(config?.agentProviderRouting?.auto).toEqual({
                    rules: [{ provider: 'claude', minimumRemainingPercent: 42 }],
                });
                expect(warning).toHaveBeenCalledWith(expect.stringContaining('Ignoring removed OpenCode provider routing'));
                const resolved = getResolvedConfigWithSource(configPath).resolved;
                expect(resolved.agentProviderRouting.auto.rules.map(rule => rule.provider)).toEqual(['claude']);
                expect(resolved.agentProviderRouting.auto.fallbackProvider).toBe('copilot');
            } finally {
                warning.mockRestore();
            }
        });

        it('still rejects other invalid providers alongside retired OpenCode rules', () => {
            const configPath = path.join(tmpDir, 'bad-provider-routing.yaml');
            fs.writeFileSync(configPath, [
                'agentProviderRouting:',
                '  auto:',
                '    rules:',
                '      - provider: opencode',
                '      - provider: unknown',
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
    });

    // ========================================================================
    // mergeConfig
    // ========================================================================

    describe('mergeConfig', () => {
        it('should return base config when no override', () => {
            const result = mergeConfig(DEFAULT_CONFIG);
            expect(result).toEqual(DEFAULT_CONFIG);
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
                chat: { followUpSuggestions: { enabled: true, count: 3 }, askUser: { enabled: true } },
                terminal: { enabled: false },
                myWork: { enabled: false },
                ralph: { enabled: false },
                store: { backend: 'sqlite' },
            };
            const override: CLIConfig = {};
            const result = mergeConfig(base, override);
            expect(result.model).toBe('gpt-4');
            expect(result.parallel).toBe(10);
            expect(result.persist).toBe(false);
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

        it('refuses while the chats are in a Postgres database, instead of starting an empty one', () => {
            fs.writeFileSync(path.join(tmpDir, 'chat-database.json'), '{}');
            expect(() => createProcessStore(tmpDir)).toThrow('the chats are in a Postgres database');
            expect(fs.existsSync(path.join(tmpDir, 'processes.db'))).toBe(false);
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
                'toolCompactness: 1',
                'groupSingleLineMessages: false',
                'chat:',
                '  orchestratorAutoCompactTokens: 80000',
                '  orchestratorThreadAutoCompactTokens: 350000',
                '  followUpSuggestions:',
                '    enabled: false',
                '    count: 2',
                '  askUser:',
                '    enabled: false',
                '  threadResultBatching:',
                '    enabled: false',
                '    windowSeconds: 10',
                '    maxWaitSeconds: 60',
                '  usageLimitAutoRetry: false',
                '  restartAutoResume: false',
                '  resolvedThreadArchive:',
                '    enabled: false',
                '    days: 14',
                '  globalSystemPrompt: Always be concise.',
                'serve:',
                '  port: 9000',
                '  host: 127.0.0.1',
                '  dataDir: /tmp/coc',
                '  theme: light',
                '  serverName: MBP',
                '  devTunnelPhonePortEnabled: false',
                '  webSocketOrigins:',
                '    - http://coc.example.test:4000',
                'terminal:',
                '  enabled: true',
                'myWork:',
                '  enabled: true',
                'pullRequests:',
                '  autoRepairProjectThreads: false',
                'sandboxes:',
                '  location: /srv/sandboxes',
                '  hostEnabled: true',
                '  maxSandboxes: 4',
                '  idleDays: 3',
                '  maxPerRepo: 4',
                '  repoLimits: "github.com/acme/big = 1"',
                '  minFreeGb: 2',
                '  maxBusy: 2',
                '  minFreeMemoryGb: 3',
                '  diskWarningsEnabled: false',
                '  diskWarningMinFreeGb: 20',
                '  diskWarningMaxSandboxGb: 40',
                '  prewarm: false',
                '  wslEnabled: true',
                '  wslDistro: Ubuntu',
                'languageServers:',
                '  maxSessions: 40',
                '  maxSessionsPerWorkspace: 12',
                'ralph:',
                '  enabled: true',
                '  finalCheck:',
                '    maxGapFixLoops: 5',
                'sentinel:',
                '  enabled: true',
                'voice:',
                '  enabled: true',
                '  sounds: false',
                '  aiFixes: false',
                '  engine: foundry-local',
                '  model: small.en',
                '  whisperPath: /opt/whisper/whisper-cli',
                '  language: de',
                '  foundryModel: whisper-medium',
                'browserControl:',
                '  enabled: true',
                '  navigationApprovalEnabled: false',
                '  humanTakeoverEnabled: true',
                '  cursorOverlayEnabled: false',
                '  demoRecordingEnabled: true',
                '  serverBrowserEnabled: true',
                '  shareSignInEnabled: true',
                '  appPreviewEnabled: true',
                '  openPagesEnabled: false',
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
                'canvasExtensions:',
                '  enabled: true',
                'plugins:',
                '  enabled: true',
                'kusto:',
                '  enabled: true',
                '  azureCli:',
                '    account: fixture-account',
                '    tenant: 11111111-1111-1111-1111-111111111111',
                '    subscription: 22222222-2222-2222-2222-222222222222',
                'LLMToolSystemOne:',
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
                '  baseUrl: http://127.0.0.1:8080',
                '  enabled: true',
                '  backgroundCompaction: true',
                'claude:',
                '  baseUrl: http://127.0.0.1:8080',
                '  enabled: true',
                'freehand:',
                '  enabled: true',
                'defaultProvider: codex',
                'features:',
                '  botManagedConversations: true',
                '  chatPad: true',
                '  linkedPullRequests: true',
                '  moveThreads: true',
                '  reviewTesting: true',
                '  gitWorktreeExecution: true',
                '  teamsAiAnswerRelay: true',
                '  teamsBridgeObservability: true',
                '  teamsMessageReaction: true',
                '  teamsMessages: false',
                '  teamsIc3OwnCommands: true',
                '  teamsReactionDelegation: true',
                '  teamsOutboundCompliance: true',
                '  sentinelDesktopMirror: true',
                '  sentinelPrOutcomeWake: true',
                '  sentinelFollowUpResults: true',
                '  sentinelRemoteResults: true',
                '  sentinelTodoDateTimeTriggers: true',
                '  sentinelResultCards: true',
                '  sentinelTodoCategories: true',
                '  sentinelTodoDependencies: true',
                '  sentinelTodoExternalReferences: true',
                '  sentinelTodoJobs: true',
                '  sentinelTodoScrubber: true',
                '  autoAgentProviderRouting: true',
                '  repoGroupExclusiveWriter: true',
                '  repoGroupAggregatedChats: true',
                '  projectsShell: true',
                '  sensitiveInput: true',
                '  mcpServer: true',
                '  browserSearchEngine: bing',
                '  defaultChatStyle: direct',
                '  chatStylePrompts:',
                '    human: overridden human prompt',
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
            expect(result.resolved.serve.devTunnelPhonePortEnabled).toBe(false);
            expect(result.resolved.serve.webSocketOrigins).toEqual(['http://coc.example.test:4000']);
            expect(result.resolved.features.chatPad).toBe(true);
            expect(result.resolved.canvasExtensions).toEqual({ enabled: true });
            expect(result.resolved.plugins).toEqual({ enabled: true });
            expect(result.resolved.browserControl.enabled).toBe(true);
            expect(result.resolved.features.browserSearchEngine).toBe('bing');
            expect(result.resolved.browserControl.navigationApprovalEnabled).toBe(false);
            expect(result.resolved.browserControl.humanTakeoverEnabled).toBe(true);
            expect(result.resolved.browserControl.demoRecordingEnabled).toBe(true);
            expect(result.resolved.features.teamsOutboundCompliance).toBe(true);
            expect(result.resolved.teamsOutboundCompliance.prompt).toBe('Block secrets in replies.');
        });

        describe.each(['mcpServer'] as const)('%s', feature => {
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
                'toolCompactness: 2',
                'groupSingleLineMessages: false',
                'chat:',
                '  orchestratorAutoCompactTokens: 80000',
                '  orchestratorThreadAutoCompactTokens: 350000',
                '  followUpSuggestions:',
                '    enabled: false',
                '    count: 4',
                '  askUser:',
                '    enabled: true',
                '  threadResultBatching:',
                '    enabled: false',
                '    windowSeconds: 10',
                '    maxWaitSeconds: 60',
                '  usageLimitAutoRetry: false',
                '  restartAutoResume: false',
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
                '  quotaAutoPause:',
                '    enabled: true',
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
                'pullRequests:',
                '  autoRepairProjectThreads: false',
                'ralph:',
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
                '  gitWorktreeExecution: true',
                '  teamsAiAnswerRelay: true',
                '  teamsBridgeObservability: false',
                '  teamsMessageReaction: true',
                '  teamsMessages: false',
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
                    "appPreviewEnabled": false,
                    "cursorOverlayEnabled": true,
                    "demoRecordingEnabled": false,
                    "enabled": false,
                    "humanTakeoverEnabled": false,
                    "navigationApprovalEnabled": true,
                    "openPagesEnabled": true,
                    "serverBrowserEnabled": false,
                    "shareSignInEnabled": false,
                  },
                  "canvasExtensions": {
                    "enabled": false,
                  },
                  "chat": {
                    "askUser": {
                      "enabled": true,
                    },
                    "followUpSuggestions": {
                      "count": 4,
                      "enabled": false,
                    },
                    "orchestratorAutoCompactTokens": 80000,
                    "orchestratorThreadAutoCompactTokens": 350000,
                    "resolvedThreadArchive": {
                      "days": 30,
                      "enabled": false,
                    },
                    "restartAutoResume": false,
                    "threadResultBatching": {
                      "enabled": false,
                      "maxWaitSeconds": 60,
                      "windowSeconds": 10,
                    },
                    "usageLimitAutoRetry": false,
                  },
                  "claude": {
                    "baseUrl": "",
                    "enabled": false,
                  },
                  "codex": {
                    "backgroundCompaction": false,
                    "baseUrl": "",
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
                  "features": {
                    "autoAgentProviderRouting": false,
                    "botManagedConversations": false,
                    "browserSearchEngine": "off",
                    "chatPad": false,
                    "chatStylePrompts": {},
                    "defaultChatStyle": "default",
                    "gitCommitLookup": false,
                    "gitWorktreeExecution": true,
                    "linkedPullRequests": false,
                    "mcpServer": true,
                    "moveThreads": false,
                    "projectsShell": true,
                    "repoGroupAggregatedChats": false,
                    "repoGroupExclusiveWriter": false,
                    "reviewTesting": false,
                    "sensitiveInput": false,
                    "teamsAiAnswerRelay": true,
                    "teamsBridgeObservability": false,
                    "teamsIc3OwnCommands": false,
                    "teamsMessageReaction": true,
                    "teamsMessages": false,
                    "teamsOutboundCompliance": false,
                    "teamsReactionDelegation": false,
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
                  "mcpConfig": "\${HOME}/mcp.json",
                  "mcpOauth": {
                    "autoRefresh": {
                      "enabled": false,
                    },
                    "enabled": false,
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
                  "myWork": {
                    "enabled": true,
                  },
                  "output": "markdown",
                  "parallel": 12,
                  "persist": false,
                  "plugins": {
                    "enabled": true,
                  },
                  "pullRequests": {
                    "autoRepairProjectThreads": false,
                  },
                  "queue": {
                    "historyLimit": 25,
                    "quotaAutoPause": {
                      "enabled": true,
                    },
                    "restartPickupDelayMs": 250,
                    "restartPolicy": "requeue",
                  },
                  "ralph": {
                    "enabled": true,
                    "finalCheck": {
                      "maxGapFixLoops": 3,
                    },
                  },
                  "sandboxes": {
                    "diskWarningMaxSandboxGb": 30,
                    "diskWarningMinFreeGb": 25,
                    "diskWarningsEnabled": true,
                    "hostEnabled": false,
                    "idleDays": 7,
                    "location": "",
                    "maxBusy": 0,
                    "maxPerRepo": 5,
                    "maxSandboxes": 10,
                    "minFreeGb": 5,
                    "minFreeMemoryGb": 2,
                    "prewarm": true,
                    "repoLimits": "",
                    "wslDistro": "",
                    "wslEnabled": false,
                  },
                  "serve": {
                    "dataDir": "\${HOME}/.coc-test",
                    "devTunnelPhonePortEnabled": true,
                    "host": "127.0.0.1",
                    "port": 8081,
                    "serverName": "local-dev",
                    "theme": "dark",
                    "webSocketOrigins": [],
                  },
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
                    "aiFixes": true,
                    "enabled": false,
                    "engine": "whisper-cpp",
                    "foundryModel": "whisper-tiny",
                    "language": "auto",
                    "model": "base.en",
                    "sounds": true,
                  },
                },
                "sources": {
                  "LLMToolSystemOne.enabled": "default",
                  "agentProviderRouting.auto": "default",
                  "approvePermissions": "file",
                  "browserControl.appPreviewEnabled": "default",
                  "browserControl.cursorOverlayEnabled": "default",
                  "browserControl.demoRecordingEnabled": "default",
                  "browserControl.enabled": "default",
                  "browserControl.humanTakeoverEnabled": "default",
                  "browserControl.navigationApprovalEnabled": "default",
                  "browserControl.openPagesEnabled": "default",
                  "browserControl.serverBrowserEnabled": "default",
                  "browserControl.shareSignInEnabled": "default",
                  "canvasExtensions.enabled": "default",
                  "chat.askUser.enabled": "file",
                  "chat.followUpSuggestions.count": "file",
                  "chat.followUpSuggestions.enabled": "file",
                  "chat.globalSystemPrompt": "default",
                  "chat.orchestratorAutoCompactTokens": "file",
                  "chat.orchestratorThreadAutoCompactTokens": "file",
                  "chat.resolvedThreadArchive.days": "default",
                  "chat.resolvedThreadArchive.enabled": "default",
                  "chat.restartAutoResume": "file",
                  "chat.threadResultBatching.enabled": "file",
                  "chat.threadResultBatching.maxWaitSeconds": "file",
                  "chat.threadResultBatching.windowSeconds": "file",
                  "chat.usageLimitAutoRetry": "file",
                  "claude.baseUrl": "default",
                  "claude.enabled": "default",
                  "codex.backgroundCompaction": "default",
                  "codex.baseUrl": "default",
                  "codex.enabled": "default",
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
                  "features.autoAgentProviderRouting": "default",
                  "features.botManagedConversations": "default",
                  "features.browserSearchEngine": "default",
                  "features.chatPad": "default",
                  "features.chatStylePrompts": "default",
                  "features.defaultChatStyle": "default",
                  "features.gitWorktreeExecution": "file",
                  "features.linkedPullRequests": "default",
                  "features.mcpServer": "default",
                  "features.moveThreads": "default",
                  "features.projectsShell": "default",
                  "features.repoGroupAggregatedChats": "default",
                  "features.repoGroupExclusiveWriter": "default",
                  "features.reviewTesting": "default",
                  "features.sensitiveInput": "default",
                  "features.teamsAiAnswerRelay": "file",
                  "features.teamsBridgeObservability": "file",
                  "features.teamsIc3OwnCommands": "default",
                  "features.teamsMessageReaction": "file",
                  "features.teamsMessages": "file",
                  "features.teamsOutboundCompliance": "default",
                  "features.teamsReactionDelegation": "default",
                  "freehand.enabled": "default",
                  "groupSingleLineMessages": "file",
                  "idleTimeout": "file",
                  "kusto.azureCli.account": "default",
                  "kusto.azureCli.subscription": "default",
                  "kusto.azureCli.tenant": "default",
                  "kusto.enabled": "default",
                  "languageServers.maxSessions": "default",
                  "languageServers.maxSessionsPerWorkspace": "default",
                  "mcpConfig": "file",
                  "mcpOauth.autoRefresh.enabled": "default",
                  "mcpOauth.enabled": "default",
                  "model": "file",
                  "myWork.enabled": "file",
                  "output": "file",
                  "parallel": "file",
                  "persist": "file",
                  "plugins.enabled": "default",
                  "pullRequests.autoRepairProjectThreads": "file",
                  "ralph.enabled": "file",
                  "ralph.finalCheck.maxGapFixLoops": "default",
                  "sandboxes.diskWarningMaxSandboxGb": "default",
                  "sandboxes.diskWarningMinFreeGb": "default",
                  "sandboxes.diskWarningsEnabled": "default",
                  "sandboxes.hostEnabled": "default",
                  "sandboxes.idleDays": "default",
                  "sandboxes.location": "default",
                  "sandboxes.maxBusy": "default",
                  "sandboxes.maxPerRepo": "default",
                  "sandboxes.maxSandboxes": "default",
                  "sandboxes.minFreeGb": "default",
                  "sandboxes.minFreeMemoryGb": "default",
                  "sandboxes.prewarm": "default",
                  "sandboxes.repoLimits": "default",
                  "sandboxes.wslDistro": "default",
                  "sandboxes.wslEnabled": "default",
                  "serve.dataDir": "file",
                  "serve.devTunnelPhonePortEnabled": "default",
                  "serve.host": "file",
                  "serve.port": "file",
                  "serve.serverName": "file",
                  "serve.theme": "file",
                  "serve.webSocketOrigins": "default",
                  "teamsIc3OwnCommands.workspaceId": "default",
                  "teamsOutboundCompliance.prompt": "default",
                  "teamsReactionDelegation.dispatcherSkill": "default",
                  "teamsReactionDelegation.workspaceId": "default",
                  "teamsRouting.workspaceId": "default",
                  "terminal.enabled": "file",
                  "timeout": "file",
                  "toolCompactness": "file",
                  "vimNavigation.enabled": "file",
                  "voice.aiFixes": "default",
                  "voice.enabled": "default",
                  "voice.engine": "default",
                  "voice.foundryModel": "default",
                  "voice.language": "default",
                  "voice.model": "default",
                  "voice.sounds": "default",
                  "voice.whisperPath": "default",
                },
              }
            `);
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

        it('should return correct default for nested boolean feature flags', () => {
            const defaults = getDefaultValues();
            expect(defaults['terminal.enabled']).toBe(DEFAULT_CONFIG.terminal.enabled);
            expect(defaults['cron.enabled']).toBe(DEFAULT_CONFIG.cron.enabled);
            expect(defaults['dreams.enabled']).toBe(DEFAULT_CONFIG.dreams.enabled);
            expect(defaults['dreams.provider']).toBe(DEFAULT_CONFIG.dreams.provider);
            expect(defaults['dreams.model']).toBe(DEFAULT_CONFIG.dreams.model);
            expect(defaults['dreams.minIdleMs']).toBe(DEFAULT_CONFIG.dreams.minIdleMs);
            expect(defaults['dreams.confidenceThreshold']).toBe(DEFAULT_CONFIG.dreams.confidenceThreshold);
            expect(defaults['dreams.timeoutMs']).toBe(DEFAULT_CONFIG.dreams.timeoutMs);
            expect(defaults['effortLevels.enabled']).toBe(DEFAULT_CONFIG.effortLevels.enabled);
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

        it('file config dir is used when CLI logDir is absent', () => {
            const result = resolveLoggingConfig({}, { dir: '/tmp/file-logs' });
            expect(result.dir).toBe('/tmp/file-logs');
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
    });
});
