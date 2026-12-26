/**
 * Tests for preferences storage, validation and merge policy, and the
 * live effects of a change of a workspace's preferences.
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
    validatePerRepoPreferences,
    validateGlobalPreferences,
    readApprovalRequiredLlmTools,
    applyGlobalPreferencesPatch,
    PREFERENCES_FILE_NAME,
} from '../../src/server/preferences-handler';
import { getRepoDataPath } from '../../src/server/paths';
import type { PreferencesFile } from '../../src/server/preferences-handler';
import type { PerRepoPreferences } from '../../src/server/preferences-handler';
import { applyRepoPreferencesLiveEffects } from '../../src/server/preferences/live-effects';
import type { SyncEngine } from '../../src/server/sync/sync-engine';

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

    it('round-trips full PreferencesFile', () => {
        const data: PreferencesFile = {
            global: { theme: 'dark', diffWordWrap: true },
        };
        writePreferences(tmpDir, data);
        const result = readPreferences(tmpDir);
        expect(result.global?.theme).toBe('dark');
        expect(result.global?.diffWordWrap).toBe(true);

        writeRepoPreferences(tmpDir, 'repo-1', { lastModel: 'gpt-4', lastDepth: 'deep' });
        const repoResult = readRepoPreferences(tmpDir, 'repo-1');
        expect(repoResult.lastModel).toBe('gpt-4');
        expect(repoResult.lastDepth).toBe('deep');
    });

    it('reads missing and corrupt repo preferences as empty', () => {
        expect(readRepoPreferences(tmpDir, 'repo-1')).toEqual({});

        const repoPrefsPath = path.join(tmpDir, 'repos', 'repo-1', 'preferences.json');
        fs.mkdirSync(path.dirname(repoPrefsPath), { recursive: true });
        fs.writeFileSync(repoPrefsPath, '{{invalid', 'utf-8');
        expect(readRepoPreferences(tmpDir, 'repo-1')).toEqual({});
    });

    it('keeps a known language and drops others', () => {
        writePreferences(tmpDir, { global: { theme: 'dark', language: 'zh-Hans' } });
        expect(readPreferences(tmpDir).global).toEqual({ theme: 'dark', language: 'zh-Hans' });
        fs.writeFileSync(path.join(tmpDir, 'preferences.json'), JSON.stringify({ global: { theme: 'dark', language: 'xx' } }));
        expect(readPreferences(tmpDir).global).toEqual({ theme: 'dark' });
    });

    it('multiple repos are stored independently', () => {
        writeRepoPreferences(tmpDir, 'repo-a', { lastModel: 'gpt-4' });
        writeRepoPreferences(tmpDir, 'repo-b', { lastModel: 'claude-3' });
        const loadedA = readRepoPreferences(tmpDir, 'repo-a');
        const loadedB = readRepoPreferences(tmpDir, 'repo-b');
        expect(loadedA.lastModel).toBe('gpt-4');
        expect(loadedB.lastModel).toBe('claude-3');
    });
});

// ============================================================================
// Unit Tests — validateGlobalPreferences
// ============================================================================

describe('validateGlobalPreferences', () => {
    // -- pinnedScopes field --

    it('accepts a repo pin whose key is itself a `workspace:<id>` group key', () => {
        const result = validateGlobalPreferences({ pinnedScopes: ['repo:workspace:ws-1'] });
        expect(result.pinnedScopes).toEqual(['repo:workspace:ws-1']);
    });

    // -- activityFilters field --

    it('silently drops statusFilter and typeFilter from global activityFilters', () => {
        const result = validateGlobalPreferences({ activityFilters: { statusFilter: 'running', workspace: 'ws-1', typeFilter: 'chat' } });
        expect(result.activityFilters).toEqual({ workspace: 'ws-1' });
    });
});

// ============================================================================
// What a change of a repo's preferences starts here
// ============================================================================

describe('applyRepoPreferencesLiveEffects', () => {
    const apply = (preferences: PerRepoPreferences, syncChanged: boolean) => {
        const start = vi.fn().mockResolvedValue(undefined);
        const onRepoPreferencesChanged = vi.fn();
        applyRepoPreferencesLiveEffects({
            workspaceId: 'my_life', preferences, syncChanged, onRepoPreferencesChanged,
            getSyncEngine: id => (id === 'my_life' ? { start } as unknown as SyncEngine : undefined),
        });
        expect(onRepoPreferencesChanged).toHaveBeenCalledWith('my_life', preferences);
        return start.mock.calls;
    };

    it('starts the sync engine with the remote and interval, 30 minutes when none is set', () => {
        expect(apply({ sync: { gitRemote: 'git@github.com:u/notes.git', intervalMinutes: 10 } }, true)).toEqual([['git@github.com:u/notes.git', 10]]);
        expect(apply({ sync: { gitRemote: 'git@github.com:u/notes.git' } }, true)).toEqual([['git@github.com:u/notes.git', 30]]);
        expect(apply({ sync: { gitRemote: '' } }, true)).toEqual([['', 30]]);
    });

    it('leaves the sync engine alone when its settings are the same, or none', () => {
        expect(apply({ sync: { gitRemote: 'r' }, autoPull: { enabled: true, intervalMinutes: 15 } }, false)).toEqual([]);
        expect(apply({}, true)).toEqual([]);
    });

    it('needs no sync engine', () => {
        expect(() => applyRepoPreferencesLiveEffects({ workspaceId: 'x', preferences: { sync: { gitRemote: 'r' } }, syncChanged: true })).not.toThrow();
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

    it('preserves a stored mcp_call opt-out and leaves other workspaces independent', () => {
        writeRepoPreferences(tmpDir, 'ws-1', { approvalOptOutLlmTools: ['mcp_call'] });
        expect(readApprovalRequiredLlmTools(tmpDir, 'ws-1')).toEqual([]);
        expect(readApprovalRequiredLlmTools(tmpDir, 'ws-2')).toEqual([]);
        expect(readRepoPreferences(tmpDir, 'ws-1').approvalOptOutLlmTools).toEqual(['mcp_call']);
    });

    it.each([[[]], [['mcp_call']]])('round-trips explicit approval %j without changing other tools', (approval) => {
        writeRepoPreferences(tmpDir, 'ws-1', { approvalRequiredLlmTools: ['get_conversation', ...approval], approvalOptOutLlmTools: [] });
        expect(readApprovalRequiredLlmTools(tmpDir, 'ws-1')).toEqual(['get_conversation', ...approval]);
        expect(readApprovalRequiredLlmTools(tmpDir, 'ws-2')).toEqual([]);
    });

    it('validation drops non-gateable, removed, duplicate, and non-string entries', () => {
        const validated = validatePerRepoPreferences({
            approvalRequiredLlmTools: ['ask_user', 'suggest_follow_ups', 'create_bug', 'get_conversation', 'get_conversation', 42, ''],
        });
        expect(validated.approvalRequiredLlmTools).toEqual(['get_conversation']);
    });
});

// ============================================================================
// maxRalphIterations validation
// ============================================================================
