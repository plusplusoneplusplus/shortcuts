/**
 * Per-invocation tools for Artifacts (static documents: Markdown, code, SVG,
 * Excalidraw, HTML, images) and owner-safe Canvas metadata. `write_artifact`,
 * `save_artifact_file` and `read_artifact` work on static records only;
 * `read_canvas` reads Canvas records (Kusto, extension runtimes). Interactive
 * content is published with `extension_canvas`, Kusto results with `kusto_query`.
 */
import * as os from 'os';
import * as path from 'path';
import type { Tool } from '../../agents';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import type { LlmToolHost } from '@plusplusoneplusplus/coc-native';
import { CanvasStore, MAX_ARTIFACT_FILE_BYTES, type CanvasRecord } from '../canvas/canvas-store';
import { emitCanvasUpdated } from '../streaming/sse-handler';
import { listGeneratedPackages, readSource } from '../canvas-extensions/generated-packages';
import { resolveRepoGroupReadRoots } from '../tasks/tasks-handler-utils';
import { readCanvasExtensionInstance } from '../canvas-extensions/instance-records';
import { nativeTool } from './native-tool';

export interface CanvasToolsDeps {
    dataDir: string;
    workspaceId: string;
    processId?: string;
    processStore?: ProcessStore;
    canvasStore?: CanvasStore;
}

type CanvasInput = Omit<Parameters<CanvasStore['createCanvas']>[0], 'workspaceId' | 'processId' | 'editor'>;
type CanvasChange = Omit<Parameters<CanvasStore['updateCanvas']>[2], 'editor'>;
type CanvasUpdate = Omit<Parameters<typeof emitCanvasUpdated>[2], 'editor'>;

/** The `canvas.*` operations of the artifact and Kusto tools: this workspace's records, written as the AI. */
export function canvasHost(
    store: CanvasStore,
    { workspaceId, processId, processStore }: Pick<CanvasToolsDeps, 'workspaceId' | 'processId' | 'processStore'>,
): LlmToolHost {
    return {
        'canvas.get': (id: string) => store.getCanvas(workspaceId, id),
        'canvas.create': (input: CanvasInput) => store.createCanvas({ ...input, workspaceId, processId, editor: 'ai' }),
        'canvas.update': (id: string, change: CanvasChange) => store.updateCanvas(workspaceId, id, { ...change, editor: 'ai' }),
        'canvas.updated': (update: CanvasUpdate) => {
            if (processStore && processId) emitCanvasUpdated(processStore, processId, { ...update, editor: 'ai' });
        },
    };
}

export function createCanvasTools(deps: CanvasToolsDeps): {
    write: Tool<unknown>;
    read: Tool<unknown>;
    readCanvas: Tool<unknown>;
    saveFile: Tool<unknown>;
    replyComment: Tool<unknown>;
} {
    const { dataDir, workspaceId, processId, processStore } = deps;
    const store = deps.canvasStore ?? new CanvasStore(dataDir);

    /** Where a source file may come from: the workspace (or its repo group), the chat's working directory, the temp dir. */
    const readRoots = async (): Promise<string[]> => {
        const roots = [os.tmpdir()];
        if (!processStore) return roots;
        const members = await resolveRepoGroupReadRoots(dataDir, processStore, workspaceId);
        roots.push(...members.map(member => member.rootPath));
        const workspace = (await processStore.getWorkspaces()).find(item => item.id === workspaceId);
        if (workspace) roots.push(workspace.rootPath);
        const process = processId ? await processStore.getProcess(processId, workspaceId) : undefined;
        if (process?.workingDirectory) roots.push(process.workingDirectory);
        return roots.map(root => path.resolve(root));
    };

    const binding = {
        served: true,
        context: () => ({ workspaceId, processId }),
        host: {
            ...canvasHost(store, deps),
            'canvas.comments': (id: string) => store.readComments(workspaceId, id),
            'canvas.saveComments': (id: string, comments: NonNullable<ReturnType<CanvasStore['readComments']>>) => {
                // coc-server can change comments between the tool's read and this.
                const saved = new Map(comments.map(comment => [comment.id, comment]));
                store.updateComments(workspaceId, id, current => current.map(comment => saved.get(comment.id) ?? comment));
            },
            'files.read': async (file: string, encoding: 'base64' | 'utf8') =>
                readSource(file, await readRoots(), MAX_ARTIFACT_FILE_BYTES).toString(encoding),
            'extensions.instance': (canvas: CanvasRecord) => readCanvasExtensionInstance(canvas),
            'extensions.packages': () => listGeneratedPackages(dataDir, { workspaceId, processId: processId! }),
        },
    };
    return {
        write: nativeTool('write_artifact', { ...binding, sync: true }),
        read: nativeTool('read_artifact', { ...binding, sync: true }),
        readCanvas: nativeTool('read_canvas', { ...binding, sync: true }),
        saveFile: nativeTool('save_artifact_file', binding),
        replyComment: nativeTool('reply_artifact_comment', { ...binding, sync: true }),
    };
}
