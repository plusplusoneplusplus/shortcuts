import { describe, expect, it } from 'vitest';
import { toolActivityStatus } from '../../src/coc/tool-activity-status';

describe('toolActivityStatus', () => {
    it('phrases a shell call by its description, as status (regression: Copilot bash description)', () => {
        expect(toolActivityStatus('bash', { command: 'npm run build:native:debug &', description: 'Run the native build (debug) in the background; heavy.' }))
            .toBe('Running: Run the native build (debug) in the background; heavy');
    });

    it('falls back to the first command of a shell call without a description', () => {
        expect(toolActivityStatus('Bash', { command: 'cargo test -p coc-base && cargo clippy' })).toBe('Running: cargo test -p coc-base');
        expect(toolActivityStatus('bash', {})).toBe('Running a command');
    });

    it('names files, searches, fetches and other tools briefly', () => {
        expect(toolActivityStatus('view', { path: 'packages/coc/src/server/index.ts' })).toBe('Reading index.ts');
        expect(toolActivityStatus('Edit', { file_path: 'C:\\repo\\src\\a.ts' })).toBe('Editing a.ts');
        expect(toolActivityStatus('grep', { pattern: 'liveStatus' })).toBe('Searching: liveStatus');
        expect(toolActivityStatus('web_fetch', { url: 'https://example.com/docs/x' })).toBe('Fetching example.com');
        expect(toolActivityStatus('task', { description: 'Explore the store' })).toBe('Subagent: Explore the store');
        expect(toolActivityStatus('mcp__coc_llm_tools__create_pull_request', {})).toBe('Using create_pull_request');
    });

    it('says nothing for status, todo and epilogue tools', () => {
        for (const name of ['report_intent', 'update_todos', 'TodoWrite', 'TaskUpdate', 'mcp__coc_llm_tools__suggest_follow_ups', 'react', 'read_bash', undefined]) {
            expect(toolActivityStatus(name, { intent: 'x', description: 'y' })).toBeNull();
        }
    });

    it('clips long lines', () => {
        const text = toolActivityStatus('bash', { description: 'x'.repeat(300) })!;
        expect(text.length).toBeLessThanOrEqual(120);
        expect(text.endsWith('…')).toBe(true);
    });
});
