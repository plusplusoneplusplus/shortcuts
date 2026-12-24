/**
 * Fixture tests for schedule queue payload construction.
 *
 * These pin the exact payload shapes the executor enqueues for prompt (ask
 * and autopilot), Ralph, and script schedules, so extracting or changing the
 * builders cannot silently alter what reaches the queue.
 */

import { describe, it, expect } from 'vitest';
import {
    buildSchedulePromptTask,
    buildScheduleScriptTask,
    resolveScheduleExecutionKind,
} from '@plusplusoneplusplus/coc-native';
import { buildScheduleRalphTask } from '../../src/server/schedule/schedule-executor';
import type { ScheduleEntry, ScheduleRunRecord } from '../../src/server/schedule/schedule-manager-types';

const REPO_ID = 'ws-test';

function makeSchedule(overrides: Partial<ScheduleEntry> = {}): ScheduleEntry {
    return {
        id: 'sch_abc',
        name: 'Nightly',
        target: 'nightly.md',
        cron: '0 2 * * *',
        params: {},
        onFailure: 'notify',
        status: 'active',
        createdAt: '2026-03-01T00:00:00Z',
        ...overrides,
    };
}

function makeRun(): ScheduleRunRecord {
    return {
        id: 'run_abc',
        scheduleId: 'sch_abc',
        repoId: REPO_ID,
        startedAt: '2026-03-01T02:00:00Z',
        status: 'running',
        trigger: 'cron',
    };
}

function ctx(schedule: ScheduleEntry, defaultModel?: string) {
    return { repoId: REPO_ID, schedule, run: makeRun(), fire: { trigger: 'cron' as const }, defaultModel };
}

describe('resolveScheduleExecutionKind', () => {
    it('routes mode: ralph to the Ralph builder', () => {
        expect(resolveScheduleExecutionKind(makeSchedule({ mode: 'ralph' }))).toBe('ralph');
    });
});

describe('buildSchedulePromptTask', () => {
    it.each([REPO_ID, 'ws-other'])('builds the autopilot chat payload for %s', repoId => {
        expect(buildSchedulePromptTask({ ...ctx(makeSchedule()), repoId, run: { ...makeRun(), repoId } })).toEqual({
            type: 'chat',
            priority: 'normal',
            payload: {
                kind: 'chat',
                mode: 'autopilot',
                workspaceId: repoId,
                prompt: `Output folder: ~/.coc/repos/${repoId}/tasks\n\nFollow the instruction nightly.md.`,
                provider: undefined,
                context: {
                    files: ['nightly.md'],
                    scheduleId: 'sch_abc',
                    scheduleParams: {},
                },
                workingDirectory: '',
            },
            config: { model: undefined },
            displayName: '[Schedule] Nightly',
            repoId,
        });
    });
});

describe('buildScheduleRalphTask', () => {
    it('threads the session, goal, and schedule context into the iteration task', () => {
        const task = buildScheduleRalphTask(
            ctx(makeSchedule({ mode: 'ralph', params: { flavor: 'gap-loop' } }), 'claude-opus-5'),
            { sessionId: 'ralph-1', originalGoal: 'do the thing', maxIterations: 7 },
        );

        expect(task.displayName).toBe('[Schedule:Ralph] Nightly');
        expect(task.config).toEqual({ model: 'claude-opus-5' });
        const context = (task.payload as any).context;
        expect(context.ralph).toMatchObject({
            sessionId: 'ralph-1',
            originalGoal: 'do the thing',
            phase: 'executing',
            maxIterations: 7,
        });
        expect(context.scheduleId).toBe('sch_abc');
        expect(context.scheduleRunId).toBe('run_abc');
        expect(context.scheduleParams).toEqual({ flavor: 'gap-loop' });
    });
});

describe('buildScheduleScriptTask', () => {
    it('builds the run-script payload with an empty working directory by default', () => {
        expect(buildScheduleScriptTask(ctx(makeSchedule({ targetType: 'script', target: 'build.sh' }))))
            .toEqual({
                type: 'run-script',
                priority: 'normal',
                payload: {
                    kind: 'run-script',
                    script: 'build.sh',
                    workingDirectory: '',
                    scheduleId: 'sch_abc',
                },
                config: {},
                displayName: '[Schedule:script] Nightly',
                repoId: REPO_ID,
            });
    });
});
