import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { CanvasRecord, CanvasStore } from './canvas-store';
import type { CanvasUpdateNotifier } from './canvas-update-notifier';

export interface CanvasSavesDeps {
    store: Pick<CanvasStore, 'getCanvas'>;
    notifier: CanvasUpdateNotifier;
    processStore?: Pick<ProcessStore, 'getProcess'>;
    getKustoEnabled?: () => boolean;
}

/** What coc-server, which saves the artifact and canvas records, needs of this server for them. */
export class CanvasSaves {
    constructor(private readonly deps: CanvasSavesDeps) {}

    /** Announces a record the user saved. */
    announceSaved(workspaceId: string, canvasId: string): void {
        const canvas = this.deps.store.getCanvas(workspaceId, canvasId);
        if (canvas) {this.deps.notifier.canvasUpdated(workspaceId, canvas, 'user');}
    }

    /** Why the canvas's chat can't have its Kusto query run now; nothing when it can. */
    async kustoOwnerRefusal(canvas: Pick<CanvasRecord, 'workspaceId' | 'processId'>): Promise<string | undefined> {
        const owner = canvas.processId
            ? await this.deps.processStore?.getProcess(canvas.processId, canvas.workspaceId)
            : undefined;
        if (!this.deps.getKustoEnabled?.()) {return 'Kusto is disabled on the server host.';}
        if (!owner || owner.id !== canvas.processId || owner.type !== 'chat' || owner.archived
            || owner.metadata?.workspaceId !== canvas.workspaceId) {
            return 'Kusto canvas owner chat is unavailable; open a canvas linked to a live conversation.';
        }
        return undefined;
    }
}
