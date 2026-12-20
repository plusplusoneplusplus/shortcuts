/**
 * Prompt-building functions for AI task generation in CLI tools and
 * the CoC server.
 */

import * as fs from 'fs';
import * as path from 'path';
import {
    forgeTasksApplyDeepPrefix, forgeTasksBuildAutoFolderBlock, forgeTasksBuildCreatePrompt,
    forgeTasksBuildCreatePromptWithName, forgeTasksBuildFromFeaturePrompt, forgeTasksBuildSystemPrompt,
    forgeTasksCleanAiResponse, forgeTasksCreatedFileCandidates, toForwardSlashes,
} from '@plusplusoneplusplus/coc-native';
import { loadRelatedItems } from './related-items-loader';

// ============================================================================
// Types
// ============================================================================

/**
 * Feature context gathered from a feature folder.
 */
export interface FeatureContextInput {
    hasContent: boolean;
    description?: string;
    planContent?: string;
    specContent?: string;
    relatedFiles?: string[];
    relatedCommits?: string[];
}

/**
 * Selected subset of feature context to include in a prompt.
 */
export interface SelectedContext {
    description?: string;
    planContent?: string;
    specContent?: string;
    relatedFiles?: string[];
}

/** Sentinel value indicating the AI should choose the target subfolder automatically. */
export const AUTO_FOLDER_SENTINEL = '__auto__';

/**
 * Context passed to prompt builders when the AI should auto-select the target subfolder.
 */
export interface AutoFolderContext {
    /** Absolute path to the target root directory (tasks root or notes/Plans). */
    tasksRoot: string;
    /** Existing subfolder paths relative to tasksRoot (e.g. ["coc", "coc/chat", "forge"]). */
    existingFolders: string[];
}

/**
 * Options controlling task generation prompt construction.
 */
export interface TaskGenerationOptions {
    /** Task name (used as filename) */
    name?: string;
    /** Target folder absolute path */
    targetPath: string;
    /** Task description or focus */
    description: string;
    /** AI model to use */
    model?: string;
    /** Generation depth */
    depth?: 'simple' | 'deep';
}

// ============================================================================
// Prompt Builders
// ============================================================================

export function buildCreateTaskPrompt(description: string, targetPath: string): string {
    return forgeTasksBuildCreatePrompt(description, toForwardSlashes(targetPath));
}

/**
 * If name is empty/undefined, prompts AI to generate a filename.
 * If autoFolderContext is provided, replaces the fixed save-path block with
 * folder-selection instructions so the AI picks or creates the best subfolder.
 */
export function buildCreateTaskPromptWithName(
    name: string | undefined,
    description: string,
    targetPath: string,
    autoFolderContext?: AutoFolderContext
): string {
    return forgeTasksBuildCreatePromptWithName(
        name,
        description,
        toForwardSlashes(targetPath),
        autoFolderContext && {
            tasksRoot: toForwardSlashes(autoFolderContext.tasksRoot),
            existingFolders: autoFolderContext.existingFolders,
        },
    );
}

/**
 * @param name - Optional task name for the filename
 */
export function buildCreateFromFeaturePrompt(
    context: SelectedContext,
    focus: string,
    name: string | undefined,
    targetPath: string
): string {
    return forgeTasksBuildFromFeaturePrompt(context, focus, name, toForwardSlashes(targetPath));
}

/**
 * Prepend the go-deep skill instruction to any prompt.
 * Idempotent: if the prompt already starts with the go-deep prefix, it is returned unchanged.
 */
export function applyDeepModePrefix(prompt: string): string {
    return forgeTasksApplyDeepPrefix(prompt);
}

/**
 * Prepends the instruction to use the go-deep skill.
 */
export function buildDeepModePrompt(
    context: SelectedContext,
    focus: string,
    name: string | undefined,
    targetPath: string,
    _workspaceRoot: string
): string {
    const basePrompt = buildCreateFromFeaturePrompt(context, focus, name, targetPath);
    return applyDeepModePrefix(basePrompt);
}

