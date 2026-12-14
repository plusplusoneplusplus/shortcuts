/**
 * Tests for preferences storage, validation and merge policy, and the
 * live effects SettingService applies when a workspace's preferences change.
 * The SettingService RPC itself is covered by rpc-setting-service.test.ts.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    readPreferences,
    writePreferences,
    readRepoPreferences,
    readGlobalPreferences,
    writeRepoPreferences,
    validatePreferences,
    validatePerRepoPreferences,
    validateGlobalPreferences,
    normalizeGlobalPreferencesForRead,
    resolveDefaultModel,
    readApprovalRequiredLlmTools,
    toApprovalPreferences,
    applyGlobalPreferencesPatch,
    applyRepoPreferencesPatch,
    readPreferencesWithStatus,
    readRepoPreferencesWithStatus,
    PREFERENCES_FILE_NAME,
} from '../../src/server/preferences-handler';
import { getRepoDataPath } from '../../src/server/paths';
import type { PreferencesFile } from '../../src/server/preferences-handler';
import type { PerRepoPreferences } from '../../src/server/preferences/schema';
import { createSettingService } from '../../src/server/rpc/setting-service';
import { create, fromJson, type JsonValue } from '@bufbuild/protobuf';
import { ValueSchema } from '@bufbuild/protobuf/wkt';
import { SettingScopeKind, UpdateSettingsRequestSchema } from '@plusplusoneplusplus/coc-api';
import type { Route } from '../../src/server/types';
import type { SyncEngine } from '../../src/server/sync/sync-engine';
import type { IncomingMessage, ServerResponse } from 'http';

// ============================================================================
// Unit Tests — readPreferences / writePreferences / validatePreferences
// ============================================================================

describe('readPreferences / writePreferences', () => {
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-prefs-unit-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('silently drops saved layout preferences for globals and multiple repos without rewriting files', () => {
        const legacy = { uiLayoutMode: 'dev-workflow' };
        const globalPath = path.join(tmpDir, PREFERENCES_FILE_NAME);
        const globalJson = JSON.stringify({ global: { ...legacy, theme: 'dark' } });
        fs.writeFileSync(globalPath, globalJson);
        expect(readGlobalPreferences(tmpDir)).toMatchObject({ theme: 'dark' });
        expect(readGlobalPreferences(tmpDir)).not.toHaveProperty('uiLayoutMode');
        expect(fs.readFileSync(globalPath, 'utf8')).toBe(globalJson);
        for (const workspaceId of ['repo-a', 'repo-b']) {
            const repoPath = getRepoDataPath(tmpDir, workspaceId, PREFERENCES_FILE_NAME);
            const repoDir = path.dirname(repoPath);
            fs.mkdirSync(repoDir, { recursive: true });
            const repoJson = JSON.stringify({ ...legacy, lastModel: workspaceId });
            fs.writeFileSync(repoPath, repoJson);
            expect(readRepoPreferences(tmpDir, workspaceId)).toEqual({ lastModel: workspaceId });
            expect(fs.readFileSync(repoPath, 'utf8')).toBe(repoJson);
        }
    });

    it('returns empty object when file does not exist', () => {
        const prefs = readPreferences(tmpDir);
        expect(prefs).toEqual({});
    });

    it('round-trips per-repo preferences', () => {
        writeRepoPreferences(tmpDir, 'repo-1', { lastModel: 'claude-sonnet-4.6' });
        const result = readRepoPreferences(tmpDir, 'repo-1');
        expect(result.lastModel).toBe('claude-sonnet-4.6');
    });

    it('persists global diff word wrap while preserving preferences for multiple workspaces', () => {
        writeRepoPreferences(tmpDir, 'repo-a', { lastModel: 'model-a' });
        writeRepoPreferences(tmpDir, 'repo-b', { lastModel: 'model-b' });
        for (const diffWordWrap of [true, false]) {
            const result = applyGlobalPreferencesPatch(readGlobalPreferences(tmpDir), { diffWordWrap });
            writePreferences(tmpDir, { global: result.preferences });
            expect(readGlobalPreferences(tmpDir).diffWordWrap).toBe(diffWordWrap);
            expect(readRepoPreferences(tmpDir, 'repo-a').lastModel).toBe('model-a');
            expect(readRepoPreferences(tmpDir, 'repo-b').lastModel).toBe('model-b');
        }
    });

    it('round-trips global HTML embed preference', () => {
        writePreferences(tmpDir, { global: { htmlEmbed: { enabled: true } } });
        const result = readPreferences(tmpDir);
        expect(result.global?.htmlEmbed).toEqual({ enabled: true });
    });

    it('round-trips AI prompt autocomplete preferences', () => {
        writePreferences(tmpDir, {
            global: {
                promptAutocomplete: {
                    enabled: true,
                    ai: {
                        enabled: true,
                        debounceMs: 500,
                        timeoutMs: 900,
                        maxHistoryItems: 12,
                        maxCompletionChars: 160,
                        includeGlobalHistory: false,
                    },
                },
            },
        });
        const result = readPreferences(tmpDir);
        expect(result.global?.promptAutocomplete).toEqual({
            enabled: true,
            ai: {
                enabled: true,
                debounceMs: 500,
                timeoutMs: 900,
                maxHistoryItems: 12,
                maxCompletionChars: 160,
                includeGlobalHistory: false,
            },
        });
    });

    it('round-trips global preferences', () => {
        const data: PreferencesFile = { global: { theme: 'dark' } };
        writePreferences(tmpDir, data);
        const result = readPreferences(tmpDir);
        expect(result.global?.theme).toBe('dark');
    });

    it('round-trips full PreferencesFile', () => {
        const data: PreferencesFile = {
            global: { theme: 'dark', reposSidebarCollapsed: true },
        };
        writePreferences(tmpDir, data);
        const result = readPreferences(tmpDir);
        expect(result.global?.theme).toBe('dark');
        expect(result.global?.reposSidebarCollapsed).toBe(true);

        writeRepoPreferences(tmpDir, 'repo-1', { lastModel: 'gpt-4', lastDepth: 'deep' });
        const repoResult = readRepoPreferences(tmpDir, 'repo-1');
        expect(repoResult.lastModel).toBe('gpt-4');
        expect(repoResult.lastDepth).toBe('deep');
    });

    it('round-trips hasSeenWelcome', () => {
        writePreferences(tmpDir, { global: { hasSeenWelcome: true } });
        const result = readPreferences(tmpDir);
        expect(result.global?.hasSeenWelcome).toBe(true);
    });

    it('normalizes stale welcome dismissal state when reading global preferences', () => {
        writePreferences(tmpDir, {
            global: {
                hasSeenWelcome: true,
                onboardingProgress: { dismissed: false, hasCompletedTour: false },
            },
        });

        expect(readPreferences(tmpDir).global?.onboardingProgress?.hasCompletedTour).toBe(false);
        expect(readGlobalPreferences(tmpDir).onboardingProgress?.hasCompletedTour).toBe(true);
    });

    it('does not normalize welcome relaunch state before the welcome modal is seen', () => {
        const global = normalizeGlobalPreferencesForRead({
            hasSeenWelcome: false,
            onboardingProgress: { dismissed: false, hasCompletedTour: false },
        });

        expect(global.onboardingProgress?.hasCompletedTour).toBe(false);
    });

    it('round-trips onboardingProgress', () => {
        const progress = { hasUsedChat: true, hasRunWorkflow: false, settingsVisited: false, dismissed: false };
        writePreferences(tmpDir, { global: { onboardingProgress: progress } });
        const result = readPreferences(tmpDir);
        expect(result.global?.onboardingProgress).toEqual(progress);
    });

    it('round-trips dismissedTips', () => {
        writePreferences(tmpDir, { global: { dismissedTips: ['tip-a', 'tip-b'] } });
        const result = readPreferences(tmpDir);
        expect(result.global?.dismissedTips).toEqual(['tip-a', 'tip-b']);
    });

    it('round-trips activityFilters with workspace', () => {
        writePreferences(tmpDir, { global: { activityFilters: { workspace: 'ws-1' } } });
        const result = readPreferences(tmpDir);
        expect(result.global?.activityFilters).toEqual({ workspace: 'ws-1' });
    });

    it('silently drops statusFilter and typeFilter from global activityFilters on round-trip', () => {
        writePreferences(tmpDir, { global: { activityFilters: { statusFilter: 'running', workspace: 'ws-1', typeFilter: 'chat' } } });
        const result = readPreferences(tmpDir);
        expect(result.global?.activityFilters).toEqual({ workspace: 'ws-1' });
    });

    it('round-trips activityFilters with myWorkExcludedTypes', () => {
        writePreferences(tmpDir, { global: { activityFilters: { myWorkExcludedTypes: ['ask', 'run-script'] } } });
        const result = readPreferences(tmpDir);
        expect(result.global?.activityFilters).toEqual({ myWorkExcludedTypes: ['ask', 'run-script'] });
    });

    it('creates data directory if needed', () => {
        const nested = path.join(tmpDir, 'a', 'b');
        writePreferences(nested, { global: { theme: 'auto' } });
        expect(fs.existsSync(path.join(nested, PREFERENCES_FILE_NAME))).toBe(true);
    });

    it('returns empty object when file contains invalid JSON', () => {
        fs.writeFileSync(path.join(tmpDir, PREFERENCES_FILE_NAME), '{{invalid', 'utf-8');
        const prefs = readPreferences(tmpDir);
        expect(prefs).toEqual({});
    });

    it('distinguishes missing global preferences from corrupt global preferences', () => {
        const missing = readPreferencesWithStatus(tmpDir);
        expect(missing.status).toBe('missing');
        expect(missing.value).toEqual({});
        expect(missing.warnings).toEqual([]);

        fs.writeFileSync(path.join(tmpDir, PREFERENCES_FILE_NAME), '{{invalid', 'utf-8');
        const corrupt = readPreferencesWithStatus(tmpDir);
        expect(corrupt.status).toBe('invalid');
        expect(corrupt.value).toEqual({});
        expect(corrupt.warnings[0].filePath).toBe(path.join(tmpDir, PREFERENCES_FILE_NAME));
        expect(readPreferences(tmpDir)).toEqual({});
    });

    it('distinguishes missing repo preferences from corrupt repo preferences', () => {
        const missing = readRepoPreferencesWithStatus(tmpDir, 'repo-1');
        expect(missing.status).toBe('missing');
        expect(missing.value).toEqual({});
        expect(missing.warnings).toEqual([]);

        const repoPrefsPath = path.join(tmpDir, 'repos', 'repo-1', 'preferences.json');
        fs.mkdirSync(path.dirname(repoPrefsPath), { recursive: true });
        fs.writeFileSync(repoPrefsPath, '{{invalid', 'utf-8');
        const corrupt = readRepoPreferencesWithStatus(tmpDir, 'repo-1');
        expect(corrupt.status).toBe('invalid');
        expect(corrupt.value).toEqual({});
        expect(corrupt.warnings[0].filePath).toBe(repoPrefsPath);
        expect(readRepoPreferences(tmpDir, 'repo-1')).toEqual({});
    });

    it('returns empty object when file contains non-object JSON', () => {
        fs.writeFileSync(path.join(tmpDir, PREFERENCES_FILE_NAME), '"hello"', 'utf-8');
        const prefs = readPreferences(tmpDir);
        expect(prefs).toEqual({});
    });

    it('strips unknown keys in repos during read', () => {
        const repoPrefsPath = path.join(tmpDir, 'repos', 'repo-1', 'preferences.json');
        fs.mkdirSync(path.dirname(repoPrefsPath), { recursive: true });
        fs.writeFileSync(
            repoPrefsPath,
            JSON.stringify({ lastModel: 'gpt-5.4', unknownKey: 42 }),
            'utf-8'
        );
        const prefs = readRepoPreferences(tmpDir, 'repo-1');
        expect(prefs).toEqual({ lastModel: 'gpt-5.4' });
        expect((prefs as any)?.unknownKey).toBeUndefined();
    });

    it('drops invalid global HTML embed preference shapes during read', () => {
        fs.writeFileSync(path.join(tmpDir, PREFERENCES_FILE_NAME), JSON.stringify({ global: { htmlEmbed: { enabled: 'yes' } } }), 'utf-8');
        const prefs = readPreferences(tmpDir);
        expect(prefs.global).toBeUndefined();
    });

    it('strips invalid AI prompt autocomplete preference fields during read', () => {
        fs.writeFileSync(
            path.join(tmpDir, PREFERENCES_FILE_NAME),
            JSON.stringify({
                global: {
                    promptAutocomplete: {
                        enabled: true,
                        ai: {
                            enabled: true,
                            debounceMs: 10,
                            timeoutMs: 'slow',
                            maxHistoryItems: 500,
                            maxCompletionChars: 160,
                            includeGlobalHistory: false,
                            unknown: true,
                        },
                    },
                },
            }),
            'utf-8',
        );
        const prefs = readPreferences(tmpDir);
        expect(prefs.global?.promptAutocomplete).toEqual({
            enabled: true,
            ai: {
                enabled: true,
                maxCompletionChars: 160,
                includeGlobalHistory: false,
            },
        });
    });

    it('strips unknown keys in global during read', () => {
        fs.writeFileSync(
            path.join(tmpDir, PREFERENCES_FILE_NAME),
            JSON.stringify({ global: { theme: 'dark', unknownKey: 42 } }),
            'utf-8'
        );
        const prefs = readPreferences(tmpDir);
        expect(prefs.global).toEqual({ theme: 'dark' });
        expect((prefs.global as any)?.unknownKey).toBeUndefined();
    });

    it('writes formatted JSON (pretty-printed)', () => {
        writePreferences(tmpDir, { global: { theme: 'dark' } });
        const raw = fs.readFileSync(path.join(tmpDir, PREFERENCES_FILE_NAME), 'utf-8');
        expect(raw).toContain('\n'); // pretty-printed
    });

    it('overwrites existing file', () => {
        writeRepoPreferences(tmpDir, 'r', { lastModel: 'first' });
        writeRepoPreferences(tmpDir, 'r', { lastModel: 'second' });
        const prefs = readRepoPreferences(tmpDir, 'r');
        expect(prefs.lastModel).toBe('second');
    });

    it('handles empty lastModel string in repos', () => {
        writeRepoPreferences(tmpDir, 'r', { lastModel: '' });
        const prefs = readRepoPreferences(tmpDir, 'r');
        expect(prefs.lastModel).toBe('');
    });

    it('strips invalid theme in global on read', () => {
        fs.writeFileSync(
            path.join(tmpDir, PREFERENCES_FILE_NAME),
            JSON.stringify({ global: { theme: 'invalid' } }),
            'utf-8'
        );
        const prefs = readPreferences(tmpDir);
        expect(prefs.global?.theme).toBeUndefined();
    });

    it('round-trips lastDepth through write and read', () => {
        writeRepoPreferences(tmpDir, 'r', { lastDepth: 'deep' });
        const loaded = readRepoPreferences(tmpDir, 'r');
        expect(loaded.lastDepth).toBe('deep');
    });

    it('round-trips non-secret work item GitHub sync repo override', () => {
        writeRepoPreferences(tmpDir, 'r', {
            workItems: {
                sync: {
                    github: {
                        owner: 'octo-org',
                        repo: 'octo-repo',
                    },
                },
            },
        } as any);
        const loaded = readRepoPreferences(tmpDir, 'r');
        expect(loaded.workItems?.sync?.github).toEqual({ owner: 'octo-org', repo: 'octo-repo' });
    });

    it('isolates GitHub host/account preferences by workspace and preserves invalid selections for explicit failure', () => {
        writeRepoPreferences(tmpDir, 'workspace-a', {
            workItems: { sync: { github: { host: 'github.example', login: 'account-a' } } },
        });
        writeRepoPreferences(tmpDir, 'workspace-b', {
            workItems: { sync: { github: { login: 'account-b' } } },
        });
        expect(readRepoPreferences(tmpDir, 'workspace-a').workItems?.sync?.github)
            .toEqual({ host: 'github.example', login: 'account-a' });
        expect(readRepoPreferences(tmpDir, 'workspace-b').workItems?.sync?.github)
            .toEqual({ login: 'account-b' });
        writeRepoPreferences(tmpDir, 'workspace-a', {
            workItems: { sync: { github: { host: '', login: '' } } },
        });
        expect(readRepoPreferences(tmpDir, 'workspace-a').workItems?.sync?.github)
            .toEqual({ host: '', login: '' });
    });

    it('round-trips workspace dreams opt-in preference', () => {
        writeRepoPreferences(tmpDir, 'r', { dreams: { enabled: true } });
        const loaded = readRepoPreferences(tmpDir, 'r');
        expect(loaded.dreams).toEqual({ enabled: true });
    });

    it('round-trips autoPull enabled/interval through write and read', () => {
        writeRepoPreferences(tmpDir, 'r', { autoPull: { enabled: true, intervalMinutes: 15 } });
        const loaded = readRepoPreferences(tmpDir, 'r');
        expect(loaded.autoPull).toEqual({ enabled: true, intervalMinutes: 15 });
    });

    it('scopes autoPull per workspace id', () => {
        writeRepoPreferences(tmpDir, 'repo-a', { autoPull: { enabled: true, intervalMinutes: 5 } });
        writeRepoPreferences(tmpDir, 'repo-b', { autoPull: { enabled: false, intervalMinutes: 60 } });
        expect(readRepoPreferences(tmpDir, 'repo-a').autoPull).toEqual({ enabled: true, intervalMinutes: 5 });
        expect(readRepoPreferences(tmpDir, 'repo-b').autoPull).toEqual({ enabled: false, intervalMinutes: 60 });
    });

    it('strips invalid workspace dreams preference shapes', () => {
        const repoPrefsPath = path.join(tmpDir, 'repos', 'r', 'preferences.json');
        fs.mkdirSync(path.dirname(repoPrefsPath), { recursive: true });
        fs.writeFileSync(repoPrefsPath, JSON.stringify({ dreams: { enabled: 'yes', token: 'secret' } }), 'utf-8');
        const loaded = readRepoPreferences(tmpDir, 'r');
        expect(loaded.dreams).toBeUndefined();
        expect(JSON.stringify(loaded)).not.toContain('secret');
    });

    it('round-trips non-secret workspace Azure Boards project preference', () => {
        writeRepoPreferences(tmpDir, 'r', {
            workItems: {
                sync: {
                    azureBoards: {
                        project: 'Project Alpha',
                    },
                },
            },
        } as any);
        const loaded = readRepoPreferences(tmpDir, 'r');
        expect(loaded.workItems?.sync?.azureBoards).toEqual({ project: 'Project Alpha' });
    });

    it('strips unknown and secret-shaped work item GitHub sync preference fields', () => {
        const repoPrefsPath = path.join(tmpDir, 'repos', 'r', 'preferences.json');
        fs.mkdirSync(path.dirname(repoPrefsPath), { recursive: true });
        fs.writeFileSync(
            repoPrefsPath,
            JSON.stringify({
                workItems: {
                    sync: {
                        github: {
                            owner: 'octo-org',
                            repo: 'octo-repo',
                            token: 'secret',
                        },
                    },
                },
            }),
            'utf-8'
        );
        const loaded = readRepoPreferences(tmpDir, 'r');
        expect(loaded.workItems?.sync?.github).toEqual({ owner: 'octo-org', repo: 'octo-repo' });
        expect(JSON.stringify(loaded)).not.toContain('secret');
        expect(JSON.stringify(loaded)).not.toContain('token');
    });

    it('strips unknown and secret-shaped work item Azure Boards sync preference fields', () => {
        const repoPrefsPath = path.join(tmpDir, 'repos', 'r', 'preferences.json');
        fs.mkdirSync(path.dirname(repoPrefsPath), { recursive: true });
        fs.writeFileSync(
            repoPrefsPath,
            JSON.stringify({
                workItems: {
                    sync: {
                        azureBoards: {
                            project: 'Project Alpha',
                            pat: 'secret',
                            token: 'secret',
                        },
                    },
                },
            }),
            'utf-8'
        );
        const loaded = readRepoPreferences(tmpDir, 'r');
        expect(loaded.workItems?.sync?.azureBoards).toEqual({ project: 'Project Alpha' });
        expect(JSON.stringify(loaded)).not.toContain('secret');
        expect(JSON.stringify(loaded)).not.toContain('token');
        expect(JSON.stringify(loaded)).not.toContain('pat');
    });

    it('round-trips lastDepth normal through write and read', () => {
        writeRepoPreferences(tmpDir, 'r', { lastModel: 'gpt-5.4', lastDepth: 'normal' });
        const loaded = readRepoPreferences(tmpDir, 'r');
        expect(loaded.lastDepth).toBe('normal');
    });

    it('strips invalid lastDepth in repos on read', () => {
        const repoPrefsPath = path.join(tmpDir, 'repos', 'r', 'preferences.json');
        fs.mkdirSync(path.dirname(repoPrefsPath), { recursive: true });
        fs.writeFileSync(
            repoPrefsPath,
            JSON.stringify({ lastDepth: 'shallow' }),
            'utf-8'
        );
        const prefs = readRepoPreferences(tmpDir, 'r');
        expect(prefs.lastDepth).toBeUndefined();
    });

    it('round-trips lastEffort through write and read', () => {
        for (const level of ['very-low', 'low', 'medium', 'high'] as const) {
            writeRepoPreferences(tmpDir, 'r', { lastEffort: level });
            const loaded = readRepoPreferences(tmpDir, 'r');
            expect(loaded.lastEffort).toBe(level);
        }
    });

    it('strips invalid lastEffort in repos on read', () => {
        const repoPrefsPath = path.join(tmpDir, 'repos', 'r', 'preferences.json');
        fs.mkdirSync(path.dirname(repoPrefsPath), { recursive: true });
        fs.writeFileSync(
            repoPrefsPath,
            JSON.stringify({ lastEffort: 'extreme' }),
            'utf-8'
        );
        const prefs = readRepoPreferences(tmpDir, 'r');
        expect(prefs.lastEffort).toBeUndefined();
    });

    it('round-trips lastSkills through write and read', () => {
        writeRepoPreferences(tmpDir, 'r', { lastSkills: { task: ['impl'], ask: ['go-deep'] } });
        const loaded = readRepoPreferences(tmpDir, 'r');
        expect(loaded.lastSkills).toEqual({ task: ['impl'], ask: ['go-deep'] });
    });

    it('strips legacy plan lastSkills while preserving active modes', () => {
        const repoPrefsPath = path.join(tmpDir, 'repos', 'r', 'preferences.json');
        fs.mkdirSync(path.dirname(repoPrefsPath), { recursive: true });
        fs.writeFileSync(
            repoPrefsPath,
            JSON.stringify({ lastSkills: { task: ['impl'], ask: ['go-deep'], plan: ['speckit'] } }),
            'utf-8'
        );
        const loaded = readRepoPreferences(tmpDir, 'r');
        expect(loaded.lastSkills).toEqual({ task: ['impl'], ask: ['go-deep'] });
    });

    it('drops legacy-only plan lastSkills', () => {
        const repoPrefsPath = path.join(tmpDir, 'repos', 'r', 'preferences.json');
        fs.mkdirSync(path.dirname(repoPrefsPath), { recursive: true });
        fs.writeFileSync(
            repoPrefsPath,
            JSON.stringify({ lastSkills: { plan: ['draft', 'speckit'] } }),
            'utf-8'
        );
        const loaded = readRepoPreferences(tmpDir, 'r');
        expect(loaded.lastSkills).toBeUndefined();
    });

    it('round-trips lastModels through write and read', () => {
        writeRepoPreferences(tmpDir, 'r', { lastModels: { task: 'gpt-4', ask: 'claude-3' } });
        const loaded = readRepoPreferences(tmpDir, 'r');
        expect(loaded.lastModels).toEqual({ task: 'gpt-4', ask: 'claude-3' });
    });

    it('strips legacy plan lastModels while preserving active modes', () => {
        const repoPrefsPath = path.join(tmpDir, 'repos', 'r', 'preferences.json');
        fs.mkdirSync(path.dirname(repoPrefsPath), { recursive: true });
        fs.writeFileSync(
            repoPrefsPath,
            JSON.stringify({ lastModels: { task: 'gpt-4', ask: 'claude-3', plan: 'gemini' } }),
            'utf-8'
        );
        const loaded = readRepoPreferences(tmpDir, 'r');
        expect(loaded.lastModels).toEqual({ task: 'gpt-4', ask: 'claude-3' });
    });

    it('round-trips lastModels with note mode', () => {
        writeRepoPreferences(tmpDir, 'r', { lastModels: { task: 'gpt-4', note: 'claude-sonnet-4.6' } });
        const loaded = readRepoPreferences(tmpDir, 'r');
        expect(loaded.lastModels).toEqual({ task: 'gpt-4', note: 'claude-sonnet-4.6' });
    });

    it('accepts lastModels with note mode', () => {
        const result = validatePerRepoPreferences({ lastModels: { note: 'claude-sonnet-4.6' } });
        expect(result.lastModels).toEqual({ note: 'claude-sonnet-4.6' });
    });

    it('accepts lastModels with active modes including note and strips legacy plan', () => {
        const result = validatePerRepoPreferences({ lastModels: { task: 'gpt-4', ask: 'claude-3', plan: 'gemini', note: 'my-model' } });
        expect(result.lastModels).toEqual({ task: 'gpt-4', ask: 'claude-3', note: 'my-model' });
    });

    it('strips invalid lastModels in repos on read', () => {
        const repoPrefsPath = path.join(tmpDir, 'repos', 'r', 'preferences.json');
        fs.mkdirSync(path.dirname(repoPrefsPath), { recursive: true });
        fs.writeFileSync(
            repoPrefsPath,
            JSON.stringify({ lastModels: 'not-an-object' }),
            'utf-8'
        );
        const prefs = readRepoPreferences(tmpDir, 'r');
        expect(prefs.lastModels).toBeUndefined();
    });

    it('coerces legacy single-string lastSkills to array on read', () => {
        const repoPrefsPath = path.join(tmpDir, 'repos', 'r', 'preferences.json');
        fs.mkdirSync(path.dirname(repoPrefsPath), { recursive: true });
        fs.writeFileSync(
            repoPrefsPath,
            JSON.stringify({ lastSkills: { task: 'impl', ask: 'go-deep' } }),
            'utf-8'
        );
        const prefs = readRepoPreferences(tmpDir, 'r');
        expect(prefs.lastSkills).toEqual({ task: ['impl'], ask: ['go-deep'] });
    });

    it('drops empty string values from lastSkills on read', () => {
        const repoPrefsPath = path.join(tmpDir, 'repos', 'r', 'preferences.json');
        fs.mkdirSync(path.dirname(repoPrefsPath), { recursive: true });
        fs.writeFileSync(
            repoPrefsPath,
            JSON.stringify({ lastSkills: { task: '' } }),
            'utf-8'
        );
        const prefs = readRepoPreferences(tmpDir, 'r');
        expect(prefs.lastSkills).toBeUndefined();
    });

    it('multiple repos are stored independently', () => {
        writeRepoPreferences(tmpDir, 'repo-a', { lastModel: 'gpt-4' });
        writeRepoPreferences(tmpDir, 'repo-b', { lastModel: 'claude-3' });
        const loadedA = readRepoPreferences(tmpDir, 'repo-a');
        const loadedB = readRepoPreferences(tmpDir, 'repo-b');
        expect(loadedA.lastModel).toBe('gpt-4');
        expect(loadedB.lastModel).toBe('claude-3');
    });

    it('round-trips scriptTemplates through write and read', () => {
        const templates = [{ id: 't1', name: 'Build', scriptPath: './build.sh', args: '--prod', model: 'gpt-4' }];
        writeRepoPreferences(tmpDir, 'repo-a', { scriptTemplates: templates });
        const loaded = readRepoPreferences(tmpDir, 'repo-a');
        expect(loaded.scriptTemplates).toEqual(templates);
    });

    it('round-trips skillTemplates through write and read', () => {
        const templates = [{ id: 's1', name: 'My Template', model: 'gpt-4', mode: 'ask' as const, skills: ['code-review'] }];
        writeRepoPreferences(tmpDir, 'repo-a', { skillTemplates: templates });
        const loaded = readRepoPreferences(tmpDir, 'repo-a');
        expect(loaded.skillTemplates).toEqual(templates);
    });

    it('round-trips linkHandlers through write and read', () => {
        writePreferences(tmpDir, { global: { linkHandlers: { teams: true, onenote: false } } });
        const loaded = readPreferences(tmpDir);
        expect(loaded.global?.linkHandlers).toEqual({ teams: true, onenote: false });
    });

    it('round-trips defaultModel through write and read', () => {
        writeRepoPreferences(tmpDir, 'r', { defaultModel: 'claude-sonnet-4.6' });
        const loaded = readRepoPreferences(tmpDir, 'r');
        expect(loaded.defaultModel).toBe('claude-sonnet-4.6');
    });

    it('round-trips defaultModels through write and read', () => {
        writeRepoPreferences(tmpDir, 'r', {
            defaultModels: { task: 'gpt-4', ask: 'claude-3', schedule: 'gpt-5-mini' },
        });
        const loaded = readRepoPreferences(tmpDir, 'r');
        expect(loaded.defaultModels).toEqual({ task: 'gpt-4', ask: 'claude-3', schedule: 'gpt-5-mini' });
    });

    it('round-trips lastChatProvider through write and read', () => {
        // The field is persisted by NewChatArea and ModalJobAiControls.
        writeRepoPreferences(tmpDir, 'r', { lastChatProvider: 'auto' });
        const loaded = readRepoPreferences(tmpDir, 'r');
        expect(loaded.lastChatProvider).toBe('auto');
    });

    it('accepts each valid lastChatProvider value', () => {
        for (const provider of ['copilot', 'codex', 'claude', 'auto'] as const) {
            expect(validatePerRepoPreferences({ lastChatProvider: provider }).lastChatProvider).toBe(provider);
        }
    });

    it('strips invalid lastChatProvider values', () => {
        const result = validatePerRepoPreferences({ lastChatProvider: 'gemini' });
        expect(result.lastChatProvider).toBeUndefined();
    });

    it('validates defaultModel max length', () => {
        const longModel = 'a'.repeat(101);
        const result = validatePerRepoPreferences({ defaultModel: longModel });
        expect(result.defaultModel).toBeUndefined();
    });

    it('validates defaultModels mode values max length', () => {
        const longModel = 'a'.repeat(101);
        const result = validatePerRepoPreferences({ defaultModels: { task: longModel, ask: 'ok' } });
        expect(result.defaultModels).toEqual({ ask: 'ok' });
    });

    it('strips invalid defaultModels (not an object)', () => {
        const result = validatePerRepoPreferences({ defaultModels: 'not-an-object' });
        expect(result.defaultModels).toBeUndefined();
    });

    it('sync round-trips through write and read', () => {
        const prefs = { sync: { gitRemote: 'https://github.com/user/repo.git', intervalMinutes: 15 } };
        writeRepoPreferences(tmpDir, 'ws-sync-test', prefs);
        const read = readRepoPreferences(tmpDir, 'ws-sync-test');
        expect(read.sync).toEqual(prefs.sync);
    });

    it('strips unknown mode keys from defaultModels', () => {
        const result = validatePerRepoPreferences({ defaultModels: { task: 'gpt-4', unknownMode: 'val' } } as any);
        expect(result.defaultModels).toEqual({ task: 'gpt-4' });
    });

    it('strips legacy plan defaultModels while preserving active modes', () => {
        const result = validatePerRepoPreferences({ defaultModels: { ask: 'claude-3', plan: 'gemini' } });
        expect(result.defaultModels).toEqual({ ask: 'claude-3' });
    });
});

describe('validatePreferences', () => {
    it('returns empty object for null', () => {
        expect(validatePreferences(null)).toEqual({});
    });

    it('returns empty object for non-object', () => {
        expect(validatePreferences('hello')).toEqual({});
        expect(validatePreferences(42)).toEqual({});
        expect(validatePreferences(true)).toEqual({});
    });

    it('returns empty object for empty object', () => {
        expect(validatePreferences({})).toEqual({});
    });

    it('accepts valid lastModel string', () => {
        expect(validatePreferences({ lastModel: 'claude-sonnet-4.6' })).toEqual({ lastModel: 'claude-sonnet-4.6' });
    });

    it('accepts empty lastModel string (means "Default")', () => {
        expect(validatePreferences({ lastModel: '' })).toEqual({ lastModel: '' });
    });

    it('rejects non-string lastModel', () => {
        expect(validatePreferences({ lastModel: 42 })).toEqual({});
        expect(validatePreferences({ lastModel: true })).toEqual({});
        expect(validatePreferences({ lastModel: null })).toEqual({});
    });

    it('strips unknown keys', () => {
        const result = validatePreferences({ lastModel: 'x', bogus: true, extra: 42 });
        expect(result).toEqual({ lastModel: 'x' });
        expect(Object.keys(result)).toEqual(['lastModel']);
    });

    // -- theme field --
    // (theme is a GlobalPreferences field; validatePreferences/validatePerRepoPreferences
    //  intentionally drops it — tested in validateGlobalPreferences below)

    it('does not include theme (per-repo field only)', () => {
        expect(validatePreferences({ theme: 'dark' })).toEqual({});
        expect(validatePreferences({ lastModel: 'x', theme: 'dark' })).toEqual({ lastModel: 'x' });
    });

    // -- lastDepth field --

    it('accepts valid lastDepth values', () => {
        expect(validatePreferences({ lastDepth: 'deep' })).toEqual({ lastDepth: 'deep' });
        expect(validatePreferences({ lastDepth: 'normal' })).toEqual({ lastDepth: 'normal' });
    });

    it('rejects invalid lastDepth values', () => {
        expect(validatePreferences({ lastDepth: 'shallow' })).toEqual({});
        expect(validatePreferences({ lastDepth: 42 })).toEqual({});
        expect(validatePreferences({ lastDepth: true })).toEqual({});
        expect(validatePreferences({ lastDepth: null })).toEqual({});
        expect(validatePreferences({ lastDepth: '' })).toEqual({});
    });

    it('accepts lastDepth alongside lastModel', () => {
        const result = validatePreferences({ lastModel: 'gpt-5.4', lastDepth: 'deep' });
        expect(result).toEqual({ lastModel: 'gpt-5.4', lastDepth: 'deep' });
    });

    // -- lastEffort field --

    it('accepts valid lastEffort values', () => {
        expect(validatePreferences({ lastEffort: 'very-low' })).toEqual({ lastEffort: 'very-low' });
        expect(validatePreferences({ lastEffort: 'low' })).toEqual({ lastEffort: 'low' });
        expect(validatePreferences({ lastEffort: 'medium' })).toEqual({ lastEffort: 'medium' });
        expect(validatePreferences({ lastEffort: 'high' })).toEqual({ lastEffort: 'high' });
    });

    it('rejects invalid lastEffort values', () => {
        expect(validatePreferences({ lastEffort: 'extreme' })).toEqual({});
        expect(validatePreferences({ lastEffort: 42 })).toEqual({});
        expect(validatePreferences({ lastEffort: true })).toEqual({});
        expect(validatePreferences({ lastEffort: null })).toEqual({});
        expect(validatePreferences({ lastEffort: '' })).toEqual({});
    });

    it('accepts lastEffort alongside other fields', () => {
        const result = validatePreferences({ lastModel: 'gpt-5.4', lastEffort: 'high', lastDepth: 'deep' });
        expect(result).toEqual({ lastModel: 'gpt-5.4', lastDepth: 'deep', lastEffort: 'high' });
    });

    // -- lastSkills field --

    it('accepts valid lastSkills array with task mode', () => {
        expect(validatePreferences({ lastSkills: { task: ['impl'] } })).toEqual({ lastSkills: { task: ['impl'] } });
    });

    it('accepts active lastSkills modes and strips legacy plan', () => {
        const skills = { task: ['impl'], ask: ['go-deep'], plan: ['speckit'] };
        expect(validatePreferences({ lastSkills: skills })).toEqual({
            lastSkills: { task: ['impl'], ask: ['go-deep'] },
        });
    });

    it('accepts active multi-skill combinations and drops legacy-only plan skills', () => {
        const skills = { task: ['impl', 'code-review'], plan: ['draft', 'speckit'] };
        expect(validatePreferences({ lastSkills: skills })).toEqual({
            lastSkills: { task: ['impl', 'code-review'] },
        });
    });

    it('coerces legacy string values in lastSkills to array (backwards compat)', () => {
        expect(validatePreferences({ lastSkills: { task: 'impl' } })).toEqual({ lastSkills: { task: ['impl'] } });
    });

    it('drops empty string values from lastSkills arrays', () => {
        expect(validatePreferences({ lastSkills: { task: ['impl', '', 'go-deep'] } })).toEqual({ lastSkills: { task: ['impl', 'go-deep'] } });
    });

    it('drops empty string legacy values from lastSkills', () => {
        expect(validatePreferences({ lastSkills: { task: '' } })).toEqual({});
    });

    it('preserves empty arrays from lastSkills as explicit cleared signal', () => {
        expect(validatePreferences({ lastSkills: { task: [] } })).toEqual({ lastSkills: { task: [] } });
    });

    it('drops unknown mode keys from lastSkills', () => {
        expect(validatePreferences({ lastSkills: { unknown: 'x' } })).toEqual({});
    });

    it('rejects non-object lastSkills', () => {
        expect(validatePreferences({ lastSkills: 'impl' })).toEqual({});
        expect(validatePreferences({ lastSkills: 42 })).toEqual({});
        expect(validatePreferences({ lastSkills: true })).toEqual({});
        expect(validatePreferences({ lastSkills: null })).toEqual({});
        expect(validatePreferences({ lastSkills: ['impl'] })).toEqual({});
    });

    it('rejects non-string/non-array values within lastSkills', () => {
        expect(validatePreferences({ lastSkills: { task: 42 } })).toEqual({});
        expect(validatePreferences({ lastSkills: { ask: true } })).toEqual({});
    });

    it('accepts lastSkills alongside other fields', () => {
        const result = validatePreferences({ lastModel: 'gpt-5.4', lastSkills: { task: ['go-deep'] } });
        expect(result).toEqual({ lastModel: 'gpt-5.4', lastSkills: { task: ['go-deep'] } });
    });

    // -- linkedRepoIds field --

    it('accepts valid linkedRepoIds array', () => {
        const result = validatePerRepoPreferences({ linkedRepoIds: ['ws-abc', 'ws-def'] });
        expect(result.linkedRepoIds).toEqual(['ws-abc', 'ws-def']);
    });

    it('accepts empty linkedRepoIds array (explicit clear)', () => {
        const result = validatePerRepoPreferences({ linkedRepoIds: [] });
        expect(result.linkedRepoIds).toEqual([]);
    });

    it('filters non-string and empty entries from linkedRepoIds', () => {
        const result = validatePerRepoPreferences({ linkedRepoIds: ['ws-1', '', null, 42, 'ws-2'] });
        expect(result.linkedRepoIds).toEqual(['ws-1', 'ws-2']);
    });

    it('ignores linkedRepoIds when not an array', () => {
        expect(validatePerRepoPreferences({ linkedRepoIds: 'ws-abc' }).linkedRepoIds).toBeUndefined();
        expect(validatePerRepoPreferences({ linkedRepoIds: null }).linkedRepoIds).toBeUndefined();
        expect(validatePerRepoPreferences({ linkedRepoIds: { a: 'b' } }).linkedRepoIds).toBeUndefined();
    });

    // --- scriptTemplates ---

    it('accepts valid scriptTemplates array with all required fields', () => {
        const input = [{ id: 't1', name: 'Build', scriptPath: './build.sh' }];
        expect(validatePerRepoPreferences({ scriptTemplates: input }).scriptTemplates).toEqual(input);
    });

    it('accepts empty scriptTemplates array (explicit clear)', () => {
        expect(validatePerRepoPreferences({ scriptTemplates: [] }).scriptTemplates).toEqual([]);
    });

    it('filters out entries missing id or scriptPath from scriptTemplates', () => {
        const input = [
            { id: 't1', name: 'Build', scriptPath: './build.sh' },
            { name: 'No ID', scriptPath: './run.sh' },
            { id: 't3', name: 'No Path' },
        ];
        const result = validatePerRepoPreferences({ scriptTemplates: input }).scriptTemplates!;
        expect(result).toHaveLength(1);
        expect(result[0].id).toBe('t1');
    });

    it('filters out entries where id is empty string in scriptTemplates', () => {
        const input = [{ id: '', name: 'Empty ID', scriptPath: './run.sh' }];
        expect(validatePerRepoPreferences({ scriptTemplates: input }).scriptTemplates).toEqual([]);
    });

    it('preserves optional fields in scriptTemplates', () => {
        const input = [{ id: 't1', name: 'Build', scriptPath: './build.sh', args: '--prod', workingDirectory: '/app', model: 'gpt-4', pauseOnFailure: true }];
        const result = validatePerRepoPreferences({ scriptTemplates: input }).scriptTemplates!;
        expect(result[0]).toEqual(input[0]);
    });

    it('rejects non-array scriptTemplates', () => {
        expect(validatePerRepoPreferences({ scriptTemplates: 'not-array' }).scriptTemplates).toBeUndefined();
        expect(validatePerRepoPreferences({ scriptTemplates: { id: 't1' } }).scriptTemplates).toBeUndefined();
    });

    // --- skillTemplates ---

    it('accepts valid skillTemplates array', () => {
        const input = [{ id: 's1', model: 'gpt-4', mode: 'ask', skills: ['code-review'] }];
        expect(validatePerRepoPreferences({ skillTemplates: input }).skillTemplates).toEqual(input);
    });

    it('accepts empty skillTemplates array (explicit clear)', () => {
        expect(validatePerRepoPreferences({ skillTemplates: [] }).skillTemplates).toEqual([]);
    });

    it('filters out entries missing required fields from skillTemplates', () => {
        const input = [
            { id: 's1', model: 'gpt-4', mode: 'ask', skills: ['a'] },
            { id: 's2', mode: 'ask', skills: ['a'] },           // missing model
            { id: 's3', model: 'gpt-4', skills: ['a'] },        // missing mode
            { id: 's4', model: 'gpt-4', mode: 'ask' },          // missing skills
        ];
        const result = validatePerRepoPreferences({ skillTemplates: input }).skillTemplates!;
        expect(result).toHaveLength(1);
        expect(result[0].id).toBe('s1');
    });

    it('filters out entries with invalid mode in skillTemplates', () => {
        const input = [{ id: 's1', model: 'gpt-4', mode: 'invalid', skills: ['a'] }];
        expect(validatePerRepoPreferences({ skillTemplates: input }).skillTemplates).toEqual([]);
    });

    it('filters out entries where skills is not an array in skillTemplates', () => {
        const input = [{ id: 's1', model: 'gpt-4', mode: 'ask', skills: 'not-array' }];
        expect(validatePerRepoPreferences({ skillTemplates: input }).skillTemplates).toEqual([]);
    });

    it('preserves optional name field in skillTemplates', () => {
        const input = [{ id: 's1', name: 'My Template', model: 'gpt-4', mode: 'ask', skills: ['a'] }];
        const result = validatePerRepoPreferences({ skillTemplates: input }).skillTemplates!;
        expect(result[0].name).toBe('My Template');
    });

    it('rejects non-array skillTemplates', () => {
        expect(validatePerRepoPreferences({ skillTemplates: 'not-array' }).skillTemplates).toBeUndefined();
        expect(validatePerRepoPreferences({ skillTemplates: { id: 's1' } }).skillTemplates).toBeUndefined();
    });

    // -- activityFilters --

    it('accepts valid activityFilters', () => {
        const result = validatePerRepoPreferences({ activityFilters: { statusFilter: 'running', typeFilter: 'chat' } });
        expect(result.activityFilters).toEqual({ statusFilter: 'running', typeFilter: 'chat' });
    });

    it('accepts partial activityFilters with only statusFilter', () => {
        const result = validatePerRepoPreferences({ activityFilters: { statusFilter: 'completed' } });
        expect(result.activityFilters).toEqual({ statusFilter: 'completed' });
    });

    it('accepts partial activityFilters with only typeFilter', () => {
        const result = validatePerRepoPreferences({ activityFilters: { typeFilter: 'run-workflow' } });
        expect(result.activityFilters).toEqual({ typeFilter: 'run-workflow' });
    });

    it('returns undefined activityFilters when fields are invalid types', () => {
        const result = validatePerRepoPreferences({ activityFilters: { statusFilter: 123, typeFilter: null } });
        expect(result.activityFilters).toBeUndefined();
    });

    it('strips invalid fields but keeps valid ones', () => {
        const result = validatePerRepoPreferences({ activityFilters: { statusFilter: 'running', typeFilter: 42 } });
        expect(result.activityFilters).toEqual({ statusFilter: 'running' });
    });

    it('rejects non-object activityFilters', () => {
        expect(validatePerRepoPreferences({ activityFilters: 'bad' }).activityFilters).toBeUndefined();
        expect(validatePerRepoPreferences({ activityFilters: 42 }).activityFilters).toBeUndefined();
        expect(validatePerRepoPreferences({ activityFilters: null }).activityFilters).toBeUndefined();
        expect(validatePerRepoPreferences({ activityFilters: ['chat'] }).activityFilters).toBeUndefined();
    });

    it('activityFilters coexists with other per-repo fields', () => {
        const result = validatePerRepoPreferences({ lastDepth: 'deep', activityFilters: { statusFilter: 'running' } });
        expect(result.lastDepth).toBe('deep');
        expect(result.activityFilters).toEqual({ statusFilter: 'running' });
    });

    // -- sync field --

    it('accepts valid sync with gitRemote and intervalMinutes', () => {
        const result = validatePerRepoPreferences({ sync: { gitRemote: 'https://github.com/user/repo.git', intervalMinutes: 10 } });
        expect(result.sync).toEqual({ gitRemote: 'https://github.com/user/repo.git', intervalMinutes: 10 });
    });

    it('accepts sync with only gitRemote', () => {
        const result = validatePerRepoPreferences({ sync: { gitRemote: 'https://github.com/user/repo.git' } });
        expect(result.sync).toEqual({ gitRemote: 'https://github.com/user/repo.git' });
    });

    it('accepts sync with only intervalMinutes', () => {
        const result = validatePerRepoPreferences({ sync: { intervalMinutes: 5 } });
        expect(result.sync).toEqual({ intervalMinutes: 5 });
    });

    it('accepts empty sync object', () => {
        const result = validatePerRepoPreferences({ sync: {} });
        expect(result.sync).toEqual({});
    });

    it('rejects non-object sync', () => {
        expect(validatePerRepoPreferences({ sync: 'bad' }).sync).toBeUndefined();
        expect(validatePerRepoPreferences({ sync: 42 }).sync).toBeUndefined();
        expect(validatePerRepoPreferences({ sync: null }).sync).toBeUndefined();
    });

    it('drops invalid intervalMinutes but keeps gitRemote', () => {
        const result = validatePerRepoPreferences({ sync: { gitRemote: 'https://x.git', intervalMinutes: -1 } });
        expect(result.sync).toEqual({ gitRemote: 'https://x.git' });
    });

    it('drops below-floor intervalMinutes (0) but keeps gitRemote', () => {
        const result = validatePerRepoPreferences({ sync: { gitRemote: 'https://x.git', intervalMinutes: 0 } });
        expect(result.sync).toEqual({ gitRemote: 'https://x.git' });
    });

    it('honors an explicit floor of 1 minute', () => {
        const result = validatePerRepoPreferences({ sync: { gitRemote: 'https://x.git', intervalMinutes: 1 } });
        expect(result.sync).toEqual({ gitRemote: 'https://x.git', intervalMinutes: 1 });
    });

    it('sync coexists with other per-repo fields', () => {
        const result = validatePerRepoPreferences({ lastDepth: 'deep', sync: { gitRemote: 'https://x.git' } });
        expect(result.lastDepth).toBe('deep');
        expect(result.sync).toEqual({ gitRemote: 'https://x.git' });
    });

    // -- autoPull field --

    it('accepts valid autoPull with enabled and intervalMinutes', () => {
        const result = validatePerRepoPreferences({ autoPull: { enabled: true, intervalMinutes: 15 } });
        expect(result.autoPull).toEqual({ enabled: true, intervalMinutes: 15 });
    });

    it('accepts disabled autoPull while retaining the interval', () => {
        const result = validatePerRepoPreferences({ autoPull: { enabled: false, intervalMinutes: 5 } });
        expect(result.autoPull).toEqual({ enabled: false, intervalMinutes: 5 });
    });

    it('honors the 1-minute floor for autoPull intervalMinutes', () => {
        const result = validatePerRepoPreferences({ autoPull: { enabled: true, intervalMinutes: 1 } });
        expect(result.autoPull).toEqual({ enabled: true, intervalMinutes: 1 });
    });

    it('drops autoPull with non-positive intervalMinutes', () => {
        expect(validatePerRepoPreferences({ autoPull: { enabled: true, intervalMinutes: 0 } }).autoPull).toBeUndefined();
        expect(validatePerRepoPreferences({ autoPull: { enabled: true, intervalMinutes: -5 } }).autoPull).toBeUndefined();
    });

    it('drops autoPull with non-integer intervalMinutes', () => {
        expect(validatePerRepoPreferences({ autoPull: { enabled: true, intervalMinutes: 5.5 } }).autoPull).toBeUndefined();
    });

    it('drops autoPull with above-max intervalMinutes', () => {
        expect(validatePerRepoPreferences({ autoPull: { enabled: true, intervalMinutes: 1441 } }).autoPull).toBeUndefined();
    });

    it('drops autoPull with non-boolean enabled', () => {
        expect(validatePerRepoPreferences({ autoPull: { enabled: 'yes', intervalMinutes: 5 } }).autoPull).toBeUndefined();
    });

    it('drops autoPull missing a required field', () => {
        expect(validatePerRepoPreferences({ autoPull: { enabled: true } }).autoPull).toBeUndefined();
        expect(validatePerRepoPreferences({ autoPull: { intervalMinutes: 5 } }).autoPull).toBeUndefined();
    });

    it('rejects non-object autoPull', () => {
        expect(validatePerRepoPreferences({ autoPull: 'bad' }).autoPull).toBeUndefined();
        expect(validatePerRepoPreferences({ autoPull: 42 }).autoPull).toBeUndefined();
        expect(validatePerRepoPreferences({ autoPull: null }).autoPull).toBeUndefined();
    });

    it('strips unknown keys inside autoPull', () => {
        const result = validatePerRepoPreferences({ autoPull: { enabled: true, intervalMinutes: 10, extra: 'x' } });
        expect(result.autoPull).toEqual({ enabled: true, intervalMinutes: 10 });
    });

    it('an invalid autoPull does not clobber other valid per-repo fields', () => {
        const result = validatePerRepoPreferences({ lastDepth: 'deep', autoPull: { enabled: true, intervalMinutes: 0 } });
        expect(result.lastDepth).toBe('deep');
        expect(result.autoPull).toBeUndefined();
    });
});

describe('preferences merge policy', () => {
    it('deep-merges global fields that have patch semantics', () => {
        const { preferences, patch } = applyGlobalPreferencesPatch(
            {
                theme: 'dark',
                activityFilters: { workspace: 'ws-1' },
                promptAutocomplete: {
                    enabled: true,
                    ai: { enabled: true, model: 'gpt-4', debounceMs: 250 },
                },
            },
            {
                activityFilters: { myWorkExcludedTypes: ['ask'] },
                promptAutocomplete: {
                    enabled: false,
                    ai: { timeoutMs: 1000 },
                },
            },
        );

        expect(patch).toEqual({
            activityFilters: { myWorkExcludedTypes: ['ask'] },
            promptAutocomplete: {
                enabled: false,
                ai: { timeoutMs: 1000 },
            },
        });
        expect(preferences).toEqual({
            theme: 'dark',
            activityFilters: { workspace: 'ws-1', myWorkExcludedTypes: ['ask'] },
            promptAutocomplete: {
                enabled: false,
                ai: { enabled: true, model: 'gpt-4', debounceMs: 250, timeoutMs: 1000 },
            },
        });
    });

    it('applies repo PATCH merge and clear rules without HTTP routes', () => {
        const { preferences, patch } = applyRepoPreferencesPatch(
            {
                lastSkills: { task: ['impl'], ask: ['go-deep'] },
                lastModels: { task: 'gpt-4' },
                defaultModel: 'gpt-4',
                defaultModels: { task: 'gpt-4', ask: 'claude-3' },
                activityFilters: { statusFilter: 'running' },
                workItems: {
                    sync: {
                        github: {
                            owner: 'plusplusoneplusplus',
                            repo: 'shortcuts',
                            pollingEnabled: true,
                        },
                    },
                },
                disabledLlmTools: ['memory'],
                linkedRepoIds: ['ws-linked'],
            },
            {
                lastSkills: { task: [] },
                lastModels: { ask: 'claude-3' },
                defaultModel: '',
                defaultModels: { task: '' },
                activityFilters: { typeFilter: 'chat' },
                workItems: {
                    sync: {
                        github: {
                            pollingEnabled: false,
                            pollIntervalMinutes: 10,
                        },
                    },
                },
                disabledLlmTools: ['create_bug', 'ask_user'],
                linkedRepoIds: [],
            },
        );

        expect(patch.disabledLlmTools).toEqual(['ask_user']);
        expect(preferences).toEqual({
            lastSkills: { ask: ['go-deep'] },
            lastModels: { task: 'gpt-4', ask: 'claude-3' },
            defaultModels: { ask: 'claude-3' },
            activityFilters: { statusFilter: 'running', typeFilter: 'chat' },
            workItems: {
                sync: {
                    github: {
                        owner: 'plusplusoneplusplus',
                        repo: 'shortcuts',
                        pollingEnabled: false,
                        pollIntervalMinutes: 10,
                    },
                },
            },
            disabledLlmTools: ['ask_user'],
        });
    });

    it('replaces autoPull wholesale on patch', () => {
        const { preferences, patch } = applyRepoPreferencesPatch(
            { autoPull: { enabled: true, intervalMinutes: 5 } },
            { autoPull: { enabled: false, intervalMinutes: 30 } },
        );
        expect(patch.autoPull).toEqual({ enabled: false, intervalMinutes: 30 });
        expect(preferences.autoPull).toEqual({ enabled: false, intervalMinutes: 30 });
    });

    it('preserves existing autoPull when a patch omits it', () => {
        const { preferences } = applyRepoPreferencesPatch(
            { autoPull: { enabled: true, intervalMinutes: 15 } },
            { lastDepth: 'deep' },
        );
        expect(preferences.autoPull).toEqual({ enabled: true, intervalMinutes: 15 });
        expect(preferences.lastDepth).toBe('deep');
    });

    it('drops an invalid autoPull patch and keeps the prior value', () => {
        const { preferences } = applyRepoPreferencesPatch(
            { autoPull: { enabled: true, intervalMinutes: 15 } },
            { autoPull: { enabled: true, intervalMinutes: 0 } },
        );
        expect(preferences.autoPull).toEqual({ enabled: true, intervalMinutes: 15 });
    });

    it('merges one recorded skill into the chat and commit skill usage maps', () => {
        const existing = {
            skillUsageMap: { impl: '2026-12-01T00:00:00.000Z', draft: '2026-12-02T00:00:00.000Z' },
            commitSkillUsageMap: { 'go-deep': '2026-12-03T00:00:00.000Z' },
        };
        const chat = applyRepoPreferencesPatch(existing, { skillUsageMap: { impl: '2026-12-14T00:00:00.000Z' } }).preferences;
        expect(chat.skillUsageMap).toEqual({ impl: '2026-12-14T00:00:00.000Z', draft: '2026-12-02T00:00:00.000Z' });
        expect(chat.commitSkillUsageMap).toEqual(existing.commitSkillUsageMap);
        const commit = applyRepoPreferencesPatch(existing, { commitSkillUsageMap: { review: '2026-12-14T00:00:00.000Z' } }).preferences;
        expect(commit.commitSkillUsageMap).toEqual({ 'go-deep': '2026-12-03T00:00:00.000Z', review: '2026-12-14T00:00:00.000Z' });
        expect(applyRepoPreferencesPatch({}, { skillUsageMap: { impl: 'x' } }).preferences.skillUsageMap).toEqual({ impl: 'x' });
    });
});

// ============================================================================
// Unit Tests — validateGlobalPreferences
// ============================================================================

describe('validateGlobalPreferences', () => {
    it('returns empty object for null', () => {
        expect(validateGlobalPreferences(null)).toEqual({});
    });

    it('returns empty object for non-object', () => {
        expect(validateGlobalPreferences('hello')).toEqual({});
        expect(validateGlobalPreferences(42)).toEqual({});
    });

    it('returns empty object for empty object', () => {
        expect(validateGlobalPreferences({})).toEqual({});
    });

    it('accepts valid theme values', () => {
        expect(validateGlobalPreferences({ theme: 'dark' })).toEqual({ theme: 'dark' });
        expect(validateGlobalPreferences({ theme: 'light' })).toEqual({ theme: 'light' });
        expect(validateGlobalPreferences({ theme: 'auto' })).toEqual({ theme: 'auto' });
    });

    it('rejects invalid theme values', () => {
        expect(validateGlobalPreferences({ theme: 'blue' })).toEqual({});
        expect(validateGlobalPreferences({ theme: 42 })).toEqual({});
        expect(validateGlobalPreferences({ theme: null })).toEqual({});
        expect(validateGlobalPreferences({ theme: '' })).toEqual({});
    });

    it('accepts reposSidebarCollapsed boolean', () => {
        expect(validateGlobalPreferences({ reposSidebarCollapsed: true })).toEqual({ reposSidebarCollapsed: true });
        expect(validateGlobalPreferences({ reposSidebarCollapsed: false })).toEqual({ reposSidebarCollapsed: false });
    });

    it('rejects non-boolean reposSidebarCollapsed', () => {
        expect(validateGlobalPreferences({ reposSidebarCollapsed: 'true' })).toEqual({});
        expect(validateGlobalPreferences({ reposSidebarCollapsed: 1 })).toEqual({});
        expect(validateGlobalPreferences({ reposSidebarCollapsed: null })).toEqual({});
    });

    it('accepts theme alongside reposSidebarCollapsed', () => {
        const result = validateGlobalPreferences({ theme: 'dark', reposSidebarCollapsed: true });
        expect(result).toEqual({ theme: 'dark', reposSidebarCollapsed: true });
    });

    it('strips unknown keys', () => {
        const result = validateGlobalPreferences({ theme: 'dark', lastModel: 'gpt-4', bogus: true });
        expect(result).toEqual({ theme: 'dark' });
        expect(Object.keys(result)).toEqual(['theme']);
    });

    // -- gitGroupOrder field --

    it('accepts valid gitGroupOrder array of strings', () => {
        const result = validateGlobalPreferences({ gitGroupOrder: ['github.com/a/b', 'workspace:ws-1'] });
        expect(result).toEqual({ gitGroupOrder: ['github.com/a/b', 'workspace:ws-1'] });
    });

    it('rejects non-array gitGroupOrder', () => {
        expect(validateGlobalPreferences({ gitGroupOrder: 'not-array' })).toEqual({});
        expect(validateGlobalPreferences({ gitGroupOrder: 42 })).toEqual({});
        expect(validateGlobalPreferences({ gitGroupOrder: {} })).toEqual({});
    });

    it('filters out non-string and empty entries from gitGroupOrder', () => {
        const result = validateGlobalPreferences({ gitGroupOrder: ['valid', 42, '', null, 'also-valid'] });
        expect(result.gitGroupOrder).toEqual(['valid', 'also-valid']);
    });

    it('omits gitGroupOrder when all entries are invalid', () => {
        const result = validateGlobalPreferences({ gitGroupOrder: [42, null, ''] });
        expect(result.gitGroupOrder).toBeUndefined();
    });

    it('accepts gitGroupOrder alongside theme', () => {
        const result = validateGlobalPreferences({ theme: 'dark', gitGroupOrder: ['github.com/a'] });
        expect(result).toEqual({ theme: 'dark', gitGroupOrder: ['github.com/a'] });
    });

    // -- repoTabOrder field --

    it('accepts valid repoTabOrder array of workspace IDs', () => {
        const result = validateGlobalPreferences({ repoTabOrder: ['ws-1', 'ws-2'] });
        expect(result).toEqual({ repoTabOrder: ['ws-1', 'ws-2'] });
    });

    it('rejects non-array repoTabOrder', () => {
        expect(validateGlobalPreferences({ repoTabOrder: 'not-array' })).toEqual({});
        expect(validateGlobalPreferences({ repoTabOrder: 42 })).toEqual({});
        expect(validateGlobalPreferences({ repoTabOrder: {} })).toEqual({});
    });

    it('filters out non-string and empty entries from repoTabOrder', () => {
        const result = validateGlobalPreferences({ repoTabOrder: ['ws-1', 42, '', null, 'ws-2'] });
        expect(result.repoTabOrder).toEqual(['ws-1', 'ws-2']);
    });

    it('omits repoTabOrder when all entries are invalid', () => {
        const result = validateGlobalPreferences({ repoTabOrder: [42, null, ''] });
        expect(result.repoTabOrder).toBeUndefined();
    });

    // -- pinnedScopes field --

    it('accepts prefixed pinnedScopes entries for both key spaces', () => {
        const result = validateGlobalPreferences({ pinnedScopes: ['repo:github.com/a/b', 'group:group-ai'] });
        expect(result).toEqual({ pinnedScopes: ['repo:github.com/a/b', 'group:group-ai'] });
    });

    it('accepts a repo pin whose key is itself a `workspace:<id>` group key', () => {
        const result = validateGlobalPreferences({ pinnedScopes: ['repo:workspace:ws-1'] });
        expect(result.pinnedScopes).toEqual(['repo:workspace:ws-1']);
    });

    it('drops pinnedScopes entries without a known kind prefix', () => {
        // A bare string cannot say whether it is a git-remote key or a repo-group
        // workspace id, and the two spaces would collide — so it is discarded.
        const result = validateGlobalPreferences({ pinnedScopes: ['group-ai', 'other:x', 'repo:', 42, null, 'repo:ok'] });
        expect(result.pinnedScopes).toEqual(['repo:ok']);
    });

    it('dedupes and caps pinnedScopes at 8', () => {
        const result = validateGlobalPreferences({
            pinnedScopes: ['repo:a', 'repo:a', ...Array.from({ length: 12 }, (_, i) => `repo:r${i}`)],
        });
        expect(result.pinnedScopes).toHaveLength(8);
        expect(result.pinnedScopes![0]).toBe('repo:a');
    });

    it('rejects a non-array pinnedScopes and omits an all-invalid one', () => {
        expect(validateGlobalPreferences({ pinnedScopes: 'repo:a' })).toEqual({});
        expect(validateGlobalPreferences({ pinnedScopes: ['nope', 7] }).pinnedScopes).toBeUndefined();
    });

    // -- hasSeenWelcome field --

    it('accepts hasSeenWelcome boolean true', () => {
        expect(validateGlobalPreferences({ hasSeenWelcome: true })).toEqual({ hasSeenWelcome: true });
    });

    it('accepts hasSeenWelcome boolean false', () => {
        expect(validateGlobalPreferences({ hasSeenWelcome: false })).toEqual({ hasSeenWelcome: false });
    });

    it('rejects non-boolean hasSeenWelcome', () => {
        expect(validateGlobalPreferences({ hasSeenWelcome: 'true' })).toEqual({});
        expect(validateGlobalPreferences({ hasSeenWelcome: 1 })).toEqual({});
        expect(validateGlobalPreferences({ hasSeenWelcome: null })).toEqual({});
    });

    // -- onboardingProgress field --

    it('accepts valid onboardingProgress sub-fields', () => {
        const result = validateGlobalPreferences({ onboardingProgress: { hasUsedChat: true, hasRunWorkflow: false } });
        expect(result).toEqual({ onboardingProgress: { hasUsedChat: true, hasRunWorkflow: false } });
    });

    it('strips unknown onboardingProgress sub-fields', () => {
        const result = validateGlobalPreferences({ onboardingProgress: { hasUsedChat: true, hackerField: true } });
        expect(result).toEqual({ onboardingProgress: { hasUsedChat: true } });
    });

    it('rejects non-object onboardingProgress', () => {
        expect(validateGlobalPreferences({ onboardingProgress: 'string' })).toEqual({});
        expect(validateGlobalPreferences({ onboardingProgress: [1, 2] })).toEqual({});
        expect(validateGlobalPreferences({ onboardingProgress: 42 })).toEqual({});
        expect(validateGlobalPreferences({ onboardingProgress: null })).toEqual({});
    });

    it('rejects non-boolean onboardingProgress sub-field values', () => {
        const result = validateGlobalPreferences({ onboardingProgress: { hasUsedChat: 'yes' } });
        expect(result.onboardingProgress).toBeUndefined();
    });

    it('omits onboardingProgress when all sub-fields are unknown', () => {
        const result = validateGlobalPreferences({ onboardingProgress: { unknown: true } });
        expect(result.onboardingProgress).toBeUndefined();
    });

    it('round-trips new onboardingProgress keys', () => {
        const input = { hasUsedChat: true, hasRunWorkflow: true };
        const result = validateGlobalPreferences({ onboardingProgress: input });
        expect(result).toEqual({ onboardingProgress: input });
    });

    it('strips the retired hasOpenedWiki onboarding key', () => {
        const result = validateGlobalPreferences({ onboardingProgress: { hasUsedChat: true, hasOpenedWiki: true } });
        expect(result).toEqual({ onboardingProgress: { hasUsedChat: true } });
    });

    it('round-trips hasCompletedTour in onboardingProgress', () => {
        const result = validateGlobalPreferences({ onboardingProgress: { hasCompletedTour: true } });
        expect(result).toEqual({ onboardingProgress: { hasCompletedTour: true } });
    });

    it('validates hasCompletedTour alongside other onboarding fields', () => {
        const input = { hasUsedChat: true, hasCompletedTour: false, dismissed: false };
        const result = validateGlobalPreferences({ onboardingProgress: input });
        expect(result).toEqual({ onboardingProgress: input });
    });

    it('strips old/removed onboardingProgress keys', () => {
        const result = validateGlobalPreferences({ onboardingProgress: { repoAdded: true, firstChatSent: true, workflowsVisited: true } });
        expect(result.onboardingProgress).toBeUndefined();
    });

    // -- dismissedTips field --

    it('accepts valid dismissedTips string array', () => {
        const result = validateGlobalPreferences({ dismissedTips: ['tip-a', 'tip-b'] });
        expect(result).toEqual({ dismissedTips: ['tip-a', 'tip-b'] });
    });

    it('filters non-string items from dismissedTips', () => {
        const result = validateGlobalPreferences({ dismissedTips: ['tip-a', 42, null, 'tip-b'] });
        expect(result.dismissedTips).toEqual(['tip-a', 'tip-b']);
    });

    it('filters empty strings from dismissedTips', () => {
        const result = validateGlobalPreferences({ dismissedTips: ['', 'tip-a'] });
        expect(result.dismissedTips).toEqual(['tip-a']);
    });

    it('rejects non-array dismissedTips', () => {
        expect(validateGlobalPreferences({ dismissedTips: 'not-array' })).toEqual({});
        expect(validateGlobalPreferences({ dismissedTips: {} })).toEqual({});
        expect(validateGlobalPreferences({ dismissedTips: 42 })).toEqual({});
    });

    it('omits dismissedTips when all items are invalid', () => {
        const result = validateGlobalPreferences({ dismissedTips: [42, null] });
        expect(result.dismissedTips).toBeUndefined();
    });

    // -- activityFilters field --

    it('accepts valid activityFilters with workspace', () => {
        const result = validateGlobalPreferences({ activityFilters: { workspace: 'ws-1' } });
        expect(result.activityFilters).toEqual({ workspace: 'ws-1' });
    });

    it('silently drops statusFilter and typeFilter from global activityFilters', () => {
        const result = validateGlobalPreferences({ activityFilters: { statusFilter: 'running', workspace: 'ws-1', typeFilter: 'chat' } });
        expect(result.activityFilters).toEqual({ workspace: 'ws-1' });
    });

    it('returns undefined activityFilters when only statusFilter or typeFilter provided', () => {
        const result = validateGlobalPreferences({ activityFilters: { statusFilter: 'completed' } });
        expect(result.activityFilters).toBeUndefined();
    });

    it('rejects non-object activityFilters', () => {
        expect(validateGlobalPreferences({ activityFilters: 'bad' })).toEqual({});
        expect(validateGlobalPreferences({ activityFilters: 42 })).toEqual({});
        expect(validateGlobalPreferences({ activityFilters: null })).toEqual({});
    });

    it('rejects array activityFilters', () => {
        expect(validateGlobalPreferences({ activityFilters: ['a'] })).toEqual({});
    });

    it('strips non-string workspace inside activityFilters', () => {
        const result = validateGlobalPreferences({ activityFilters: { workspace: 42 } });
        expect(result.activityFilters).toBeUndefined();
    });

    it('omits activityFilters when all sub-fields are invalid', () => {
        const result = validateGlobalPreferences({ activityFilters: { statusFilter: 123 } });
        expect(result.activityFilters).toBeUndefined();
    });

    it('accepts activityFilters alongside other global fields', () => {
        const result = validateGlobalPreferences({ theme: 'dark', activityFilters: { workspace: 'ws-1' } });
        expect(result.theme).toBe('dark');
        expect(result.activityFilters).toEqual({ workspace: 'ws-1' });
    });

    // -- activityFilters.myWorkExcludedTypes --

    it('accepts myWorkExcludedTypes as string[]', () => {
        const result = validateGlobalPreferences({ activityFilters: { myWorkExcludedTypes: ['run-workflow', 'ask'] } });
        expect(result.activityFilters).toEqual({ myWorkExcludedTypes: ['run-workflow', 'ask'] });
    });

    it('accepts empty myWorkExcludedTypes array', () => {
        const result = validateGlobalPreferences({ activityFilters: { myWorkExcludedTypes: [] } });
        expect(result.activityFilters).toEqual({ myWorkExcludedTypes: [] });
    });

    it('filters non-string items from myWorkExcludedTypes', () => {
        const result = validateGlobalPreferences({ activityFilters: { myWorkExcludedTypes: ['chat', 42, null, '', 'run-script'] } });
        expect(result.activityFilters!.myWorkExcludedTypes).toEqual(['chat', 'run-script']);
    });

    it('ignores myWorkExcludedTypes when not an array', () => {
        const result = validateGlobalPreferences({ activityFilters: { myWorkExcludedTypes: 'bad', workspace: 'ws-1' } });
        expect(result.activityFilters).toEqual({ workspace: 'ws-1' });
        expect(result.activityFilters!.myWorkExcludedTypes).toBeUndefined();
    });

    it('preserves myWorkExcludedTypes alongside other activityFilters fields', () => {
        const result = validateGlobalPreferences({ activityFilters: { workspace: 'ws-2', myWorkExcludedTypes: ['ask'] } });
        expect(result.activityFilters).toEqual({ workspace: 'ws-2', myWorkExcludedTypes: ['ask'] });
    });

    it.each(['classic', 'dev-workflow', 'unknown', 42, null])('ignores the retired layout preference %s', value => {
        expect(validateGlobalPreferences({ theme: 'dark', uiLayoutMode: value })).toEqual({ theme: 'dark' });
        expect(validatePerRepoPreferences({ lastModel: 'model', uiLayoutMode: value })).toEqual({ lastModel: 'model' });
    });

    // -- diff fields --

    it('validates diff word wrap without changing other global preferences', () => {
        for (const diffWordWrap of [true, false]) {
            expect(validateGlobalPreferences({ theme: 'dark', diffWordWrap })).toEqual({ theme: 'dark', diffWordWrap });
        }
        for (const diffWordWrap of ['on', 1, null]) {
            expect(validateGlobalPreferences({ diffWordWrap })).toEqual({});
        }
    });

    it('drops the retired diffEngine field from stored preferences', () => {
        expect(validateGlobalPreferences({ theme: 'dark', diffEngine: 'legacy' })).toEqual({ theme: 'dark' });
    });

    // -- linkHandlers field --

    it('accepts valid linkHandlers map of boolean values', () => {
        const result = validateGlobalPreferences({ linkHandlers: { teams: true, vscode: false } });
        expect(result.linkHandlers).toEqual({ teams: true, vscode: false });
    });

    it('accepts single-entry linkHandlers', () => {
        expect(validateGlobalPreferences({ linkHandlers: { onenote: true } })).toEqual({ linkHandlers: { onenote: true } });
    });

    it('filters out non-boolean values from linkHandlers', () => {
        const result = validateGlobalPreferences({ linkHandlers: { teams: true, vscode: 'yes', onenote: 1 } });
        expect(result.linkHandlers).toEqual({ teams: true });
    });

    it('omits linkHandlers when all values are non-boolean', () => {
        const result = validateGlobalPreferences({ linkHandlers: { teams: 'yes', vscode: 42 } });
        expect(result.linkHandlers).toBeUndefined();
    });

    it('rejects non-object linkHandlers', () => {
        expect(validateGlobalPreferences({ linkHandlers: 'teams' })).toEqual({});
        expect(validateGlobalPreferences({ linkHandlers: 42 })).toEqual({});
        expect(validateGlobalPreferences({ linkHandlers: null })).toEqual({});
        expect(validateGlobalPreferences({ linkHandlers: ['teams'] })).toEqual({});
    });

    it('strips empty-string keys from linkHandlers', () => {
        const result = validateGlobalPreferences({ linkHandlers: { '': true, teams: true } });
        expect(result.linkHandlers).toEqual({ teams: true });
    });

    it('accepts linkHandlers alongside other global fields', () => {
        const result = validateGlobalPreferences({ theme: 'dark', linkHandlers: { teams: true } });
        expect(result.theme).toBe('dark');
        expect(result.linkHandlers).toEqual({ teams: true });
    });
});

// ============================================================================
// SettingService (WORKSPACE scope) — sync engine and live-preference wiring
// ============================================================================

/**
 * Pushes one PATCH /api/workspaces/:id/preferences route whose handler runs
 * SettingService.UpdateSettings, so these wiring tests keep their shape after
 * the REST route was removed.
 */
