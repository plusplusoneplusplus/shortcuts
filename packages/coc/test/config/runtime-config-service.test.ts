/**
 * Tests for the central runtime config service that owns config loading,
 * validation, persistence, resolved snapshots, source metadata, and revisioning.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import yaml from 'js-yaml';

import { RuntimeConfigService } from '../../src/config/runtime-config-service';
import type { RuntimeConfigSnapshot } from '../../src/config/runtime-config-service';
import { DEFAULT_CONFIG } from '../../src/config';
import type { CLIConfig } from '../../src/config';
import { buildRuntimeDashboardConfig } from '../../src/server/config/runtime-config-handler';

describe('RuntimeConfigService', () => {
    let tmpDir: string;
    let configPath: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-rtcfg-'));
        configPath = path.join(tmpDir, 'config.yaml');
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function writeConfig(config: CLIConfig): void {
        fs.writeFileSync(configPath, yaml.dump(config, { lineWidth: -1 }), 'utf-8');
    }

    // ── Constructor / Initialization ─────────────────────────────────────

    describe('initialization', () => {
        it('should resolve defaults when no config file exists', () => {
            const svc = new RuntimeConfigService({ configPath });
            expect(svc.config.parallel).toBe(DEFAULT_CONFIG.parallel);
            expect(svc.config.pullRequests.enabled).toBe(true);
            expect(svc.config.pullRequests.autoClassifyTeam).toBe(false);
            expect(svc.config.servers.enabled).toBe(true);
            expect(svc.config.ralph.enabled).toBe(false);
            expect(svc.config.forEach.enabled).toBe(false);
            expect(svc.config.sentinel.enabled).toBe(false);
            expect(svc.config.features.gitCrossCloneCherryPick).toBe(true);
            expect(svc.config.features.commitChatLens).toBe(true);
            expect(svc.config.features.chatStyleSelector).toBe(true);
            expect(svc.config.features).not.toHaveProperty('sentinelTodoLedger');
            expect(svc.config.features.sentinelTodoScrubber).toBe(true);
            expect(svc.config.features.autoAgentProviderRouting).toBe(false);
            expect(svc.config.defaultProvider).toBe('copilot');
            expect(svc.config.agentProviderRouting.auto.rules.map(rule => rule.provider)).toEqual(['claude', 'codex', 'copilot']);
            expect(svc.config.agentProviderRouting.auto.rules.map(rule => rule.minimumRemainingPercent)).toEqual([33, 33, 10]);
            expect(svc.config.agentProviderRouting.auto.rules.map(rule => rule.weeklyGuard.minimumRemainingPercent)).toEqual([33, 33, 10]);
            expect(svc.config.agentProviderRouting.auto.fallbackProvider).toBe('copilot');
            expect(svc.revision).toBe(0);
        });

        it('should load config from file at construction', () => {
            writeConfig({
                parallel: 10,
                ralph: { enabled: true },
                forEach: { enabled: true },
                sentinel: { enabled: true },
                pullRequests: { autoClassifyTeam: true },
            });
            const svc = new RuntimeConfigService({ configPath });
            expect(svc.config.parallel).toBe(10);
            expect(svc.config.ralph.enabled).toBe(true);
            expect(svc.config.forEach.enabled).toBe(true);
            expect(svc.config.sentinel.enabled).toBe(true);
            expect(svc.config.pullRequests.autoClassifyTeam).toBe(true);
            expect(svc.revision).toBe(0);
        });

        it.each([undefined, true, false])('ignores retired ledger value %s from existing config without changing other defaults', value => {
            fs.writeFileSync(configPath, yaml.dump({ features: { sentinelTodoLedger: value, composerWordHint: false } }), 'utf-8');
            const svc = new RuntimeConfigService({ configPath });
            expect(svc.config.features).not.toHaveProperty('sentinelTodoLedger');
            expect(svc.sources).not.toHaveProperty('features.sentinelTodoLedger');
            const flags = buildRuntimeDashboardConfig(svc, 'host', '127.0.0.1').features;
            expect(flags).not.toHaveProperty('sentinelTodoLedgerEnabled');
            expect(flags.sentinelTodoScrubberEnabled).toBe(true);
            expect(flags.sentinelEnabled).toBe(false);
            expect(svc.config.features.composerWordHint).toBe(false);
        });

        it('should track sources correctly', () => {
            writeConfig({ ralph: { enabled: true } });
            const svc = new RuntimeConfigService({ configPath });
            expect(svc.sources['ralph.enabled']).toBe('file');
            expect(svc.sources['forEach.enabled']).toBe('default');
            // parallel is not in file, should be default
            expect(svc.sources['parallel']).toBe('default');
        });

        it('should expose configPath', () => {
            const svc = new RuntimeConfigService({ configPath });
            expect(svc.configPath).toBe(configPath);
        });

        it('should use fileConfig when provided instead of reading from disk', () => {
            // Write a config file with ralph enabled
            writeConfig({ ralph: { enabled: true }, parallel: 99 });
            // But pass fileConfig that disables ralph and sets different parallel
            const svc = new RuntimeConfigService({
                configPath,
                fileConfig: { ralph: { enabled: false }, parallel: 5 },
            });
            // fileConfig should win over file on disk
            expect(svc.config.ralph.enabled).toBe(false);
            expect(svc.config.parallel).toBe(5);
        });

        it('should merge fileConfig with defaults', () => {
            const svc = new RuntimeConfigService({
                fileConfig: { excalidraw: { enabled: true } },
            });
            expect(svc.config.excalidraw.enabled).toBe(true);
            // Other defaults should still be applied
            expect(svc.config.parallel).toBe(DEFAULT_CONFIG.parallel);
        });
    });

    // ── getSnapshot ──────────────────────────────────────────────────────

    describe('getSnapshot', () => {
        it('should return config, sources, and revision', () => {
            const svc = new RuntimeConfigService({ configPath });
            const snap = svc.getSnapshot();
            expect(snap.config).toBeDefined();
            expect(snap.sources).toBeDefined();
            expect(snap.revision).toBe(0);
        });

        it('should return a copy of sources', () => {
            const svc = new RuntimeConfigService({ configPath });
            const snap1 = svc.getSnapshot();
            const snap2 = svc.getSnapshot();
            expect(snap1.sources).not.toBe(snap2.sources);
            expect(snap1.sources).toEqual(snap2.sources);
        });
    });

    // ── refresh ──────────────────────────────────────────────────────────

    describe('refresh', () => {
        it('should re-read config from disk without incrementing revision', () => {
            const svc = new RuntimeConfigService({ configPath });
            expect(svc.config.ralph.enabled).toBe(false);

            // External write
            writeConfig({ ralph: { enabled: true } });
            svc.refresh();

            expect(svc.config.ralph.enabled).toBe(true);
            expect(svc.revision).toBe(0); // revision unchanged
        });
    });

    // ── setRuntimeAddress ────────────────────────────────────────────────

    describe('setRuntimeAddress', () => {
        it('should overlay the live host/port on the snapshot', () => {
            const svc = new RuntimeConfigService({ configPath });
            const before = svc.config.serve?.port;
            expect(before).not.toBe(53271);

            svc.setRuntimeAddress('127.0.0.1', 53271);

            expect(svc.getSnapshot().config.serve?.host).toBe('127.0.0.1');
            expect(svc.getSnapshot().config.serve?.port).toBe(53271);
        });

        it('should tag serve.host/serve.port sources as runtime', () => {
            const svc = new RuntimeConfigService({ configPath });
            svc.setRuntimeAddress('0.0.0.0', 8080);

            expect(svc.sources['serve.host']).toBe('runtime');
            expect(svc.sources['serve.port']).toBe('runtime');
        });

        it('should not persist to disk and should not bump the revision', () => {
            const svc = new RuntimeConfigService({ configPath });
            expect(svc.revision).toBe(0);

            svc.setRuntimeAddress('127.0.0.1', 53271);

            expect(svc.revision).toBe(0);
            // No config file should have been written.
            expect(fs.existsSync(configPath)).toBe(false);
        });

        it('should preserve other serve fields when overlaying the address', () => {
            const svc = new RuntimeConfigService({ configPath });
            const dataDir = svc.config.serve?.dataDir;
            const theme = svc.config.serve?.theme;

            svc.setRuntimeAddress('127.0.0.1', 53271);

            expect(svc.config.serve?.dataDir).toBe(dataDir);
            expect(svc.config.serve?.theme).toBe(theme);
        });
    });

    // ── updateConfig ─────────────────────────────────────────────────────

    describe('updateConfig', () => {
        it('keeps diff content search off by default and persists live updates only on its owning server', async () => {
            const svc = new RuntimeConfigService({ configPath });
            const otherOwner = new RuntimeConfigService({ fileConfig: {} });
            const runtimeFlag = () => buildRuntimeDashboardConfig(svc, 'host', '127.0.0.1').features.diffContentSearchEnabled;
            expect(runtimeFlag()).toBe(false);
            expect(svc.config.features.diffContentSearch).toBe(false);
            expect(svc.sources['features.diffContentSearch']).toBe('default');
            const changed = vi.fn();
            svc.onChange(changed);

            const enabled = await svc.updateConfig({ 'features.diffContentSearch': true });
            expect(enabled.effects).toContainEqual({
                field: 'features.diffContentSearch', runtime: 'live', requiresRestart: false,
            });
            expect(runtimeFlag()).toBe(true);
            expect(changed).toHaveBeenCalledOnce();
            expect(enabled.sources['features.diffContentSearch']).toBe('file');
            expect(new RuntimeConfigService({ configPath }).config.features.diffContentSearch).toBe(true);
            expect(buildRuntimeDashboardConfig(otherOwner, 'other', '127.0.0.1').features.diffContentSearchEnabled).toBe(false);

            await expect(svc.updateConfig({ 'features.diffContentSearch': 'true' })).rejects.toThrow();
            expect(runtimeFlag()).toBe(true);
            await svc.updateConfig({ 'features.diffContentSearch': false });
            expect(runtimeFlag()).toBe(false);
            expect(new RuntimeConfigService({ configPath }).config.features.diffContentSearch).toBe(false);
        });

        it('keeps the diff engine toggle off by default and applies live updates to the dashboard flag', async () => {
            const svc = new RuntimeConfigService({ configPath });
            const runtimeFlag = () => buildRuntimeDashboardConfig(svc, 'host', '127.0.0.1').features.diffEngineToggleEnabled;
            expect(runtimeFlag()).toBe(false);
            expect(svc.config.features.diffEngineToggle).toBe(false);
            expect(svc.sources['features.diffEngineToggle']).toBe('default');

            const enabled = await svc.updateConfig({ 'features.diffEngineToggle': true });
            expect(enabled.effects).toContainEqual({
                field: 'features.diffEngineToggle', runtime: 'live', requiresRestart: false,
            });
            expect(runtimeFlag()).toBe(true);
            expect(new RuntimeConfigService({ configPath }).config.features.diffEngineToggle).toBe(true);
            await expect(svc.updateConfig({ 'features.diffEngineToggle': 'true' })).rejects.toThrow();
            await svc.updateConfig({ 'features.diffEngineToggle': false });
            expect(runtimeFlag()).toBe(false);
        });

        it.each([
            'sentinelNextSteps', 'sentinelTargetAutocomplete', 'sentinelAdditionalInstructions',
            'sentinelTodoDependencies', 'sentinelTodoCategories', 'sentinelTodoDateTimeTriggers',
            'sentinelPrOutcomeWake', 'sentinelFollowUpResults', 'sentinelRemoteResults',
            'sentinelTodoExternalReferences', 'sentinelTodoInlineNotes', 'sentinelTodoScrubber', 'sentinelTodoJobs',
        ] as const)('persists a live %s opt-out only on its owning server', async feature => {
            const svc = new RuntimeConfigService({ configPath });
            const otherOwner = new RuntimeConfigService({ fileConfig: {} });
            const key = `features.${feature}`;
            const flag = `${feature}Enabled` as const;
            const runtimeFlag = () => buildRuntimeDashboardConfig(svc, 'host', '127.0.0.1').features[flag];
            expect(runtimeFlag()).toBe(true);
            expect(svc.sources[key]).toBe('default');
            const changed = vi.fn();
            svc.onChange(changed);

            const disabled = await svc.updateConfig({ [key]: false });
            expect(disabled.effects).toEqual([{ field: key, runtime: 'live', requiresRestart: false }]);
            expect(runtimeFlag()).toBe(false);
            expect(disabled.sources[key]).toBe('file');
            expect(new RuntimeConfigService({ configPath }).config.features[feature]).toBe(false);
            expect(otherOwner.config.features[feature]).toBe(true);
            expect(buildRuntimeDashboardConfig(otherOwner, 'other', '127.0.0.1').features[flag]).toBe(true);
            expect(svc.config.sentinel.enabled).toBe(false);

            // Saving another setting preserves the opted-out value, including on reload.
            await svc.updateConfig({ parallel: 7 });
            expect(runtimeFlag()).toBe(false);
            expect(new RuntimeConfigService({ configPath }).config.features[feature]).toBe(false);
            await svc.updateConfig({ [key]: true });
            expect(runtimeFlag()).toBe(true);
            expect(new RuntimeConfigService({ configPath }).config.features[feature]).toBe(true);
            expect(changed).toHaveBeenCalledTimes(3);
            expect(svc.config.sentinel.enabled).toBe(false);
        });

        it('persists a live chat history paging opt-out and keeps owning-server config isolated', async () => {
            const svc = new RuntimeConfigService({ configPath });
            const otherOwner = new RuntimeConfigService({ fileConfig: {} });
            const runtimeFlag = () => buildRuntimeDashboardConfig(svc, 'host', '127.0.0.1').features.chatHistoryPagingEnabled;
            expect(runtimeFlag()).toBe(true);
            expect(svc.sources['features.chatHistoryPaging']).toBe('default');
            const changed = vi.fn();
            svc.onChange(changed);

            const disabled = await svc.updateConfig({ 'features.chatHistoryPaging': false });
            expect(disabled.effects).toEqual([{
                field: 'features.chatHistoryPaging', runtime: 'live', requiresRestart: false,
            }]);
            expect(runtimeFlag()).toBe(false);
            expect(changed).toHaveBeenCalledOnce();
            expect(svc.revision).toBe(1);
            expect(disabled.sources['features.chatHistoryPaging']).toBe('file');
            expect(new RuntimeConfigService({ configPath }).config.features.chatHistoryPaging).toBe(false);
            expect(buildRuntimeDashboardConfig(otherOwner, 'other-host', '127.0.0.1').features.chatHistoryPagingEnabled).toBe(true);

            const saved = fs.readFileSync(configPath, 'utf-8');
            await expect(svc.updateConfig({ 'features.chatHistoryPaging': 'true' })).rejects.toThrow();
            expect(fs.readFileSync(configPath, 'utf-8')).toBe(saved);
            expect(svc.revision).toBe(1);
            expect(runtimeFlag()).toBe(false);

            await svc.updateConfig({ 'features.chatHistoryPaging': true });
            expect(runtimeFlag()).toBe(true);
            expect(svc.revision).toBe(2);
            expect(changed).toHaveBeenCalledTimes(2);
            expect(new RuntimeConfigService({ configPath }).config.features.chatHistoryPaging).toBe(true);
        });

        it('defaults Teams answer relay on and persists a live opt-out without requiring restart', async () => {
            const svc = new RuntimeConfigService({ configPath });
            const runtimeFlag = () => buildRuntimeDashboardConfig(svc, 'host', '127.0.0.1').features.teamsAiAnswerRelayEnabled;
            expect(runtimeFlag()).toBe(true);
            expect(svc.sources['features.teamsAiAnswerRelay']).toBe('default');
            const changed = vi.fn();
            svc.onChange(changed);
            const disabled = await svc.updateConfig({ 'features.teamsAiAnswerRelay': false });
            expect(disabled.effects).toEqual([{
                field: 'features.teamsAiAnswerRelay', runtime: 'live', requiresRestart: false,
            }]);
            expect(runtimeFlag()).toBe(false);
            expect(changed).toHaveBeenCalledOnce();
            const restored = new RuntimeConfigService({ configPath });
            expect(restored.config.features.teamsAiAnswerRelay).toBe(false);
            expect(restored.sources['features.teamsAiAnswerRelay']).toBe('file');
            await svc.updateConfig({ 'features.teamsAiAnswerRelay': true });
            expect(runtimeFlag()).toBe(true);
        });

        it('defaults the diff file picker on and persists a live explicit opt-out', async () => {
            const svc = new RuntimeConfigService({ configPath });
            const runtimeFlag = () => buildRuntimeDashboardConfig(svc, 'host', '127.0.0.1').features.diffFilePickerEnabled;
            expect(runtimeFlag()).toBe(true);
            expect(svc.sources['features.diffFilePicker']).toBe('default');
            const disabled = await svc.updateConfig({ 'features.diffFilePicker': false });
            expect(disabled.effects).toEqual([{ field: 'features.diffFilePicker', runtime: 'live', requiresRestart: false }]);
            expect(runtimeFlag()).toBe(false);
            const restored = new RuntimeConfigService({ configPath });
            expect(restored.config.features.diffFilePicker).toBe(false);
            expect(restored.sources['features.diffFilePicker']).toBe('file');
            await expect(svc.updateConfig({ 'features.diffFilePicker': 'yes' })).rejects.toThrow();
            await svc.updateConfig({ 'features.diffFilePicker': true });
            expect(runtimeFlag()).toBe(true);
        });

        it('persists the default-off bot identification gate and exposes live owning-server state', async () => {
            const svc = new RuntimeConfigService({ configPath });
            const runtimeFlag = () => buildRuntimeDashboardConfig(svc, 'host', '127.0.0.1').features.botManagedConversationsEnabled;
            expect(runtimeFlag()).toBe(false);
            expect(svc.sources['features.botManagedConversations']).toBe('default');

            const enabled = await svc.updateConfig({ 'features.botManagedConversations': true });
            expect(enabled.effects).toEqual([{
                field: 'features.botManagedConversations', runtime: 'live', requiresRestart: false,
            }]);
            expect(runtimeFlag()).toBe(true);
            expect(enabled.sources['features.botManagedConversations']).toBe('file');
            expect(new RuntimeConfigService({ configPath }).config.features.botManagedConversations).toBe(true);
            expect(new RuntimeConfigService({ fileConfig: {} }).config.features.botManagedConversations).toBe(false);

            const saved = fs.readFileSync(configPath, 'utf-8');
            await expect(svc.updateConfig({ 'features.botManagedConversations': 'yes' })).rejects.toThrow();
            expect(fs.readFileSync(configPath, 'utf-8')).toBe(saved);
            expect(svc.revision).toBe(1);
            expect(runtimeFlag()).toBe(true);

            await svc.updateConfig({ 'features.botManagedConversations': false });
            expect(runtimeFlag()).toBe(false);
            expect(new RuntimeConfigService({ configPath }).config.features.botManagedConversations).toBe(false);
        });

        it('applies Teams message reaction updates to the live runtime snapshot', async () => {
            const svc = new RuntimeConfigService({ configPath });
            const runtimeFlag = () => buildRuntimeDashboardConfig(svc, 'host', '127.0.0.1').features.teamsMessageReactionEnabled;
            expect(runtimeFlag()).toBe(false);

            const enabled = await svc.updateConfig({ 'features.teamsMessageReaction': true });
            expect(enabled.effects).toEqual([{
                field: 'features.teamsMessageReaction', runtime: 'live', requiresRestart: false,
            }]);
            expect(enabled.sources['features.teamsMessageReaction']).toBe('file');
            expect(runtimeFlag()).toBe(true);
            expect(svc.config.features.teamsAiAnswerRelay).toBe(true);
            expect(svc.config.features.teamsBridgeObservability).toBe(false);
            expect((yaml.load(fs.readFileSync(configPath, 'utf-8')) as CLIConfig).features?.teamsMessageReaction).toBe(true);

            await svc.updateConfig({ 'features.teamsMessageReaction': false });
            expect(runtimeFlag()).toBe(false);
            await expect(svc.updateConfig({ 'features.teamsMessageReaction': 'yes' })).rejects.toThrow();
            expect(runtimeFlag()).toBe(false);
        });

        it('should apply valid update and increment revision', async () => {
            const svc = new RuntimeConfigService({ configPath });
            expect(svc.config.ralph.enabled).toBe(false);
            expect(svc.revision).toBe(0);

            const result = await svc.updateConfig({ 'ralph.enabled': true });

            expect(result.config.ralph.enabled).toBe(true);
            expect(result.revision).toBe(1);
            expect(svc.config.ralph.enabled).toBe(true);
            expect(svc.revision).toBe(1);
        });

        it('should update pullRequests.autoClassifyTeam through admin config', async () => {
            const svc = new RuntimeConfigService({ configPath });
            expect(svc.config.pullRequests.autoClassifyTeam).toBe(false);

            const result = await svc.updateConfig({ 'pullRequests.autoClassifyTeam': true });

            expect(result.config.pullRequests.autoClassifyTeam).toBe(true);
            expect(result.sources['pullRequests.autoClassifyTeam']).toBe('file');
            expect(result.effects).toEqual([
                {
                    field: 'pullRequests.autoClassifyTeam',
                    runtime: 'live',
                    requiresRestart: false,
                },
            ]);

            const raw = yaml.load(fs.readFileSync(configPath, 'utf-8')) as CLIConfig;
            expect(raw.pullRequests?.autoClassifyTeam).toBe(true);
        });

        it('should persist changes to disk', async () => {
            const svc = new RuntimeConfigService({ configPath });
            await svc.updateConfig({ 'ralph.enabled': true });

            // Read back from disk independently
            const raw = yaml.load(fs.readFileSync(configPath, 'utf-8')) as CLIConfig;
            expect(raw.ralph?.enabled).toBe(true);
        });

        it('should return effects for changed fields', async () => {
            const svc = new RuntimeConfigService({ configPath });
            const result = await svc.updateConfig({
                'ralph.enabled': true,
                'cron.enabled': true,
                'forEach.enabled': true,
            });

            expect(result.effects).toHaveLength(3);
            const fieldNames = result.effects.map(e => e.field).sort();
            expect(fieldNames).toEqual(['cron.enabled', 'forEach.enabled', 'ralph.enabled']);
        });

        it('should update source metadata after write', async () => {
            const svc = new RuntimeConfigService({ configPath });
            expect(svc.sources['ralph.enabled']).toBe('default');

            await svc.updateConfig({ 'ralph.enabled': true });
            expect(svc.sources['ralph.enabled']).toBe('file');
        });

        it('should reject invalid field values without mutating disk or revision', async () => {
            writeConfig({ parallel: 5 });
            const svc = new RuntimeConfigService({ configPath });

            await expect(
                svc.updateConfig({ 'parallel': -1 }),
            ).rejects.toThrow('parallel must be a number greater than 0');

            expect(svc.revision).toBe(0);

            // Disk should be unchanged
            const raw = yaml.load(fs.readFileSync(configPath, 'utf-8')) as CLIConfig;
            expect(raw.parallel).toBe(5);
        });

        it('should reject patch with no valid editable fields', async () => {
            const svc = new RuntimeConfigService({ configPath });
            await expect(
                svc.updateConfig({ 'nonexistent.field': 42 }),
            ).rejects.toThrow('No valid editable fields');
        });

        it('should reject defaultProvider auto', async () => {
            writeConfig({ parallel: 5 });
            const svc = new RuntimeConfigService({ configPath });

            await expect(
                svc.updateConfig({ defaultProvider: 'auto' }),
            ).rejects.toThrow('defaultProvider must be "copilot", "codex", "claude", "opencode", or "freehand"');

            expect(svc.revision).toBe(0);
            expect(svc.config.defaultProvider).toBe('copilot');

            const raw = yaml.load(fs.readFileSync(configPath, 'utf-8')) as CLIConfig;
            expect(raw.defaultProvider).toBeUndefined();
            expect(raw.features?.autoAgentProviderRouting).toBeUndefined();
        });

        it('should allow enabling Auto routing while keeping defaultProvider concrete', async () => {
            const svc = new RuntimeConfigService({ configPath });

            const result = await svc.updateConfig({
                'features.autoAgentProviderRouting': true,
                defaultProvider: 'claude',
            });

            expect(result.config.features.autoAgentProviderRouting).toBe(true);
            expect(result.config.defaultProvider).toBe('claude');
            expect(result.sources['features.autoAgentProviderRouting']).toBe('file');
            expect(result.sources.defaultProvider).toBe('file');
            expect(result.revision).toBe(1);

            const raw = yaml.load(fs.readFileSync(configPath, 'utf-8')) as CLIConfig;
            expect(raw.features?.autoAgentProviderRouting).toBe(true);
            expect(raw.defaultProvider).toBe('claude');
        });

        it('should handle multiple sequential updates correctly', async () => {
            const svc = new RuntimeConfigService({ configPath });

            await svc.updateConfig({ 'ralph.enabled': true });
            expect(svc.revision).toBe(1);

            await svc.updateConfig({ 'cron.enabled': true });
            expect(svc.revision).toBe(2);

            await svc.updateConfig({ 'forEach.enabled': true });
            expect(svc.revision).toBe(3);

            expect(svc.config.ralph.enabled).toBe(true);
            expect(svc.config.cron.enabled).toBe(true);
            expect(svc.config.forEach.enabled).toBe(true);
        });

        it('should serialize concurrent updates', async () => {
            const svc = new RuntimeConfigService({ configPath });

            // Fire two updates concurrently
            const [r1, r2] = await Promise.all([
                svc.updateConfig({ 'ralph.enabled': true }),
                svc.updateConfig({ 'cron.enabled': true }),
            ]);

            // Both should succeed with sequential revisions
            expect(r1.revision).toBe(1);
            expect(r2.revision).toBe(2);
            expect(svc.revision).toBe(2);
            expect(svc.config.ralph.enabled).toBe(true);
            expect(svc.config.cron.enabled).toBe(true);
        });
    });

    // ── Listeners ────────────────────────────────────────────────────────

    describe('onChange', () => {
        it('should notify listeners on successful update', async () => {
            const svc = new RuntimeConfigService({ configPath });
            const snapshots: RuntimeConfigSnapshot[] = [];

            svc.onChange(snap => snapshots.push(snap));
            await svc.updateConfig({ 'ralph.enabled': true });

            expect(snapshots).toHaveLength(1);
            expect(snapshots[0].config.ralph.enabled).toBe(true);
            expect(snapshots[0].revision).toBe(1);
        });

        it('should not notify listeners on failed update', async () => {
            const svc = new RuntimeConfigService({ configPath });
            const snapshots: RuntimeConfigSnapshot[] = [];

            svc.onChange(snap => snapshots.push(snap));
            await svc.updateConfig({ 'parallel': -1 }).catch(() => {});

            expect(snapshots).toHaveLength(0);
        });

        it('should support unsubscribe', async () => {
            const svc = new RuntimeConfigService({ configPath });
            const snapshots: RuntimeConfigSnapshot[] = [];

            const unsub = svc.onChange(snap => snapshots.push(snap));
            await svc.updateConfig({ 'ralph.enabled': true });
            expect(snapshots).toHaveLength(1);

            unsub();
            await svc.updateConfig({ 'cron.enabled': true });
            expect(snapshots).toHaveLength(1); // not called again
        });

        it('should tolerate listener errors', async () => {
            const svc = new RuntimeConfigService({ configPath });
            const snapshots: RuntimeConfigSnapshot[] = [];

            svc.onChange(() => { throw new Error('boom'); });
            svc.onChange(snap => snapshots.push(snap));

            await svc.updateConfig({ 'ralph.enabled': true });
            expect(snapshots).toHaveLength(1); // second listener still called
        });

        it('should clear all listeners with removeAllListeners', async () => {
            const svc = new RuntimeConfigService({ configPath });
            const snapshots: RuntimeConfigSnapshot[] = [];

            svc.onChange(snap => snapshots.push(snap));
            svc.removeAllListeners();

            await svc.updateConfig({ 'ralph.enabled': true });
            expect(snapshots).toHaveLength(0);
        });
    });

    // ── Config precedence ────────────────────────────────────────────────

    describe('config precedence', () => {
        it('should preserve existing config values when updating unrelated fields', async () => {
            writeConfig({ parallel: 10, ralph: { enabled: true } });
            const svc = new RuntimeConfigService({ configPath });

            await svc.updateConfig({ 'cron.enabled': true });

            // Pre-existing values should be preserved
            expect(svc.config.parallel).toBe(10);
            expect(svc.config.ralph.enabled).toBe(true);
            expect(svc.config.cron.enabled).toBe(true);
        });

        it('should preserve non-admin fields in config file', async () => {
            writeConfig({ model: 'gpt-4o', timeout: 300 });
            const svc = new RuntimeConfigService({ configPath });

            await svc.updateConfig({ 'ralph.enabled': true });

            // Read back from disk — model should still be there
            const raw = yaml.load(fs.readFileSync(configPath, 'utf-8')) as CLIConfig;
            expect(raw.model).toBe('gpt-4o');
            expect(raw.timeout).toBe(300);
        });
    });

    // ── Field runtime classification ─────────────────────────────────────

    describe('field runtime classification', () => {
        it('should return correct runtime classification in effects for live fields', async () => {
            const svc = new RuntimeConfigService({ configPath });
            const result = await svc.updateConfig({ 'ralph.enabled': true });

            const ralphEffect = result.effects.find(e => e.field === 'ralph.enabled');
            expect(ralphEffect).toBeDefined();
            expect(ralphEffect!.runtime).toBe('live');
            expect(ralphEffect!.requiresRestart).toBe(false);
        });

        it('should return restartRequired classification for infrastructure fields', async () => {
            const svc = new RuntimeConfigService({ configPath });
            const result = await svc.updateConfig({ 'cron.enabled': true });

            const cronEffect = result.effects.find(e => e.field === 'cron.enabled');
            expect(cronEffect).toBeDefined();
            expect(cronEffect!.runtime).toBe('restartRequired');
            expect(cronEffect!.requiresRestart).toBe(true);
        });

        it('should return mixed classifications for mixed updates', async () => {
            const svc = new RuntimeConfigService({ configPath });
            const result = await svc.updateConfig({
                'ralph.enabled': true,
                'cron.enabled': true,
                'terminal.enabled': false,
            });

            expect(result.effects).toHaveLength(3);

            const ralph = result.effects.find(e => e.field === 'ralph.enabled')!;
            expect(ralph.runtime).toBe('live');
            expect(ralph.requiresRestart).toBe(false);

            const cron = result.effects.find(e => e.field === 'cron.enabled')!;
            expect(cron.runtime).toBe('restartRequired');
            expect(cron.requiresRestart).toBe(true);

            const terminal = result.effects.find(e => e.field === 'terminal.enabled')!;
            expect(terminal.runtime).toBe('restartRequired');
            expect(terminal.requiresRestart).toBe(true);
        });
    });
});
