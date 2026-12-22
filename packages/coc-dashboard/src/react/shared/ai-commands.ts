/**
 * Browser-safe AI command definitions for SPA menus.
 *
 * Keep this in the dashboard client instead of importing from forge/ai,
 * because that barrel also exports Node-only SDK modules.
 */
import { tr } from '../../i18n';

export interface DashboardAICommand {
    id: string;
    label: string;
    icon?: string;
    isCustomInput?: boolean;
}

export const DASHBOARD_AI_COMMANDS: readonly DashboardAICommand[] = [
    {
        id: 'clarify',
        label: tr('shared.clarify'),
        icon: '💡',
    },
    {
        id: 'go-deeper',
        label: tr('shared.goDeeper'),
        icon: '🔍',
    },
    {
        id: 'custom',
        label: tr('shared.custom2'),
        icon: '💬',
        isCustomInput: true,
    },
] as const;