function registerPreferencesRoutes(
    routes: Route[],
    dataDir: string,
    getSyncEngine?: (workspaceId: string) => SyncEngine | undefined,
    onRepoPreferencesChanged?: (workspaceId: string, preferences: PerRepoPreferences) => void | Promise<void>,
): void {
    const service = createSettingService({
        dataDir,
        runtimeConfig: { getSnapshot: () => { throw new Error('unused'); }, updateConfig: () => { throw new Error('unused'); }, defaults: {} },
        getSyncEngine,
        onRepoPreferencesChanged,
    });
    routes.push({
        method: 'PATCH',
        pattern: /^\/api\/workspaces\/([^/]+)\/preferences$/,
        handler: async (req, res, match) => {
            const chunks: Buffer[] = [];
            for await (const chunk of req) { chunks.push(chunk as Buffer); }
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, JsonValue>;
            await service.updateSettings(create(UpdateSettingsRequestSchema, {
                scope: { kind: SettingScopeKind.WORKSPACE, id: decodeURIComponent(match![1]) },
                values: Object.fromEntries(Object.entries(body).map(([k, v]) => [k, fromJson(ValueSchema, v)])),
            }), {} as never);
            res.writeHead(200);
            res.end('{}');
        },
    });
}

/** Minimal fake request that streams a JSON body. */
function fakeReq(method: string, body: unknown): IncomingMessage {
    const { Readable } = require('stream');
    const buf = Buffer.from(JSON.stringify(body));
    const readable = new Readable({ read() {} });
    readable.push(buf);
    readable.push(null);
    return Object.assign(readable, {
        method,
        headers: { 'content-type': 'application/json', 'content-length': String(buf.length) },
    }) as unknown as IncomingMessage;
}

