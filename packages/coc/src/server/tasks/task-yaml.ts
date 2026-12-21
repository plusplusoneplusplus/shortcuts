/**
 * The YAML half of the task scan and of from-feature prompts (was forge's
 * `task-parser.ts` and `related-items-loader.ts`). coc-native scans the tree
 * and reads the files; js-yaml reads frontmatter `status` and `related.yaml`
 * here.
 */

import * as yaml from 'js-yaml';
import { getLogger, LogCategory } from '@plusplusoneplusplus/coc-core';
import {
    getFullTaskHierarchy, readFeatureFolder, scanTaskArchiveFolder,
    type TaskFolder, type TaskStatus,
} from '@plusplusoneplusplus/coc-native';

export const VALID_TASK_STATUSES: readonly TaskStatus[] = ['pending', 'in-progress', 'done', 'future'];

/** `status` from a task's frontmatter text; undefined when the YAML or value is invalid. */
export function parseTaskStatusFrontmatter(frontmatter: string): TaskStatus | undefined {
    try {
        const parsed = yaml.load(frontmatter) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object') {return undefined;}
        const status = parsed.status;
        return typeof status === 'string' && VALID_TASK_STATUSES.includes(status as TaskStatus)
            ? status as TaskStatus
            : undefined;
    } catch {
        return undefined;
    }
}

/** The active task tree under `tasksFolder`, statuses read from frontmatter. */
export function scanTaskHierarchy(tasksFolder: string): Promise<TaskFolder> {
    return getFullTaskHierarchy(tasksFolder, parseTaskStatusFrontmatter);
}

/** The `archive` folder as one navigable node, statuses read from frontmatter. */
export function scanArchiveFolder(archiveDir: string): Promise<TaskFolder> {
    return scanTaskArchiveFolder(archiveDir, parseTaskStatusFrontmatter);
}

/** What a feature folder offers a from-feature prompt. */
export interface FeatureContextInput {
    hasContent: boolean;
    description?: string;
    planContent?: string;
    specContent?: string;
    relatedFiles?: string[];
    relatedCommits?: string[];
}

interface RelatedItemsYaml {
    description?: string;
    items: Array<{ name?: string; path?: string; type?: string; hash?: string }>;
}

function parseRelatedItems(folderPath: string, text: string | undefined, readError: string | undefined): RelatedItemsYaml | undefined {
    if (text === undefined && readError === undefined) {return undefined;}
    try {
        if (readError !== undefined) {throw new Error(readError);}
        const parsed = yaml.load(text as string) as RelatedItemsYaml;
        if (!parsed || typeof parsed !== 'object') {return undefined;}
        if (!Array.isArray(parsed.items)) {parsed.items = [];}
        return parsed;
    } catch (error) {
        getLogger().error(
            LogCategory.TASKS,
            `Error loading related items from ${folderPath}`,
            error instanceof Error ? error : new Error(String(error)),
        );
        return undefined;
    }
}

/**
 * `related.yaml` (description, file paths, `hash7: name` commits), `plan.md`
 * and `spec.md`, else the first `*.plan.md` / `*.spec.md` in the folder.
 */
export async function gatherFeatureContext(folderPath: string): Promise<FeatureContextInput> {
    const files = await readFeatureFolder(folderPath);
    const context: FeatureContextInput = { hasContent: false };

    const related = parseRelatedItems(folderPath, files.relatedYaml, files.relatedError);
    if (related) {
        context.description = related.description;
        context.relatedFiles = related.items
            .filter(item => item.type === 'file' && item.path)
            .map(item => item.path!);
        context.relatedCommits = related.items
            .filter(item => item.type === 'commit' && item.hash)
            .map(item => `${item.hash!.substring(0, 7)}: ${item.name}`);
        context.hasContent = true;
    }
    if (files.planContent !== undefined) {
        context.planContent = files.planContent;
        context.hasContent = true;
    }
    if (files.specContent !== undefined) {
        context.specContent = files.specContent;
        context.hasContent = true;
    }
    return context;
}
