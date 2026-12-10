/**
 * Plan and goal files a chat produced: `.plan.md` files and plan canvases
 * found in its turns, merged with the plan path the task was created with.
 * File-based plans take precedence over canvas-backed ones.
 */

import { useMemo } from 'react';
import type { ClientConversationTurn } from '../../../types/dashboard';
import { scanTurnsForPlanCanvas } from '../../../utils/conversationScan';
import { resolveSwitchablePlanFiles } from '../implementPlanFiles';

export interface UseDetectedPlanArtifactsOptions {
    /** Files the conversation created, in scan order. */
    createdFiles: ReadonlyArray<{ filePath: string }>;
    turns: ClientConversationTurn[];
    /** Plan path known for the task (persisted or user-selected); '' when none. */
    planPath: string;
    /** Plan path supplied by the task itself. */
    explicitPlanPath: string | undefined;
    /** `metadata.planCanvasId` as stored; ignored unless a string. */
    persistedPlanCanvasId: unknown;
}

export function useDetectedPlanArtifacts({ createdFiles, turns, planPath, explicitPlanPath, persistedPlanCanvasId: persistedPlanCanvasIdRaw }: UseDetectedPlanArtifactsOptions) {
    // Detect .plan.md created mid-conversation and elevate to planPath slot
    const detectedPlanFile = useMemo(
        () => createdFiles.find(f => f.filePath.endsWith('.plan.md'))?.filePath ?? '',
        [createdFiles],
    );
    // Detect ALL .plan.md files (AC-01), preserving conversation scan order. The
    // first equals `detectedPlanFile` (default effective plan); the rest power the
    // Implement banner's plan-file selector when 2+ plans exist.
    const detectedPlanFiles = useMemo(
        () => createdFiles.filter(f => f.filePath.endsWith('.plan.md')).map(f => f.filePath),
        [createdFiles],
    );
    // Detect a canvas written with purpose 'plan' as an alternative plan source
    // when no .plan.md file was created (file-based plans take precedence).
    const detectedPlanCanvas = useMemo(
        () => scanTurnsForPlanCanvas(turns),
        [turns],
    );
    // The canvas title is only a display label; the canvasId drives content reads.
    const effectivePlanPath = planPath || detectedPlanFile || detectedPlanCanvas?.title || '';
    const persistedPlanCanvasId = typeof persistedPlanCanvasIdRaw === 'string'
        ? persistedPlanCanvasIdRaw
        : undefined;
    // A real file-based plan takes precedence; only treat as canvas-backed when
    // no .plan.md file was detected/persisted for this task.
    const effectivePlanCanvasId = detectedPlanFile || (planPath && !persistedPlanCanvasId)
        ? undefined
        : (detectedPlanCanvas?.canvasId ?? persistedPlanCanvasId);
    // Keep every auto-detected plan switchable even after the first path is
    // persisted to metadata. Only a path supplied by the task itself, or a
    // canvas-backed plan, intentionally keeps the banner single-file.
    const switchablePlanFiles = useMemo(
        () => resolveSwitchablePlanFiles({
            detectedPlanFiles,
            explicitPlanPath,
            effectivePlanCanvasId,
        }),
        [detectedPlanFiles, explicitPlanPath, effectivePlanCanvasId],
    );

    // Detect goal.md or *.goal.md created mid-conversation for direct Ralph launch
    const detectedGoalFile = useMemo(
        () => createdFiles.find(f => {
            const lower = f.filePath.toLowerCase();
            if (lower.endsWith('.goal.md')) return true;
            const sep = lower.lastIndexOf('/') >= 0 ? '/' : '\\';
            const base = lower.slice(lower.lastIndexOf(sep) + 1);
            return base === 'goal.md';
        })?.filePath ?? '',
        [createdFiles],
    );

    return { detectedPlanFile, detectedPlanCanvas, effectivePlanPath, effectivePlanCanvasId, switchablePlanFiles, detectedGoalFile };
}