function fakeRes() {
    const res = {
        statusCode: 200,
        headers: {} as Record<string, string>,
        body: '',
        writeHead: vi.fn((code: number) => { res.statusCode = code; }),
        end: vi.fn((data: string) => { res.body = data; }),
        setHeader: vi.fn((k: string, v: string) => { res.headers[k] = v; }),
    };
    return res as unknown as ServerResponse & { statusCode: number; body: string };
}

function findRoute(routes: Route[], method: string, url: string): { route: Route; match: RegExpMatchArray } | undefined {
    for (const r of routes) {
        if (r.method !== method) continue;
        if (r.pattern instanceof RegExp) {
            const m = url.match(r.pattern);
            if (m) return { route: r, match: m };
        } else if (r.pattern === url) {
            return { route: r, match: [url] as unknown as RegExpMatchArray };
        }
    }
    return undefined;
}

describe('registerPreferencesRoutes — sync engine wiring', () => {
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-prefs-sync-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('PATCH sync prefs calls engine.start() with merged remote and interval', async () => {
        const mockEngine = {
            start: vi.fn().mockResolvedValue(undefined),
        } as unknown as SyncEngine;

        const routes: Route[] = [];
        registerPreferencesRoutes(routes, tmpDir, (wsId) => wsId === 'my_life' ? mockEngine : undefined);

        const url = '/api/workspaces/my_life/preferences';
        const found = findRoute(routes, 'PATCH', url)!;
        expect(found).toBeDefined();

        const res = fakeRes();
        await found.route.handler(fakeReq('PATCH', { sync: { gitRemote: 'git@github.com:u/notes.git', intervalMinutes: 10 } }), res, found.match);

        expect(res.statusCode).toBe(200);
        expect(mockEngine.start).toHaveBeenCalledWith('git@github.com:u/notes.git', 10);
    });

    it('PATCH sync prefs with empty gitRemote calls engine.start() to disable', async () => {
        const mockEngine = {
            start: vi.fn().mockResolvedValue(undefined),
        } as unknown as SyncEngine;

        const routes: Route[] = [];
        registerPreferencesRoutes(routes, tmpDir, () => mockEngine);

        const url = '/api/workspaces/my_work/preferences';
        const found = findRoute(routes, 'PATCH', url)!;

        const res = fakeRes();
        await found.route.handler(fakeReq('PATCH', { sync: { gitRemote: '' } }), res, found.match);

        expect(res.statusCode).toBe(200);
        expect(mockEngine.start).toHaveBeenCalledWith('', 30);
    });

    it('PATCH non-sync fields does NOT call engine.start()', async () => {
        const mockEngine = {
            start: vi.fn().mockResolvedValue(undefined),
        } as unknown as SyncEngine;

        const routes: Route[] = [];
        registerPreferencesRoutes(routes, tmpDir, () => mockEngine);

        const url = '/api/workspaces/my_work/preferences';
        const found = findRoute(routes, 'PATCH', url)!;

        const res = fakeRes();
        await found.route.handler(fakeReq('PATCH', { lastDepth: 'deep' }), res, found.match);

        expect(res.statusCode).toBe(200);
        expect(mockEngine.start).not.toHaveBeenCalled();
    });

    it('PATCH sync prefs without getSyncEngine does not crash', async () => {
        const routes: Route[] = [];
        // No getSyncEngine provided (original call signature)
        registerPreferencesRoutes(routes, tmpDir);

        const url = '/api/workspaces/my_work/preferences';
        const found = findRoute(routes, 'PATCH', url)!;

        const res = fakeRes();
        await expect(
            found.route.handler(fakeReq('PATCH', { sync: { gitRemote: 'git@github.com:u/notes.git' } }), res, found.match)
        ).resolves.not.toThrow();
        expect(res.statusCode).toBe(200);
    });

    it('PATCH sync prefs uses default interval 30 when not specified', async () => {
        const mockEngine = {
            start: vi.fn().mockResolvedValue(undefined),
        } as unknown as SyncEngine;

        const routes: Route[] = [];
        registerPreferencesRoutes(routes, tmpDir, () => mockEngine);

        const url = '/api/workspaces/my_work/preferences';
        const found = findRoute(routes, 'PATCH', url)!;

        const res = fakeRes();
        await found.route.handler(fakeReq('PATCH', { sync: { gitRemote: 'git@github.com:u/notes.git' } }), res, found.match);

        expect(res.statusCode).toBe(200);
        expect(mockEngine.start).toHaveBeenCalledWith('git@github.com:u/notes.git', 30);
    });

    it('PATCH sync prefs when getSyncEngine returns undefined is a no-op for sync', async () => {
        const routes: Route[] = [];
        registerPreferencesRoutes(routes, tmpDir, () => undefined);

        const url = '/api/workspaces/my_work/preferences';
        const found = findRoute(routes, 'PATCH', url)!;

        const res = fakeRes();
        await expect(
            found.route.handler(fakeReq('PATCH', { sync: { gitRemote: 'git@github.com:u/notes.git' } }), res, found.match)
        ).resolves.not.toThrow();
        expect(res.statusCode).toBe(200);
    });

    it('PATCH sync preserves existing interval when only gitRemote is updated', async () => {
        const mockEngine = {
            start: vi.fn().mockResolvedValue(undefined),
        } as unknown as SyncEngine;

        // Pre-populate with existing interval
        const repoDir = path.join(tmpDir, 'repos', 'my_work');
        fs.mkdirSync(repoDir, { recursive: true });
        fs.writeFileSync(path.join(repoDir, 'preferences.json'), JSON.stringify({ sync: { gitRemote: 'old', intervalMinutes: 15 } }), 'utf-8');

        const routes: Route[] = [];
        registerPreferencesRoutes(routes, tmpDir, () => mockEngine);

        const url = '/api/workspaces/my_work/preferences';
        const found = findRoute(routes, 'PATCH', url)!;

        const res = fakeRes();
        await found.route.handler(fakeReq('PATCH', { sync: { gitRemote: 'git@github.com:u/notes.git', intervalMinutes: 15 } }), res, found.match);

        expect(res.statusCode).toBe(200);
        expect(mockEngine.start).toHaveBeenCalledWith('git@github.com:u/notes.git', 15);
    });

    // Regression: `applyRepoPreferencesLiveEffects` used to notify only for
    // `replace` patches or ones carrying `workItems`, so a PATCH touching just
    // `autoPull` silently left the repo's server-side pull timer stale until the
    // next restart.
    it('PATCH with only autoPull triggers the live repo-preferences callback', async () => {
        const onRepoPreferencesChanged = vi.fn();
        const routes: Route[] = [];
        registerPreferencesRoutes(routes, tmpDir, undefined, onRepoPreferencesChanged);

        const found = findRoute(routes, 'PATCH', '/api/workspaces/my_work/preferences')!;
        const res = fakeRes();
        await found.route.handler(
            fakeReq('PATCH', { autoPull: { enabled: true, intervalMinutes: 15 } }),
            res,
            found.match,
        );

        expect(res.statusCode).toBe(200);
        expect(readRepoPreferences(tmpDir, 'my_work').autoPull).toEqual({ enabled: true, intervalMinutes: 15 });
        expect(onRepoPreferencesChanged).toHaveBeenCalledWith('my_work', expect.objectContaining({
            autoPull: { enabled: true, intervalMinutes: 15 },
        }));
    });

    it('PATCH turning autoPull off triggers the live repo-preferences callback', async () => {
        writeRepoPreferences(tmpDir, 'my_work', { autoPull: { enabled: true, intervalMinutes: 15 } });
        const onRepoPreferencesChanged = vi.fn();
        const routes: Route[] = [];
        registerPreferencesRoutes(routes, tmpDir, undefined, onRepoPreferencesChanged);

        const found = findRoute(routes, 'PATCH', '/api/workspaces/my_work/preferences')!;
        const res = fakeRes();
        await found.route.handler(
            fakeReq('PATCH', { autoPull: { enabled: false, intervalMinutes: 15 } }),
            res,
            found.match,
        );

        expect(res.statusCode).toBe(200);
        expect(onRepoPreferencesChanged).toHaveBeenCalledWith('my_work', expect.objectContaining({
            autoPull: { enabled: false, intervalMinutes: 15 },
        }));
    });

    it('PATCH workItems GitHub polling prefs deep-merges owner/repo and triggers live callback', async () => {
        writeRepoPreferences(tmpDir, 'my_work', {
            workItems: {
                sync: {
                    github: {
                        owner: 'plusplusoneplusplus',
                        repo: 'shortcuts',
                        pollingEnabled: true,
                        pollIntervalMinutes: 5,
                    },
                },
            },
        });
        const onRepoPreferencesChanged = vi.fn();
        const routes: Route[] = [];
        registerPreferencesRoutes(routes, tmpDir, undefined, onRepoPreferencesChanged);

        const url = '/api/workspaces/my_work/preferences';
        const found = findRoute(routes, 'PATCH', url)!;
        const res = fakeRes();

        await found.route.handler(fakeReq('PATCH', {
            workItems: {
                sync: {
                    github: {
                        pollingEnabled: false,
                        pollIntervalMinutes: 10,
                    },
                },
            },
        }), res, found.match);

        expect(res.statusCode).toBe(200);
        expect(readRepoPreferences(tmpDir, 'my_work').workItems?.sync?.github).toEqual({
            owner: 'plusplusoneplusplus',
            repo: 'shortcuts',
            pollingEnabled: false,
            pollIntervalMinutes: 10,
        });
        expect(onRepoPreferencesChanged).toHaveBeenCalledWith('my_work', expect.objectContaining({
            workItems: {
                sync: {
                    github: {
                        owner: 'plusplusoneplusplus',
                        repo: 'shortcuts',
                        pollingEnabled: false,
                        pollIntervalMinutes: 10,
                    },
                },
            },
        }));
    });

    it.each([{ host: null }, { login: 42 }, { login: '' }])(
        'PATCH invalid GitHub auth selection stays unusable instead of restoring the previous selection: %j',
        async selection => {
            writeRepoPreferences(tmpDir, 'workspace-a', {
                workItems: { sync: { github: { host: 'github.example', login: 'account-a' } } },
            });
            const routes: Route[] = [];
            registerPreferencesRoutes(routes, tmpDir);
            const found = findRoute(routes, 'PATCH', '/api/workspaces/workspace-a/preferences')!;
            const res = fakeRes();
            await found.route.handler(fakeReq('PATCH', {
                workItems: { sync: { github: selection } },
            }), res, found.match);
            expect(res.statusCode).toBe(200);
            const github = readRepoPreferences(tmpDir, 'workspace-a').workItems?.sync?.github;
            if ('host' in selection) expect(github?.host).toBe('');
            if ('login' in selection) expect(github?.login).toBe('');
        },
    );

    it('PATCH workItems Azure Boards polling prefs preserves GitHub prefs and triggers live callback', async () => {
        writeRepoPreferences(tmpDir, 'my_work', {
            workItems: {
                sync: {
                    github: {
                        owner: 'plusplusoneplusplus',
                        repo: 'shortcuts',
                    },
                    azureBoards: {
                        project: 'Project Alpha',
                        pollingEnabled: true,
                        pollIntervalMinutes: 5,
                    },
                },
            },
        });
        const onRepoPreferencesChanged = vi.fn();
        const routes: Route[] = [];
        registerPreferencesRoutes(routes, tmpDir, undefined, onRepoPreferencesChanged);

        const url = '/api/workspaces/my_work/preferences';
        const found = findRoute(routes, 'PATCH', url)!;
        const res = fakeRes();

        await found.route.handler(fakeReq('PATCH', {
            workItems: {
                sync: {
                    azureBoards: {
                        project: 'Project Beta',
                        pollingEnabled: false,
                        pollIntervalMinutes: 10,
                    },
                },
            },
        }), res, found.match);

        expect(res.statusCode).toBe(200);
        expect(readRepoPreferences(tmpDir, 'my_work').workItems?.sync).toEqual({
            github: {
                owner: 'plusplusoneplusplus',
                repo: 'shortcuts',
            },
            azureBoards: {
                project: 'Project Beta',
                pollingEnabled: false,
                pollIntervalMinutes: 10,
            },
        });
        expect(onRepoPreferencesChanged).toHaveBeenCalledWith('my_work', expect.objectContaining({
            workItems: {
                sync: {
                    github: {
                        owner: 'plusplusoneplusplus',
                        repo: 'shortcuts',
                    },
                    azureBoards: {
                        project: 'Project Beta',
                        pollingEnabled: false,
                        pollIntervalMinutes: 10,
                    },
                },
            },
        }));
    });
});