/**
 * Reads related.yaml, plan.md and spec.md from the feature folder.
 */
export async function gatherFeatureContext(
    folderPath: string,
    _workspaceRoot: string
): Promise<FeatureContextInput> {
    const context: FeatureContextInput = { hasContent: false };

    // Load related.yaml if exists
    const relatedItems = await loadRelatedItems(folderPath);
    if (relatedItems) {
        context.description = relatedItems.description;
        context.relatedFiles = relatedItems.items
            .filter(item => item.type === 'file' && item.path)
            .map(item => item.path!);
        context.relatedCommits = relatedItems.items
            .filter(item => item.type === 'commit' && item.hash)
            .map(item => `${item.hash!.substring(0, 7)}: ${item.name}`);
        context.hasContent = true;
    }

    const planPath = path.join(folderPath, 'plan.md');
    if (fs.existsSync(planPath)) {
        context.planContent = await fs.promises.readFile(planPath, 'utf-8');
        context.hasContent = true;
    }

    const specPath = path.join(folderPath, 'spec.md');
    if (fs.existsSync(specPath)) {
        context.specContent = await fs.promises.readFile(specPath, 'utf-8');
        context.hasContent = true;
    }

    // Also check for files with common doc patterns
    const files = await fs.promises.readdir(folderPath).catch(() => [] as string[]);
    for (const file of files) {
        if (!context.planContent && file.endsWith('.plan.md')) {
            const filePath = path.join(folderPath, file);
            context.planContent = await fs.promises.readFile(filePath, 'utf-8');
            context.hasContent = true;
        }
        if (!context.specContent && file.endsWith('.spec.md')) {
            const filePath = path.join(folderPath, file);
            context.specContent = await fs.promises.readFile(filePath, 'utf-8');
            context.hasContent = true;
        }
    }

    return context;
}

/**
 * Looks for markdown file paths in the response text.
 *
 * @param targetFolder - Expected target folder for path matching
 * @returns Absolute file path if found and it exists, otherwise undefined
 */
export function parseCreatedFilePath(
    response: string | undefined,
    targetFolder: string
): string | undefined {
    if (!response) {
        return undefined;
    }

    for (const filePath of forgeTasksCreatedFileCandidates(response, targetFolder)) {
        if (filePath && fs.existsSync(filePath)) {
            return filePath;
        }
    }

    return undefined;
}

// ============================================================================
// System Prompt for Plan Generation
// ============================================================================

export interface PlanSystemPromptOptions {
    /** Absolute path to the target directory for the plan file. */
    targetPath: string;
    /** When true, the AI should auto-select or create a subfolder. */
    autoFolder?: boolean;
    /** Absolute path to the tasks root (required when autoFolder is true). */
    tasksRoot?: string;
    /** Existing subfolder names for auto-folder selection hints. */
    existingFolders?: string[];
}

/**
 * Build a system prompt for plan generation that instructs the AI on:
 * - Output location and file naming conventions
 * - Plan document structure
 * - Constraints (plan only, do not implement)
 *
 * Returns a system prompt string to be passed via `systemMessage` with `mode: 'append'`.
 */
export function buildPlanGenerationSystemPrompt(options: PlanSystemPromptOptions): string {
    const { autoFolder, tasksRoot, existingFolders } = options;
    return forgeTasksBuildSystemPrompt(
        toForwardSlashes(options.targetPath),
        autoFolder && tasksRoot ? { tasksRoot: toForwardSlashes(tasksRoot), existingFolders: existingFolders || [] } : undefined,
    );
}

export function buildAutoFolderLocationBlock(tasksRoot: string, existingFolders: string[]): string {
    return forgeTasksBuildAutoFolderBlock(tasksRoot, existingFolders);
}

/**
 * Strips code fences if present.
 */
export function cleanAIResponse(response: string): string {
    return forgeTasksCleanAiResponse(response);
}
