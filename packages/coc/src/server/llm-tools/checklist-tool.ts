/**
 * `update_checklist` tool: the AI keeps a short progress checklist for the
 * work it is doing. Each call replaces the whole list; the dashboard reads the
 * latest successful call from the transcript and shows it as a checklist card,
 * so nothing else is stored.
 */

import { nativeTool } from './native-tool';

export interface ChecklistArgs {
    title?: string;
    steps: Array<{ text: string; status: 'done' | 'in_progress' | 'pending' }>;
}

export const createChecklistTool = () => nativeTool<ChecklistArgs>('update_checklist', { sync: true, served: true });