// ============================================================================
// resolveDefaultModel
// ============================================================================

describe('readApprovalRequiredLlmTools', () => {
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-approval-tools-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('defaults to no approval when preferences are unset', () => {
        expect(readApprovalRequiredLlmTools(tmpDir, 'ws-1')).toEqual([]);
    });

    it('round-trips through writeRepoPreferences per workspace', () => {
        writeRepoPreferences(tmpDir, 'ws-1', { approvalRequiredLlmTools: ['send_to_conversation'] });
        expect(readApprovalRequiredLlmTools(tmpDir, 'ws-1')).toEqual(['send_to_conversation']);
        expect(readApprovalRequiredLlmTools(tmpDir, 'ws-2')).toEqual([]);
    });

    it('preserves a stored mcp_call opt-out and leaves other workspaces independent', () => {
        writeRepoPreferences(tmpDir, 'ws-1', { approvalOptOutLlmTools: ['mcp_call'] });
        expect(readApprovalRequiredLlmTools(tmpDir, 'ws-1')).toEqual([]);
        expect(readApprovalRequiredLlmTools(tmpDir, 'ws-2')).toEqual([]);
        expect(readRepoPreferences(tmpDir, 'ws-1').approvalOptOutLlmTools).toEqual(['mcp_call']);
    });

    it.each([[[]], [['mcp_call']]])('round-trips explicit approval %j without changing other tools', (approval) => {
        writeRepoPreferences(tmpDir, 'ws-1', toApprovalPreferences(['get_conversation', ...approval]));
        expect(readApprovalRequiredLlmTools(tmpDir, 'ws-1')).toEqual(['get_conversation', ...approval]);
        expect(readApprovalRequiredLlmTools(tmpDir, 'ws-2')).toEqual([]);
    });

    it('toApprovalPreferences stores mcp_call approval as an explicit choice', () => {
        expect(toApprovalPreferences(['get_conversation'])).toEqual({
            approvalRequiredLlmTools: ['get_conversation'], approvalOptOutLlmTools: [],
        });
        expect(toApprovalPreferences(['get_conversation', 'mcp_call'])).toEqual({
            approvalRequiredLlmTools: ['get_conversation', 'mcp_call'], approvalOptOutLlmTools: [],
        });
    });

    it('validation retains the mcp_call opt-out and filters invalid entries', () => {
        expect(validatePerRepoPreferences({ approvalOptOutLlmTools: ['mcp_call', 'mcp_call', 'browser', 3] })
            .approvalOptOutLlmTools).toEqual(['mcp_call']);
    });

    it('validation drops non-gateable, removed, duplicate, and non-string entries', () => {
        const validated = validatePerRepoPreferences({
            approvalRequiredLlmTools: ['ask_user', 'suggest_follow_ups', 'create_bug', 'get_conversation', 'get_conversation', 42, ''],
        });
        expect(validated.approvalRequiredLlmTools).toEqual(['get_conversation']);
    });
});

