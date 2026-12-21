/**
 * The Claude session settings through the addon
 * (`rust/core/src/claude/options.rs`; unit tests in `options/tests.rs`).
 */

import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { claudeStopsAfterTool, normalizeClaudeToolName, planClaudeSession } from '../src/index';

describe('planClaudeSession', () => {
    it('maps model, effort and permissions', () => {
        const plan = planClaudeSession({ model: 'claude-sonnet-4.6', reasoningEffort: 'HIGH', mode: 'autopilot' });
        expect(plan).toMatchObject({
            model: 'claude-sonnet-4-6',
            effort: 'high',
            permissionMode: 'bypassPermissions',
            allowDangerouslySkipPermissions: true,
            askModeAllowedTools: [],
            guardsAskModeShell: false,
        });
        const ask = planClaudeSession({ model: 'gpt-5', reasoningEffort: 'max', dangerousCommandGuard: true });
        expect(ask.model).toBeUndefined();
        expect(ask.effort).toBeUndefined();
        expect(ask).toMatchObject({
            permissionMode: 'acceptEdits',
            allowDangerouslySkipPermissions: false,
            askModeAllowedTools: ['WebFetch', 'WebSearch'],
            guardsAskModeShell: true,
        });
        expect(planClaudeSession({}).askModeAllowedTools).toEqual(['Bash', 'WebFetch', 'WebSearch']);
    });

    it('adds CoC home and temp and sandboxes writes only with read-only folders', () => {
        const work = path.resolve('repo');
        const ro = path.resolve('ro');
        const coc = path.join(os.homedir(), '.coc');
        const open = planClaudeSession({ workingDirectory: work });
        expect(open.additionalDirectories).toEqual([coc, os.tmpdir()]);
        expect(open.sandbox).toBeUndefined();
        const locked = planClaudeSession({ workingDirectory: work, readOnlyDirectories: [ro] });
        expect(locked.additionalDirectories).toEqual([coc, os.tmpdir()]);
        const rule = process.platform === 'win32'
            ? '//' + ro.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_: string, d: string) => d.toLowerCase()) + '/**'
            : `/${ro}/**`;
        expect(locked.readOnlyAllowRules).toEqual([`Read(${rule})`]);
        expect(locked.readOnlyDenyRules).toEqual([`Edit(${rule})`]);
        expect(locked.sandbox).toEqual({ allowWrite: [work, coc, os.tmpdir()], denyWrite: [ro] });
    });

    it('blocks the native question tool when ask_user is offered, then excluded tools once', () => {
        expect(planClaudeSession({ toolNames: ['search', 'ask_user'] }).disallowedTools).toEqual(['AskUserQuestion']);
        expect(planClaudeSession({ toolNames: ['ask_user'], excludedTools: ['Bash', 'Edit', 'Bash', 'AskUserQuestion'] }).disallowedTools)
            .toEqual(['AskUserQuestion', 'Bash', 'Edit']);
        expect(planClaudeSession({}).disallowedTools).toEqual([]);
    });

    it('replaces or appends the system prompt', () => {
        expect(planClaudeSession({ systemMessage: 'x', systemMessageMode: 'replace' }).systemPrompt).toEqual({ text: 'x', mode: 'replace' });
        expect(planClaudeSession({ systemMessage: 'x' }).systemPrompt).toEqual({ text: 'x', mode: 'append' });
        expect(planClaudeSession({ systemMessage: ' ' }).systemPrompt).toBeUndefined();
    });
});

describe('Claude tool names', () => {
    it('normalizes bridged and sub-agent names and stops after follow-ups', () => {
        expect(normalizeClaudeToolName('mcp__coc_llm_tools__ask_user')).toBe('ask_user');
        expect(normalizeClaudeToolName('Agent')).toBe('task');
        expect(normalizeClaudeToolName('TaskOutput')).toBe('read_agent');
        expect(claudeStopsAfterTool('mcp__coc_llm_tools__suggest_follow_ups', false)).toBe(true);
        expect(claudeStopsAfterTool('suggest_follow_ups', true)).toBe(false);
        expect(claudeStopsAfterTool(undefined, false)).toBe(false);
    });
});
