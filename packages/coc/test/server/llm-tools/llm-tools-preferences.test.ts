/**
 * Tests for:
 * - validatePerRepoPreferences with disabledLlmTools
 * - readRepoPreferences/writeRepoPreferences with disabledLlmTools
 * - applyLlmToolPreferences (coc-native)
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    validatePerRepoPreferences,
    readEffectiveDisabledLlmTools,
    readRepoPreferences,
    writeRepoPreferences,
} from '../../../src/server/preferences-handler';
import { getEffectiveDefaultDisabledTools } from '../../../src/server/llm-tools/llm-tool-registry';
import { applyLlmToolPreferences } from '@plusplusoneplusplus/coc-native';

// ============================================================================
// validatePerRepoPreferences — disabledLlmTools
// ============================================================================

describe('validatePerRepoPreferences — disabledLlmTools', () => {
    it('validates a valid disabledLlmTools array', () => {
        const result = validatePerRepoPreferences({
            disabledLlmTools: ['tavily_web_search', 'memory'],
        });
        expect(result.disabledLlmTools).toEqual(['tavily_web_search', 'memory']);
    });

    it('filters stale removed tool names from disabledLlmTools', () => {
        const result = validatePerRepoPreferences({
            disabledLlmTools: ['tavily_web_search', 'create_bug', 'memory'],
        });
        expect(result.disabledLlmTools).toEqual(['tavily_web_search', 'memory']);
    });

    it('ignores disabledLlmTools when not an array', () => {
        const result = validatePerRepoPreferences({
            disabledLlmTools: 'not_an_array',
        });
        expect(result.disabledLlmTools).toBeUndefined();
    });
});

// ============================================================================
// readRepoPreferences / writeRepoPreferences — disabledLlmTools round-trip
// ============================================================================

describe('readRepoPreferences / writeRepoPreferences — disabledLlmTools', () => {
    let tmpDir: string;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-tools-prefs-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('round-trips disabledLlmTools through write/read', () => {
        const wsId = 'test-ws-1';
        writeRepoPreferences(tmpDir, wsId, {
            disabledLlmTools: ['tavily_web_search', 'memory'],
        });
        const prefs = readRepoPreferences(tmpDir, wsId);
        expect(prefs.disabledLlmTools).toEqual(['tavily_web_search', 'memory']);
    });

    it('returns undefined for disabledLlmTools when not set', () => {
        const wsId = 'test-ws-3';
        writeRepoPreferences(tmpDir, wsId, {
            lastModel: 'gpt-4',
        });
        const prefs = readRepoPreferences(tmpDir, wsId);
        expect(prefs.disabledLlmTools).toBeUndefined();
    });

    it('preserves other fields alongside disabledLlmTools', () => {
        const wsId = 'test-ws-4';
        writeRepoPreferences(tmpDir, wsId, {
            lastModel: 'gpt-4',
            disabledLlmTools: ['ask_user'],
        });
        const prefs = readRepoPreferences(tmpDir, wsId);
        expect(prefs.lastModel).toBe('gpt-4');
        expect(prefs.disabledLlmTools).toEqual(['ask_user']);
    });
});

// ============================================================================
// readEffectiveDisabledLlmTools
// ============================================================================

describe('readEffectiveDisabledLlmTools', () => {
    let tmpDir: string;
    const wsId = 'test-ws-effective';

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-tools-effective-'));
    });

    afterEach(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('uses registry defaults without saved preferences', () => {
        expect(readEffectiveDisabledLlmTools(tmpDir, wsId)).toEqual(getEffectiveDefaultDisabledTools());
    });

    it('lets an explicit empty repo preference enable every tool', () => {
        writeRepoPreferences(tmpDir, wsId, { disabledLlmTools: [] });

        expect(readEffectiveDisabledLlmTools(tmpDir, wsId)).toEqual([]);
    });

    it('uses defaults for an unset tool preference', () => {
        writeRepoPreferences(tmpDir, wsId, { filesViewMode: 'tree' });

        expect(readEffectiveDisabledLlmTools(tmpDir, wsId)).toContain('tavily_web_search');
        expect(readRepoPreferences(tmpDir, wsId).disabledLlmTools).toBeUndefined();
    });

    it('isolates explicit tool choices from other workspaces', () => {
        writeRepoPreferences(tmpDir, wsId, { disabledLlmTools: ['sentinel_jobs'] });
        writeRepoPreferences(tmpDir, 'other', { disabledLlmTools: ['tavily_web_search'] });

        expect(readEffectiveDisabledLlmTools(tmpDir, wsId)).toEqual(['sentinel_jobs']);
        expect(readEffectiveDisabledLlmTools(tmpDir, 'other')).toEqual(['tavily_web_search']);
        expect(readEffectiveDisabledLlmTools(tmpDir, 'fresh')).toEqual(getEffectiveDefaultDisabledTools());
        expect(readRepoPreferences(tmpDir, 'fresh')).toEqual({});
    });

    it('filters stale create_bug from explicit repo preferences', () => {
        fs.mkdirSync(path.join(tmpDir, 'repos', wsId), { recursive: true });
        fs.writeFileSync(
            path.join(tmpDir, 'repos', wsId, 'preferences.json'),
            JSON.stringify({ disabledLlmTools: ['create_bug', 'ask_user'] }),
        );

        expect(readEffectiveDisabledLlmTools(tmpDir, wsId)).toEqual(['ask_user']);
    });
});

// ============================================================================
// applyLlmToolPreferences
// ============================================================================

describe('applyLlmToolPreferences', () => {
    const makeTool = (name: string) => ({
        name,
        description: `${name} desc`,
        parameters: {},
        handler: async () => ({}),
    });

    it('filters tools by disabled list', () => {
        const addons = [
            { tools: [makeTool('suggest_follow_ups')], suffix: ' A' },
            { tools: [makeTool('tavily_web_search')], suffix: ' B' },
            { tools: [makeTool('memory')], suffix: ' C' },
        ];
        const result = applyLlmToolPreferences(addons, ['tavily_web_search']);
        expect(result.tools.map(t => t.name)).toEqual(['suggest_follow_ups', 'memory']);
        expect(result.toolGuidance).toBe(' A C');
    });

    it('uses default disabled list when undefined', () => {
        const addons = [
            { tools: [makeTool('suggest_follow_ups')], suffix: ' A' },
            { tools: [makeTool('tavily_web_search')], suffix: ' B' },
        ];
        const result = applyLlmToolPreferences(addons, undefined);
        expect(result.tools.map(t => t.name)).toEqual(['suggest_follow_ups']);
        expect(result.toolGuidance).toBe(' A');
    });

    it('removes suffix when all tools from an addon are disabled', () => {
        const addons = [
            { tools: [makeTool('suggest_follow_ups')], suffix: ' A' },
            { tools: [makeTool('tavily_web_search')], suffix: ' B' },
        ];
        const result = applyLlmToolPreferences(addons, ['tavily_web_search']);
        expect(result.toolGuidance).toBe(' A');
    });

    it('handles addon with multiple tools — partial filtering', () => {
        const addons = [
            { tools: [makeTool('search_conversations'), makeTool('get_conversation')], suffix: ' X' },
        ];
        const result = applyLlmToolPreferences(addons, ['get_conversation']);
        expect(result.tools.map(t => t.name)).toEqual(['search_conversations']);
        expect(result.toolGuidance).toBe(' X');
    });
});
