/**
 * Per-invocation tools for Artifacts (static documents: Markdown, code, SVG,
 * Excalidraw) and owner-safe Canvas metadata. `write_artifact` and
 * `read_artifact` work on static records only; `read_canvas` reads Canvas
 * records (Kusto, extension runtimes). Interactive content is published with
 * `extension_canvas`, Kusto results with `kusto_query`.
 */
import { defineTool, type Tool } from '@plusplusoneplusplus/coc-agent-sdk';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import { CanvasStore, isArtifactCanvasType, type CanvasRecord, type CanvasEdit } from '../canvas/canvas-store';
import { artifactKindOf, type ArtifactKind } from '../artifacts/artifact-types';
import { normaliseExcalidrawScene } from '../canvas/excalidraw-scene';
import { emitCanvasUpdated } from '../streaming/sse-handler';
import { listGeneratedPackages } from '../canvas-extensions/generated-packages';
import { readCanvasExtensionInstance } from '../canvas-extensions/instance-records';

export interface CanvasToolsDeps {
    dataDir: string;
    workspaceId: string;
    processId?: string;
    processStore?: ProcessStore;
    canvasStore?: CanvasStore;
}

/** Create (omit artifactId) or update (with artifactId) an artifact. */
export interface WriteArtifactArgs {
    artifactId?: string;
    title?: string;
    content?: string;
    edits?: CanvasEdit[];
    kind?: ArtifactKind;
    language?: string;
    purpose?: string;
    expectedRevision?: number;
}

export interface ReadArtifactArgs {
    artifactId: string;
}

export interface ReadCanvasArgs {
    canvasId: string;
}

const ARTIFACT_KINDS: readonly ArtifactKind[] = ['markdown', 'code', 'svg', 'excalidraw'];

/** Stored canvas type and language for an artifact kind. */
function storageFor(kind: ArtifactKind, language: string | undefined): { type: 'markdown' | 'code' | 'excalidraw'; language?: string } {
    if (kind === 'svg') return { type: 'code', language: 'svg' };
    if (kind === 'code') return { type: 'code', ...(language ? { language } : {}) };
    return { type: kind };
}

/** Inline embed marker for kinds that render a preview in the transcript. */
function embedFor(record: CanvasRecord): { embed?: string } {
    return record.type === 'excalidraw' ? { embed: `artifact://${record.id}` } : {};
}

