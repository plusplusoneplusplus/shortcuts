import { tr } from '../../i18n';

export interface TipContent {
    title: string;
    body: string;
}

export const TIPS: Record<string, TipContent> = {
    'memory-intro': {
        title: tr('tasks.aiMemory'),
        body: tr('tasks.memoryLetsAiRememberFactsAcross'),
    },
    'skills-intro': {
        title: tr('tasks.agentSkills'),
        body: tr('tasks.skillsExtendWhatAiCanDo'),
    },
    'admin-intro': {
        title: tr('tasks.dashboardSettings'),
        body: tr('tasks.configureAiProvidersManageDataExports'),
    },
};