describe('resolveDefaultModel', () => {
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-resolve-model-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('returns undefined when no preferences are set', () => {
        expect(resolveDefaultModel(tmpDir, 'ws-1', 'task')).toBeUndefined();
    });

    it('returns repo-wide defaultModel when no per-mode override exists', () => {
        writeRepoPreferences(tmpDir, 'ws-1', { defaultModel: 'gpt-4' });
        expect(resolveDefaultModel(tmpDir, 'ws-1', 'task')).toBe('gpt-4');
    });

    it('returns per-mode override when set', () => {
        writeRepoPreferences(tmpDir, 'ws-1', {
            defaultModel: 'gpt-4',
            defaultModels: { task: 'claude-sonnet-4.6' },
        });
        expect(resolveDefaultModel(tmpDir, 'ws-1', 'task')).toBe('claude-sonnet-4.6');
    });

    it('falls back to repo-wide defaultModel for modes without override', () => {
        writeRepoPreferences(tmpDir, 'ws-1', {
            defaultModel: 'gpt-4',
            defaultModels: { task: 'claude-sonnet-4.6' },
        });
        expect(resolveDefaultModel(tmpDir, 'ws-1', 'ask')).toBe('gpt-4');
    });

    it('returns undefined when mode is omitted and no defaultModel is set', () => {
        writeRepoPreferences(tmpDir, 'ws-1', { defaultModels: { task: 'gpt-4' } });
        expect(resolveDefaultModel(tmpDir, 'ws-1')).toBeUndefined();
    });

    it('returns defaultModel when mode is omitted and defaultModel is set', () => {
        writeRepoPreferences(tmpDir, 'ws-1', { defaultModel: 'gpt-4' });
        expect(resolveDefaultModel(tmpDir, 'ws-1')).toBe('gpt-4');
    });

    it('per-mode override for schedule mode works', () => {
        writeRepoPreferences(tmpDir, 'ws-1', {
            defaultModel: 'gpt-4',
            defaultModels: { schedule: 'gpt-5-mini' },
        });
        expect(resolveDefaultModel(tmpDir, 'ws-1', 'schedule')).toBe('gpt-5-mini');
    });

    it('per-mode override for memory mode works', () => {
        writeRepoPreferences(tmpDir, 'ws-1', {
            defaultModel: 'gpt-4',
            defaultModels: { memory: 'claude-haiku-4.5' },
        });
        expect(resolveDefaultModel(tmpDir, 'ws-1', 'memory')).toBe('claude-haiku-4.5');
    });

    it('per-mode override for followUp mode works', () => {
        writeRepoPreferences(tmpDir, 'ws-1', {
            defaultModel: 'gpt-4',
            defaultModels: { followUp: 'gpt-5.4' },
        });
        expect(resolveDefaultModel(tmpDir, 'ws-1', 'followUp')).toBe('gpt-5.4');
    });
});

