import { getServerLogger } from '../logging/server-logger';
import {
    beginGeneratedPackageDeletion, CanvasPublication, finishGeneratedPackageDeletion, reconcileCanvasPublications, type GeneratedAsset,
} from '@plusplusoneplusplus/coc-native';
import { runCanvasExtensionOperation, type CanvasExtensionInstanceDeps } from './instance-service';
import { checkGeneratedSyntax, generatedSourceContext } from './generated-packages';

// Staging, the journal, recovery and the saved records are Rust
// (`@plusplusoneplusplus/coc-native`, `canvas_extensions::publication`).
// This runs the extension in between, and tells the open views.

export interface PublishGeneratedCanvasArgs {
    sourcePath: string;
    canvasId?: string;
    expectedRevision?: number;
    declaredCanvasId?: string;
    input?: Record<string, unknown>;
    assets?: GeneratedAsset[];
}

/** Caller holds the exact owner's operation queue. Recovery never starts application code. */
export function reconcileGeneratedPublications(deps: CanvasExtensionInstanceDeps): void {
    reconcileCanvasPublications(deps.canvasStore, deps);
}

export function publishGeneratedCanvas(deps: CanvasExtensionInstanceDeps, args: PublishGeneratedCanvasArgs, requestSignal?: AbortSignal) {
    return deps.hosts.runPublication(deps, requestSignal, (signal, lease) => runCanvasExtensionOperation(deps, async () => {
        const check = () => { signal.throwIfAborted(); lease(); };
        check();
        const context = await generatedSourceContext(deps.dataDir, deps, deps.processStore);
        check();
        const publication = CanvasPublication.begin(deps.canvasStore, deps, context, args);
        const { previous, declaredCanvasId, requiredCanvasIds, openings } = publication.plan;
        const extension = { ...publication.plan.candidate.extension, skipSavedInstances: true };
        const validation = { ...extension, extensionKey: `${extension.extensionKey}:candidate:${publication.plan.candidate.revision}` };
        let retired = false;
        const cancel = () => {
            void deps.hosts.reset(deps, validation).catch(() => {});
            if (!previous || retired) {void deps.hosts.reset(deps, extension).catch(() => {}); }
        };
        signal.addEventListener('abort', cancel, { once: true });
        let written;
        try {
            await checkGeneratedSyntax(publication.plan.candidate.sourcePath, signal);
            check();
            // Candidate declaration inspection uses a separate key, so incompatible updates leave the live runtime intact.
            let declarations;
            try { declarations = await deps.hosts.declarations(deps, validation); }
            finally { await deps.hosts.reset(deps, validation); }
            check();
            if (requiredCanvasIds.some(id => !declarations.some(item => item.id === id))) { throw new Error('Requested or retained declaration is missing'); }
            if (previous) { retired = true; await deps.hosts.reset(deps, previous.extension); }
            check();
            const titles: string[] = [];
            for (const { request, title } of openings) {
                const result = await deps.hosts.open(deps, extension, request);
                check();
                titles.push(result.title ?? title ?? declarations.find(item => item.id === request.canvasId)!.displayName);
            }
            written = publication.commit(titles);
        } catch (error) {
            if (!previous || retired) {await deps.hosts.reset(deps, extension).catch(() => {}); }
            let active = true;
            try { lease(); } catch { active = false; }
            const undone = publication.rollback({ retired, active, refresh: !signal.aborted });
            for (const canvas of undone.canvases) {deps.notifier.canvasUpdated(deps.workspaceId, canvas, 'ai', { refreshOnly: true }); }
            if (undone.cleanupError) {getServerLogger().warn({ error: undone.cleanupError }, 'Generated publication cleanup failed; journal retained'); }
            throw error;
        } finally { signal.removeEventListener('abort', cancel); }
        for (const canvas of written.canvases) {deps.notifier.canvasUpdated(deps.workspaceId, canvas, 'ai', previous ? { refreshOnly: true } : undefined); }
        if (written.cleanupError) {getServerLogger().warn({ error: written.cleanupError }, 'Generated revision cleanup will retry at startup'); }
        const [canvas] = written.canvases;
        return { success: true, canvasId: canvas.id, instanceId: openings[0].request.instanceId,
            extensionKey: extension.extensionKey, declaredCanvasId, revision: canvas.revision, embed: `canvas://${canvas.id}` };
    }));
}

/** Caller holds owner queue; installed keys are deliberately rejected. */
export async function deleteGeneratedCanvas(deps: CanvasExtensionInstanceDeps, extensionKey: string) {
    const item = beginGeneratedPackageDeletion(deps.canvasStore, deps, extensionKey);
    await deps.hosts.reset(deps, item.extension);
    const canvases = finishGeneratedPackageDeletion(deps.canvasStore, deps, item.id);
    for (const canvas of canvases) {deps.notifier.canvasUpdated(deps.workspaceId, canvas, 'ai', { refreshOnly: true }); }
    return { success: true, removedCanvasIds: canvases.map(canvas => canvas.id) };
}
