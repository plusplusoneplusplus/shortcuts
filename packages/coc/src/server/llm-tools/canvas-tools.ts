/**
 * Per-invocation tools for Artifacts (static documents: Markdown, code, SVG,
 * Excalidraw, HTML, images) and owner-safe Canvas metadata. `write_artifact`,
 * `save_artifact_file` and `read_artifact` work on static records only;
 * `read_canvas` reads Canvas records (Kusto, extension runtimes). Interactive
 * content is published with `extension_canvas`, Kusto results with `kusto_query`.
 */
import * as crypto from 'crypto';
import * as os from 'os';
import * as path from 'path';
import { defineTool, type Tool } from '@plusplusoneplusplus/coc-agent-sdk';
import type { ProcessStore } from '@plusplusoneplusplus/forge';
import {
    CanvasStore, IMAGE_ARTIFACT_MIME_TYPES, isArtifactCanvasType, MAX_ARTIFACT_FILE_BYTES,
    type CanvasRecord, type CanvasEdit,
} from '../canvas/canvas-store';
import { artifactKindOf, type ArtifactKind } from '../artifacts/artifact-types';
import { normaliseExcalidrawScene } from '../canvas/excalidraw-scene';
import { emitCanvasUpdated } from '../streaming/sse-handler';
import { listGeneratedPackages, readSource } from '../canvas-extensions/generated-packages';
import { resolveRepoGroupReadRoots } from '../tasks/tasks-handler-utils';
import { readCanvasExtensionInstance } from '../canvas-extensions/instance-records';
import { MAX_COMMENT_BODY_LENGTH } from '../canvas/canvas-types';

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

/** Answer a comment the user left on an artifact. */
export interface ReplyArtifactCommentArgs {
    artifactId: string;
    commentId: string;
    text: string;
    resolve?: boolean;
}

export interface ReadCanvasArgs {
    canvasId: string;
}

/** Register a file the agent wrote (image or HTML; SVG too) as an artifact. */
export interface SaveArtifactFileArgs {
    sourcePath: string;
    title?: string;
    artifactId?: string;
    expectedRevision?: number;
}

/** Kinds `write_artifact` writes as text. Images arrive only as files through `save_artifact_file`. */
const WRITE_KINDS = ['markdown', 'code', 'svg', 'excalidraw', 'html'] as const;
type WriteKind = typeof WRITE_KINDS[number];

/** Stored canvas type and language for an artifact kind. */
function storageFor(kind: WriteKind, language: string | undefined): { type: 'markdown' | 'code' | 'excalidraw' | 'html'; language?: string } {
    if (kind === 'svg') return { type: 'code', language: 'svg' };
    if (kind === 'code') return { type: 'code', ...(language ? { language } : {}) };
    return { type: kind };
}

/** Inline embed marker for kinds that render a preview in the transcript. */
function embedFor(record: CanvasRecord): { embed?: string } {
    return record.type === 'excalidraw' || record.type === 'html' || record.type === 'image'
        ? { embed: `artifact://${record.id}` }
        : {};
}

/** What a file becomes, from its extension; null when it is not a supported artifact file. */
function fileArtifactKind(sourcePath: string): { kind: 'image'; mimeType: string } | { kind: 'html' | 'svg' } | null {
    const extension = path.extname(sourcePath).slice(1).toLowerCase();
    if (extension === 'html' || extension === 'htm') return { kind: 'html' };
    if (extension === 'svg') return { kind: 'svg' };
    const mimeType = IMAGE_ARTIFACT_MIME_TYPES[extension];
    return mimeType ? { kind: 'image', mimeType } : null;
}

/** The content a file stores as: images base64, text kinds as UTF-8. */
function fileContent(bytes: Buffer, kind: 'image' | 'html' | 'svg'): string {
    return kind === 'image' ? bytes.toString('base64') : bytes.toString('utf8');
}