export function createCanvasTools(deps: CanvasToolsDeps): {
    write: Tool<unknown>;
    read: Tool<unknown>;
    readCanvas: Tool<unknown>;
} {
    const store = deps.canvasStore ?? new CanvasStore(deps.dataDir);

    const emitUpdate = (canvas: CanvasRecord): void => {
        if (deps.processStore && deps.processId) {
            emitCanvasUpdated(deps.processStore, deps.processId, { canvasId: canvas.id, title: canvas.title, revision: canvas.revision, editor: 'ai', canvasType: canvas.type });
        }
    };

    // ------------------------------------------------------------------
    // write_artifact — create or update a static artifact
    // ------------------------------------------------------------------
    const write = defineTool<WriteArtifactArgs>('write_artifact', {
        description:
            'Create or update an artifact: a static document beside the chat that the user reviews and iterates on '
            + '(plan, report, notes, code, diagram, SVG image). Artifacts run no code; for a dashboard, widget or '
            + 'anything interactive use extension_canvas, and for Kusto results use kusto_query. '
            + 'kind "markdown" (default) renders Mermaid blocks as diagrams and ```svg fenced blocks as inline images. '
            + 'kind "code" needs a language (e.g. "typescript"). kind "svg" is a standalone vector image with '
            + 'Source/Rendered toggle, zoom, pan and export. kind "excalidraw" takes the scene JSON '
            + '({ elements, appState }) as content and returns an `embed` reference (artifact://<id>); put that marker '
            + 'in your chat reply to render the drawing inline; excalidraw updates must pass the full scene as content. '
            + 'Omit artifactId to create (needs title + content). To update, pass artifactId + expectedRevision and '
            + 'either edits (exact-match, one per match) or content (full rewrite). On a revision conflict the user '
            + 'edited it: read_artifact and retry. Keep chat replies short; reference the artifact, don\'t repeat it.',
        parameters: {
            type: 'object',
            properties: {
                artifactId: { type: 'string', description: 'Existing artifact to update. Omit to create.' },
                title: { type: 'string', description: 'Title (required on create; optional rename on update).' },
                content: { type: 'string', description: 'Full body. Required on create; on update use for a full rewrite.' },
                edits: {
                    type: 'array',
                    description: 'Targeted update: ordered exact-match replacements. Each oldText must occur once.',
                    items: {
                        type: 'object',
                        properties: {
                            oldText: { type: 'string' },
                            newText: { type: 'string' },
                        },
                        required: ['oldText', 'newText'],
                    },
                },
                kind: { type: 'string', enum: [...ARTIFACT_KINDS], description: 'Create only. Default "markdown".' },
                language: { type: 'string', description: 'Create only, for kind "code" (e.g. "typescript").' },
                purpose: {
                    type: 'string',
                    description: 'Optional semantic role for this artifact, e.g. "plan", "goal", "notes". Helps the system understand the intended use of the artifact.',
                },
                expectedRevision: { type: 'number', description: 'Update only: the revision you last saw.' },
            },
            required: [],
        },
        handler: async (args) => {
            const a = args ?? ({} as WriteArtifactArgs);

            // Update path
            if (a.artifactId) {
                if (a.content === undefined && (!a.edits || a.edits.length === 0) && a.title === undefined) {
                    return { success: false, error: 'To update, provide edits, content, or title' };
                }

                let content = a.content;
                const existing = store.getCanvas(deps.workspaceId, a.artifactId);
                if (!existing) {
                    return { success: false, error: `Artifact not found: ${a.artifactId}` };
                }
                if (!isArtifactCanvasType(existing.type)) {
                    return {
                        success: false,
                        error: `${a.artifactId} is a canvas, not an artifact. Use kusto_query for Kusto results and extension_canvas or manage_canvas for extension canvases.`,
                    };
                }
                // Excalidraw artifacts store a JSON scene — text edits are not
                // meaningful, so reject them and normalize full-content rewrites.
                if (existing.type === 'excalidraw') {
                    if (a.edits && a.edits.length > 0) {
                        return {
                            success: false,
                            error: 'Excalidraw artifacts do not support targeted edits — pass the full scene JSON as content (a full rewrite).',
                        };
                    }
                    if (a.content !== undefined) {
                        const normalised = normaliseExcalidrawScene(a.content);
                        if (!normalised.ok) {
                            return { success: false, error: normalised.error };
                        }
                        content = normalised.content;
                    }
                }

                try {
                    const result = store.updateCanvas(deps.workspaceId, a.artifactId, {
                        edits: a.edits,
                        content,
                        expectedRevision: a.expectedRevision,
                        title: a.title,
                        editor: 'ai',
                    });
                    if (!result.ok) {
                        if (result.reason === 'not-found') {
                            return { success: false, error: `Artifact not found: ${a.artifactId}` };
                        }
                        if (result.reason === 'revision-conflict') {
                            return {
                                success: false,
                                error: `Revision conflict — the artifact is now at revision ${result.currentRevision} `
                                    + '(the user likely edited it). Call read_artifact and re-apply your change.',
                                currentRevision: result.currentRevision,
                            };
                        }
                        return { success: false, error: result.error };
                    }
                    emitUpdate(result.canvas);
                    return {
                        success: true,
                        artifactId: result.canvas.id,
                        revision: result.canvas.revision,
                        ...embedFor(result.canvas),
                    };
                } catch (err) {
                    return { success: false, error: err instanceof Error ? err.message : String(err) };
                }
            }

            // Create path
            if (!a.title || typeof a.title !== 'string') {
                return { success: false, error: 'title is required to create an artifact' };
            }
            if (typeof a.content !== 'string') {
                return { success: false, error: 'content is required to create an artifact' };
            }
            if (a.kind !== undefined && !ARTIFACT_KINDS.includes(a.kind)) {
                return { success: false, error: `kind must be one of: ${ARTIFACT_KINDS.join(', ')}` };
            }
            const kind = a.kind ?? 'markdown';

            // Excalidraw artifacts persist a validated, normalized scene JSON.
            let createContent = a.content;
            if (kind === 'excalidraw') {
                const normalised = normaliseExcalidrawScene(a.content);
                if (!normalised.ok) {
                    return { success: false, error: normalised.error };
                }
                createContent = normalised.content;
            }

            try {
                const artifact = store.createCanvas({
                    workspaceId: deps.workspaceId,
                    title: a.title.trim(),
                    content: createContent,
                    ...storageFor(kind, a.language),
                    purpose: a.purpose,
                    processId: deps.processId,
                    editor: 'ai',
                });
                emitUpdate(artifact);
                return {
                    success: true,
                    artifactId: artifact.id,
                    title: artifact.title,
                    kind: artifactKindOf(artifact),
                    ...(artifact.language && artifact.language !== 'svg' ? { language: artifact.language } : {}),
                    ...embedFor(artifact),
                    revision: artifact.revision,
                    created: true,
                };
            } catch (err) {
                return { success: false, error: err instanceof Error ? err.message : String(err) };
            }
        },
    });

    // ------------------------------------------------------------------
    // read_artifact — read an artifact's content and revision
    // ------------------------------------------------------------------
    const read = defineTool<ReadArtifactArgs>('read_artifact', {
        description:
            'Read an artifact\'s content and revision. Use before editing an artifact you did not just write, '
            + 'and after any revision conflict.',
        parameters: {
            type: 'object',
            properties: {
                artifactId: { type: 'string', description: 'Artifact ID.' },
            },
            required: ['artifactId'],
        },
        handler: async (args) => {
            if (!args?.artifactId) {
                return { success: false, error: 'artifactId is required' };
            }
            const artifact = store.getCanvas(deps.workspaceId, args.artifactId);
            if (!artifact) {
                return { success: false, error: `Artifact not found: ${args.artifactId}` };
            }
            const kind = artifactKindOf(artifact);
            if (!kind) {
                return { success: false, error: `${args.artifactId} is a canvas, not an artifact. Use read_canvas.` };
            }
            return {
                success: true,
                artifactId: artifact.id,
                title: artifact.title,
                kind,
                ...(kind === 'code' && artifact.language ? { language: artifact.language } : {}),
                revision: artifact.revision,
                content: artifact.content,
                ...(kind === 'excalidraw' ? {
                    note: 'Excalidraw artifact: content is the scene JSON ({ elements, appState }). To change it, write_artifact with the full scene as content — targeted edits are not supported.',
                } : {}),
            };
        },
    });

    // ------------------------------------------------------------------
    // read_canvas — read a Canvas record (Kusto state, extension metadata)
    // ------------------------------------------------------------------
    const readCanvas = defineTool<ReadCanvasArgs>('read_canvas', {
        description:
            'Read a canvas (Kusto query state, or an extension canvas\'s owner-scoped generated source and asset paths). '
            + 'For static documents, code, SVG and diagrams use read_artifact.',
        parameters: {
            type: 'object',
            properties: {
                canvasId: { type: 'string', description: 'Canvas ID.' },
            },
            required: ['canvasId'],
        },
        handler: async (args) => {
            if (!args?.canvasId) {
                return { success: false, error: 'canvasId is required' };
            }
            const canvas = store.getCanvas(deps.workspaceId, args.canvasId);
            if (!canvas) {
                return { success: false, error: `Canvas not found: ${args.canvasId}` };
            }
            if (isArtifactCanvasType(canvas.type)) {
                return { success: false, error: `${args.canvasId} is an artifact, not a canvas. Use read_artifact.` };
            }
            if (canvas.type === 'copilot-extension') {
                if (!deps.processId || canvas.processId !== deps.processId) return { success: false, error: 'Canvas owner unavailable' };
                const instance = readCanvasExtensionInstance(canvas);
                const item = listGeneratedPackages(deps.dataDir, { workspaceId: deps.workspaceId, processId: deps.processId })
                    .find(item => item.extension.extensionKey === instance.extensionKey);
                return { success: true, canvasId: canvas.id, revision: canvas.revision, type: canvas.type,
                    instanceId: instance.instanceId, extensionKey: instance.extensionKey, declaredCanvasId: instance.canvasId,
                    ...(item ? { sourcePath: item.sourcePath, assets: item.assetPaths, publicationStatus: item.status } : {}) };
            }
            return {
                success: true,
                canvasId: canvas.id,
                title: canvas.title,
                type: canvas.type,
                revision: canvas.revision,
                content: canvas.content,
            };
        },
    });

    return { write: write as Tool<unknown>, read: read as Tool<unknown>, readCanvas: readCanvas as Tool<unknown> };
}
