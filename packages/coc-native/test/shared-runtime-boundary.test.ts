import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import * as tasks from 'browser-runtime/task-kinds';
import * as restart from 'browser-runtime/restart-resume';
import * as residual from 'browser-runtime/residual-tasks';
import * as activity from 'browser-runtime/tool-activity-status';
import * as checklist from 'browser-runtime/agent-checklist';
import * as folders from 'browser-runtime/chat-folder-validation';
import * as drafts from 'browser-runtime/ask-user-textarea';
import * as sandbox from 'browser-runtime/sandbox-closed';
import * as native from '../src/shared-runtime';
import { renderRuntimeConstants } from '../scripts/shared-runtime-constants.mjs';

describe('Rust lifecycle helpers match dashboard logic', () => {
    it('preserves task context validation and stopped/restart state rules', () => {
        for (const value of [
            undefined, null, [], '', {}, { prId: '' }, { prId: 12, repoId: '  ws  ', prNumber: 2 },
            { prId: '  3  ', prTitle: 'title', originId: 'origin', extra: 'ignored' },
            { prId: Number.POSITIVE_INFINITY }, { prId: Number.NaN },
            { commitHash: ' abc ', commitMessage: '  Message  ' },
            { commitHash: 5 }, { commitHash: 'abc', commitMessage: '' },
        ]) {
            expect(native.readCommitChatContext(value)).toEqual(tasks.readCommitChatContext(value));
            expect(native.readPullRequestChatContext(value)).toEqual(tasks.readPullRequestChatContext(value));
        }
        for (const metadata of [
            undefined, null, {}, { restartResume: {} },
            { restartResume: { wakeupId: '', firesAt: '', attempt: 0 } },
            { restartResume: { wakeupId: 'wake', firesAt: 'date', attempt: 1, fired: true } },
            { restartResume: { wakeupId: 'wake', firesAt: 'date', attempt: 1, extra: 'kept' } },
            { restartResume: { wakeupId: 'wake', firesAt: 'date', attempt: Number.NaN } },
        ]) {
            expect(native.readRestartResumeState(metadata)).toBe(restart.readRestartResumeState(metadata));
            for (const status of [undefined, 'failed', 'running', 'completed']) {
                expect(native.readPendingRestartResume(metadata, status)).toEqual(restart.readPendingRestartResume(metadata, status));
            }
        }
        for (const state of [null, [], {}, { resumable: true }, { resumable: false, reason: 'strict-resume-failed' },
            { resumable: false, reason: 'strict-resume-failed', message: '  Custom  ' }, { resumable: false, reason: 'other' }]) {
            const source = { metadata: { stoppedChatResume: state } };
            expect(native.getStoppedChatResumeState(source)).toEqual(tasks.getStoppedChatResumeState(source));
            expect(native.getStoppedChatResumeUnavailableMessage(source)).toEqual(tasks.getStoppedChatResumeUnavailableMessage(source));
        }
        expect(Object.values(native.TaskDefs)).toEqual(Object.values(tasks.TaskDefs));
        expect(native.VISIBLE_TASK_TYPE_LABELS).toEqual(tasks.VISIBLE_TASK_TYPE_LABELS);
        expect([...native.VALID_ENQUEUE_TYPES]).toEqual([...tasks.VALID_ENQUEUE_TYPES]);
        for (const kind of ['chat', 'run-workflow', 'run-script', 'dream-run', 'pr-classification', 'unknown']) {
            expect(native.getTaskDef(kind)).toEqual(tasks.getTaskDef(kind));
        }
    });

    it('matches provider checklists including incomplete snapshots and task updates', () => {
        const calls = [
            { id: 'a', name: 'update_checklist', status: 'completed', args: { title: '  work ', steps: [
                { text: '  Build ', status: 'in_progress' }, { text: 'Test', status: 'pending' }, { text: '', status: 'done' },
            ] } },
            { id: 'b', name: 'TodoWrite', status: 'completed', args: JSON.stringify({ todos: [
                { content: 'Test', activeForm: 'Testing', status: 'in_progress' }, { content: 'Ship', status: 'blocked' },
            ] }) },
            { id: 'c', name: 'todo_list', status: 'completed', args: { items: [
                { text: 'Done', completed: true }, { text: '' }, { text: 'Current', completed: false }, { text: 'Later', completed: false },
            ] } },
            { id: 'd', toolName: 'mcp__coc_llm_tools__update_todos', status: 'completed', args: { todos: [
                { title: 'Task', status: 'active' }, { description: 'Next', status: 'other' },
            ] } },
            { id: 'e', name: 'TaskCreate', args: { subject: '  Build ', activeForm: 'Building' }, result: 'Task #1 created' },
            { id: 'f', name: 'TaskUpdate', args: { taskId: '1', status: 'in_progress' } },
            { id: 'g', name: 'TaskUpdate', args: { taskId: '1', status: 'completed' } },
            { id: 'h', name: 'TaskUpdate', args: { taskId: '1', status: 'deleted' } },
        ];
        for (const call of calls) {
            expect(native.isChecklistToolName(call.toolName ?? call.name)).toBe(checklist.isChecklistToolName(call.toolName ?? call.name));
            expect(native.checklistFromCall(call)).toEqual(checklist.checklistFromCall(call));
        }
        for (let end = 0; end <= calls.length; end++) {
            const turns = [{ role: 'user', toolCalls: calls }, { role: 'assistant', toolCalls: calls.slice(0, end) }];
            expect(native.latestChecklist(turns)).toEqual(checklist.latestChecklist(turns));
            expect(native.currentChecklistStep(turns)).toEqual(checklist.currentChecklistStep(turns));
            const timelines = [{ role: 'assistant', timeline: calls.slice(0, end).map(toolCall => ({ toolCall })) }];
            expect(native.latestChecklist(timelines)).toEqual(checklist.latestChecklist(timelines));
        }
        const completed = { ...calls[0], args: { steps: [{ text: 'Done', status: 'done' }] } };
        expect(native.latestChecklist([{ role: 'assistant', toolCalls: [completed] }, { role: 'assistant' }])).toBeNull();
    });

    it('preserves tool activity and residual status strings', () => {
        const names = ['report_intent', 'bash', 'Bash', 'powershell', 'task', 'view', 'Edit', 'rg', 'web_fetch', 'unknown', 'mcp__provider__custom', 'coc_llm_tools-view', 'mcp__coc_llm_tools__bash', undefined];
        for (const name of names) {
            for (const args of [undefined, {}, { description: '  Working; ', command: ' npm test && npm build ' },
                { command: 'node test.js ; exit' }, { path: 'a\\b/file.ts' }, { query: '  text\n pattern ' },
                { url: 'https://example.com:8443/path' }, { url: 'invalid url' }, { description: 'x'.repeat(200) },
                { description: '\u0085 Keep \u0085' }, { description: 'x'.repeat(109) + '\u{1f600}'.repeat(9) }]) {
                expect(native.toolActivityStatus(name, args), JSON.stringify({ name, args })).toBe(activity.toolActivityStatus(name, args));
            }
        }
        for (const tasks of [[], [{}], [{ type: 'bash' }], [{ description: '  Build ' }], Array.from({ length: 6 }, (_, i) => ({ description: `Task ${i}` }))]) {
            const actual = native.formatResidualTasksStatus(tasks);
            expect(actual).toBe(residual.formatResidualTasksStatus(tasks));
            expect(native.isResidualTasksStatus(actual)).toBe(true);
        }
    });

    it('keeps draft/folder validation limits and closed-sandbox wording', () => {
        for (const value of [undefined, null, 1, {}, '', '  Folder\nname ', 'x'.repeat(60), 'x'.repeat(61), '\u{1f600}'.repeat(31)]) {
            expect(native.normalizeChatFolderName(value)).toEqual(folders.normalizeChatFolderName(value));
            expect(native.normalizeChatFolderColor(value)).toEqual(folders.normalizeChatFolderColor(value));
            expect(native.textareaAnswerError(value)).toBe(drafts.textareaAnswerError(value));
        }
        for (const value of ['purple','green','blue','RED','x'.repeat(32768),'x'.repeat(32769), '\u{1f600}'.repeat(8200)]) {
            expect(native.textareaAnswerError(value)).toBe(drafts.textareaAnswerError(value));
            expect(native.normalizeChatFolderColor(value)).toEqual(folders.normalizeChatFolderColor(value));
            expect(native.clampChatFolderNameInput(value)).toBe(folders.clampChatFolderNameInput(value));
        }
        expect(native.clampChatFolderNameInput('x'.repeat(59) + '\u{1f600}'))
            .toBe(folders.clampChatFolderNameInput('x'.repeat(59) + '\u{1f600}'));
        for (const answer of ['', 'draft', 'a\r\nb']) for (const defaults of [undefined, '', 'a\nb', ['draft']]) {
            expect(native.isDraftEdited(answer, defaults)).toBe(drafts.isDraftEdited(answer, defaults));
        }
        for (const value of [undefined, null, '', 'Other error', sandbox.SANDBOX_CLOSED_MESSAGE,
            'Error: Copilot SDK error: Working directory /data/sandboxes/sb1234/repo does not exist or is not a directory.',
            'Working directory C:\\data\\sandboxes\\sb1234\\repo does not exist or is not a directory.']) {
            expect(native.plainChatFailure(value)).toBe(sandbox.plainChatFailure(value));
            expect(native.isSandboxClosedFailure(value)).toBe(sandbox.isSandboxClosedFailure(value));
        }
    });

    it('generates data-only browser constants and contracts from Rust', () => {
        const addon = native.loadNativeRuntime();
        const expected = renderRuntimeConstants(JSON.parse(addon.runtimeHelperConstants()),
            fs.readFileSync(path.join(__dirname, '../src/native-bindings.ts'), 'utf8'));
        expect(fs.readFileSync(path.join(__dirname, '../src/generated-runtime-constants.ts'), 'utf8')).toBe(expected);
        expect(fs.readFileSync(path.join(__dirname, '../../coc-shared/src/coc/generated-runtime-types.ts'), 'utf8')).toBe(expected);
        expect(expected).not.toMatch(/\bimport\b/);
    });
});