export function createCanvasTools(deps: CanvasToolsDeps): {
    write: Tool<unknown>;
    read: Tool<unknown>;
    readCanvas: Tool<unknown>;
    saveFile: Tool<unknown>;
    replyComment: Tool<unknown>;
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
            + '(plan, report, notes, code, diagram, SVG image, HTML page). For an image file or an HTML/SVG file you '
            + 'already wrote, use save_artifact_file. For anything that needs the workspace, live data or a Node '
            + 'runtime use extension_canvas, and for Kusto results use kusto_query. '
            + 'kind "markdown" (default) renders Mermaid blocks as diagrams and ```svg fenced blocks as inline images. '
            + 'kind "code" needs a language (e.g. "typescript"). kind "svg" is a standalone vector image with '
            + 'Source/Rendered toggle, zoom, pan and export. kind "html" is a self-contained page that runs in a '
            + 'sandbox with no network access (inline scripts, styles and images). kind "excalidraw" takes the scene JSON '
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
                kind: { type: 'string', enum: [...WRITE_KINDS], description: 'Create only. Default "markdown".' },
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
                if (existing.type === 'image' && (a.content !== undefined || (a.edits && a.edits.length > 0))) {
                    return { success: false, error: 'Image artifacts are replaced with save_artifact_file, not written as text.' };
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
                        title: result.canvas.title,
                        kind: artifactKindOf(result.canvas),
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
            if (a.kind !== undefined && !(WRITE_KINDS as readonly string[]).includes(a.kind)) {
                return {
                    success: false,
                    error: a.kind === 'image'
                        ? 'Images are saved with save_artifact_file from a file you wrote.'
                        : `kind must be one of: ${WRITE_KINDS.join(', ')}`,
                };
            }
            const kind = (a.kind ?? 'markdown') as WriteKind;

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
                // An image's base64 bytes are no use to the model; describe it instead.
                ...(kind === 'image'
                    ? { mimeType: artifact.mimeType, byteSize: Buffer.byteLength(artifact.content, 'base64') }
                    : { content: artifact.content }),
                ...unresolvedComments(artifact.id),
                ...(kind === 'excalidraw' ? {
                    note: 'Excalidraw artifact: content is the scene JSON ({ elements, appState }). To change it, write_artifact with the full scene as content — targeted edits are not supported.',
                } : {}),
            };
        },
    });

    // ------------------------------------------------------------------
    // reply_artifact_comment — answer (and optionally resolve) a user comment
    // ------------------------------------------------------------------
    const replyComment = defineTool<ReplyArtifactCommentArgs>('reply_artifact_comment', {
        description:
            'Reply to a comment the user left on an artifact; the reply shows under the comment. '
            + 'Set resolve when you have addressed it (after any write_artifact change it asked for).',
        parameters: {
            type: 'object',
            properties: {
                artifactId: { type: 'string', description: 'Artifact ID.' },
                commentId: { type: 'string', description: 'Comment ID (from the comments message or read_artifact).' },
                text: { type: 'string', description: 'Your reply, short.' },
                resolve: { type: 'boolean', description: 'Mark the comment resolved.' },
            },
            required: ['artifactId', 'commentId', 'text'],
        },
        handler: async (args) => {
            const text = args?.text?.trim();
            if (!args?.artifactId || !args.commentId || !text) {
                return { success: false, error: 'artifactId, commentId and text are required' };
            }
            const artifact = store.getCanvas(deps.workspaceId, args.artifactId);
            if (!artifact || !artifactKindOf(artifact)) {
                return { success: false, error: `Artifact not found: ${args.artifactId}` };
            }
            let found = false;
            store.updateComments(deps.workspaceId, args.artifactId, comments => {
                const target = comments.find(c => c.id === args.commentId);
                if (!target) return null;
                found = true;
                const now = new Date().toISOString();
                const reply = { id: crypto.randomUUID(), author: 'AI', isAI: true, text: text.slice(0, MAX_COMMENT_BODY_LENGTH), createdAt: now };
                return comments.map(c => c === target
                    ? { ...c, replies: [...(c.replies ?? []), reply], ...(args.resolve ? { status: 'resolved' as const } : {}), updatedAt: now }
                    : c);
            });
            if (!found) {
                return { success: false, error: `Comment not found: ${args.commentId}. read_artifact lists the open comments.` };
            }
            return { success: true, artifactId: artifact.id, commentId: args.commentId, resolved: !!args.resolve };
        },
    });

    /** Comments still waiting on the AI, so read_artifact shows what to answer. */
    function unresolvedComments(artifactId: string): { comments?: Array<{ id: string; on: string; comment: string }> } {
        const comments = (store.readComments(deps.workspaceId, artifactId) ?? []).filter(c => c.status !== 'resolved');
        return comments.length === 0 ? {} : {
            comments: comments.map(c => ({ id: c.id, on: c.selectedText || '(whole artifact)', comment: c.comment })),
        };
    }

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

    // ------------------------------------------------------------------
    // save_artifact_file — register an image or HTML file as an artifact
    // ------------------------------------------------------------------
    /** Where a source file may come from: the workspace (or its repo group), the chat's working directory, the temp dir. */
    const readRoots = async (): Promise<string[]> => {
        const roots = [os.tmpdir()];
        const processStore = deps.processStore;
        if (!processStore) return roots;
        const members = await resolveRepoGroupReadRoots(deps.dataDir, processStore, deps.workspaceId);
        roots.push(...members.map(member => member.rootPath));
        const workspace = (await processStore.getWorkspaces()).find(item => item.id === deps.workspaceId);
        if (workspace) roots.push(workspace.rootPath);
        const process = deps.processId ? await processStore.getProcess(deps.processId, deps.workspaceId) : undefined;
        if (process?.workingDirectory) roots.push(process.workingDirectory);
        return roots.map(root => path.resolve(root));
    };

    const saveFile = defineTool<SaveArtifactFileArgs>('save_artifact_file', {
        description:
            'Save a file you wrote as an artifact beside the chat: an image (PNG, JPEG, GIF, WebP), an HTML page or '
            + 'an SVG. Pass its absolute sourcePath (inside the workspace, the chat\'s working directory or the temp '
            + `directory; at most ${MAX_ARTIFACT_FILE_BYTES / (1024 * 1024)} MiB). HTML runs in a sandbox with no network `
            + 'access, so inline its scripts, styles and images. Pass artifactId (and expectedRevision) to replace an '
            + 'existing artifact of the same kind. Returns an `embed` reference (artifact://<id>); put it in your reply '
            + 'to show the artifact inline. Use write_artifact for text you compose directly.',
        parameters: {
            type: 'object',
            properties: {
                sourcePath: { type: 'string', description: 'Absolute path of the file to save.' },
                title: { type: 'string', description: 'Title. Defaults to the file name on create.' },
                artifactId: { type: 'string', description: 'Existing artifact to replace. Omit to create.' },
                expectedRevision: { type: 'number', description: 'Replace only: the revision you last saw.' },
            },
            required: ['sourcePath'],
        },
        handler: async (args) => {
            const sourcePath = args?.sourcePath;
            if (typeof sourcePath !== 'string' || !path.isAbsolute(sourcePath)) {
                return { success: false, error: 'sourcePath must be an absolute path' };
            }
            const fileKind = fileArtifactKind(sourcePath);
            if (!fileKind) {
                return { success: false, error: 'Only .png, .jpg, .jpeg, .gif, .webp, .html, .htm and .svg files can be saved as artifacts' };
            }
            let bytes: Buffer;
            try {
                bytes = readSource(sourcePath, await readRoots(), MAX_ARTIFACT_FILE_BYTES);
            } catch (err) {
                return { success: false, error: err instanceof Error ? err.message : String(err) };
            }
            const content = fileContent(bytes, fileKind.kind);
            const mimeType = fileKind.kind === 'image' ? fileKind.mimeType : undefined;

            try {
                if (args.artifactId) {
                    const existing = store.getCanvas(deps.workspaceId, args.artifactId);
                    if (!existing || !isArtifactCanvasType(existing.type)) {
                        return { success: false, error: `Artifact not found: ${args.artifactId}` };
                    }
                    if (artifactKindOf(existing) !== fileKind.kind) {
                        return { success: false, error: `${args.artifactId} is a ${artifactKindOf(existing)} artifact; save a matching file or create a new artifact` };
                    }
                    if (existing.type === 'image' && existing.mimeType !== mimeType) {
                        return { success: false, error: `${args.artifactId} holds a ${existing.mimeType} image; create a new artifact for a ${mimeType} file` };
                    }
                    const result = store.updateCanvas(deps.workspaceId, args.artifactId, {
                        content,
                        expectedRevision: args.expectedRevision,
                        ...(args.title ? { title: args.title } : {}),
                        editor: 'ai',
                    });
                    if (!result.ok) {
                        if (result.reason === 'revision-conflict') {
                            return {
                                success: false,
                                error: `Revision conflict — the artifact is now at revision ${result.currentRevision}.`,
                                currentRevision: result.currentRevision,
                            };
                        }
                        return { success: false, error: result.reason === 'not-found' ? `Artifact not found: ${args.artifactId}` : result.error };
                    }
                    emitUpdate(result.canvas);
                    return {
                        success: true, artifactId: result.canvas.id, title: result.canvas.title,
                        kind: artifactKindOf(result.canvas), revision: result.canvas.revision, ...embedFor(result.canvas),
                    };
                }

                const artifact = store.createCanvas({
                    workspaceId: deps.workspaceId,
                    title: args.title?.trim() || path.basename(sourcePath),
                    content,
                    ...(fileKind.kind === 'svg' ? { type: 'code', language: 'svg' } : { type: fileKind.kind }),
                    ...(mimeType ? { mimeType } : {}),
                    processId: deps.processId,
                    editor: 'ai',
                });
                emitUpdate(artifact);
                return {
                    success: true,
                    artifactId: artifact.id,
                    title: artifact.title,
                    kind: artifactKindOf(artifact),
                    revision: artifact.revision,
                    ...embedFor(artifact),
                    created: true,
                };
            } catch (err) {
                return { success: false, error: err instanceof Error ? err.message : String(err) };
            }
        },
    });

    return {
        write: write as Tool<unknown>,
        read: read as Tool<unknown>,
        readCanvas: readCanvas as Tool<unknown>,
        saveFile: saveFile as Tool<unknown>,
        replyComment: replyComment as Tool<unknown>,
    };
}