// ============================================================================
// maxRalphIterations validation
// ============================================================================

describe('validatePerRepoPreferences — maxRalphIterations', () => {
    it('accepts a valid integer in range', () => {
        expect(validatePerRepoPreferences({ maxRalphIterations: 25 }).maxRalphIterations).toBe(25);
    });

    it('accepts the lower bound (1)', () => {
        expect(validatePerRepoPreferences({ maxRalphIterations: 1 }).maxRalphIterations).toBe(1);
    });

    it('accepts the upper bound (200)', () => {
        expect(validatePerRepoPreferences({ maxRalphIterations: 200 }).maxRalphIterations).toBe(200);
    });

    it('rejects 0', () => {
        expect(validatePerRepoPreferences({ maxRalphIterations: 0 }).maxRalphIterations).toBeUndefined();
    });

    it('rejects negative integers', () => {
        expect(validatePerRepoPreferences({ maxRalphIterations: -5 }).maxRalphIterations).toBeUndefined();
    });

    it('rejects values above 200', () => {
        expect(validatePerRepoPreferences({ maxRalphIterations: 201 }).maxRalphIterations).toBeUndefined();
    });

    it('rejects non-integer numbers', () => {
        expect(validatePerRepoPreferences({ maxRalphIterations: 10.5 }).maxRalphIterations).toBeUndefined();
    });

    it('rejects NaN', () => {
        expect(validatePerRepoPreferences({ maxRalphIterations: NaN }).maxRalphIterations).toBeUndefined();
    });

    it('rejects Infinity', () => {
        expect(validatePerRepoPreferences({ maxRalphIterations: Infinity }).maxRalphIterations).toBeUndefined();
    });

    it('rejects strings', () => {
        expect(validatePerRepoPreferences({ maxRalphIterations: '25' as any }).maxRalphIterations).toBeUndefined();
    });

    it('round-trips through write and read', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-ralph-iter-'));
        try {
            writeRepoPreferences(tmpDir, 'r', { maxRalphIterations: 42 });
            expect(readRepoPreferences(tmpDir, 'r').maxRalphIterations).toBe(42);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });
});
