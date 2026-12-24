/**
 * What a task's frontmatter `status` means (was forge's `task-parser.ts`), and
 * the feature folder reads for from-feature prompts. coc-native scans the tree
 * and reads and parses the files.
 */

import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import { loadYaml, readFeatureFolder, type SelectedContext, type TaskStatus } from '@plusplusoneplusplus/coc-native';

const VALID_TASK_STATUSES: readonly TaskStatus[] = ['pending', 'in-progress', 'done', 'future'];

/** `status` from a task's frontmatter text; undefined when the YAML or value is invalid. */
export function parseTaskStatusFrontmatter(frontmatter: string): TaskStatus | undefined {
    try {
        const parsed = loadYaml(frontmatter) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object') {return undefined;}
        const status = parsed.status;
        return typeof status === 'string' && VALID_TASK_STATUSES.includes(status as TaskStatus)
            ? status as TaskStatus
            : undefined;
    } catch {
        return undefined;
    }
}

/** What a feature folder offers a from-feature prompt; an unusable `related.yaml` is logged and left out. */
export async function gatherFeatureContext(folderPath: string): Promise<SelectedContext> {
    const { relatedError, ...context } = await readFeatureFolder(folderPath);
    if (relatedError !== undefined) {
        getLogger().error(LogCategory.TASKS, `Error loading related items from ${folderPath}`, new Error(relatedError));
    }
    return context;
}
