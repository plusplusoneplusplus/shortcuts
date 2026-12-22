import type { RepoEventTrigger, ScheduleChatPolicy } from '@plusplusoneplusplus/coc-shared/coc';
import type { PromptSchedulePreset } from './schedulePresets';
import { tr } from '../../../i18n';

/** A starter for the New automation form: name, instructions and triggers. */
export interface AutomationTemplate {
    id: string;
    label: string;
    name: string;
    instructions: string;
    preset: PromptSchedulePreset;
    hour?: number;
    dayOfWeek?: string;
    events: RepoEventTrigger[];
    /** `one-per-item`: later events on the same PR or issue continue its chat. */
    chatPolicy?: ScheduleChatPolicy;
}

export const AUTOMATION_TEMPLATES: readonly AutomationTemplate[] = [
    {
        id: 'review-prs',
        label: tr('schedules.reviewNewPrs'),
        name: 'review-new-prs',
        instructions: 'Review the pull request named in the fire payload. Read its diff, check it against the repo\'s conventions and tests, '
            + 'and post a short review with concrete findings. Do not push changes.',
        preset: 'manual',
        events: [{ event: 'pull_request', actions: ['opened', 'ready_for_review'] }],
        chatPolicy: 'one-per-item',
    },
    {
        id: 'triage-issues',
        label: tr('schedules.triageNewIssues'),
        name: 'triage-new-issues',
        instructions: 'Triage the issue named in the fire payload: find the code it concerns, say whether it is a bug, a feature request '
            + 'or a question, suggest labels, and note any duplicates you find.',
        preset: 'manual',
        events: [{ event: 'issues', actions: ['opened'] }],
        chatPolicy: 'one-per-item',
    },
    {
        id: 'failed-ci',
        label: tr('schedules.explainFailedCiRuns'),
        name: 'explain-failed-ci',
        instructions: 'A workflow run named in the fire payload failed. Read its logs, find the first real error, and explain the likely '
            + 'cause and the fix. Do not push changes.',
        preset: 'manual',
        events: [{ event: 'workflow_run', actions: ['completed'], filters: [{ field: 'conclusion', op: 'equals', value: 'failure' }] }],
    },
    {
        id: 'weekly-summary',
        label: tr('schedules.weeklySummary'),
        name: 'weekly-summary',
        instructions: 'Summarize what changed in this repo over the past week: merged pull requests, notable commits and open risks. '
            + 'Keep it short and link each item.',
        preset: 'weekly',
        hour: 9,
        dayOfWeek: '1',
        events: [],
    },
];
