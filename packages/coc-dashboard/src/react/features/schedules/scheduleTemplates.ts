import { TaskDefs } from '@plusplusoneplusplus/coc-shared/coc';

interface ScheduleTemplateParam {
    key: string;
    placeholder: string;
    type?: 'text';
}

export interface ScheduleTemplate {
    id: string;
    label: string;
    emoji: string;
    name: string;
    target: string;
    targetType?: 'prompt' | 'script';
    cronExpr: string;
    intervalValue: string;
    intervalUnit: string;
    mode: 'cron' | 'interval';
    params: ScheduleTemplateParam[];
    hint: string;
}

export const SCHEDULE_TEMPLATES: ScheduleTemplate[] = [
    {
        id: TaskDefs.runScript.kind,
        label: 'Script',
        emoji: '🖥️',
        name: 'Run Script',
        target: '',
        targetType: 'script',
        cronExpr: '0 * * * *',
        intervalValue: '1',
        intervalUnit: 'hours',
        mode: 'cron',
        params: [
            { key: 'workingDirectory', placeholder: '.' },
        ],
        hint: 'Enter a prompt text or shell command to execute on the schedule.',
    },
    {
        id: 'notes-auto-commit',
        label: 'Notes auto-commit',
        emoji: '📝',
        name: 'Notes Auto-Commit',
        target: '',
        targetType: 'script',
        cronExpr: '*/30 * * * *',
        intervalValue: '30',
        intervalUnit: 'minutes',
        mode: 'interval',
        params: [],
        hint: 'Periodically commit changes in the notes git repo. Enable via the one-click button in the schedule list, or create manually here.',
    },
];
