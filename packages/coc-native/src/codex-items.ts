/**
 * Codex thread items as CoC tool calls, and image-bearing tool results, run
 * natively (`rust/core/src/codex/items.rs`, `rust/core/src/tool_result.rs`).
 * coc-agent-sdk's Codex service keeps the per-turn bookkeeping (started and
 * completed sets, the tool-call map, todo snapshots) and the file-change diff
 * enrichment, which reads the working tree.
 */

import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** The slice of the addon this capability needs. */
export interface NativeCodexItemsAddon {
    readCodexToolItem: typeof Bindings.readCodexToolItem;
    serializeToolResultWithImages: typeof Bindings.serializeToolResultWithImages;
}

function isCodexItemsAddon(addon: unknown): addon is NativeCodexItemsAddon {
    const candidate = addon as Partial<NativeCodexItemsAddon> | null;
    return typeof candidate?.readCodexToolItem === 'function'
        && typeof candidate.serializeToolResultWithImages === 'function';
}

let cached: NativeCodexItemsAddon | undefined;

/** Required Codex items capability; a missing or stale addon is a hard error. */
export function loadNativeCodexItems(): NativeCodexItemsAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isCodexItemsAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the Codex items capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

export type CodexToolPhase = 'started' | 'updated' | 'completed';

/** One Codex item as a CoC tool call. */
export interface CodexToolCall {
    id: string;
    toolName: string;
    parameters: Record<string, unknown>;
    /** Present (possibly `undefined`) when the call succeeded. */
    result?: string;
    /** Present when the call failed. */
    error?: string;
    /** A completed, successful file change: the caller replaces `parameters`
     *  with its diff-enriched `changes`. */
    enrichChanges: boolean;
}

/** What a Codex `item/*` item means to CoC. */
export interface CodexToolItemView {
    /** Codex's `todo_list` item (never a tool call). */
    todoList: boolean;
    /** A todo list's entries; absent without an id or entries. */
    todoItems?: Array<{ text: string; completed: boolean }>;
    /** The phase after promotion: an `updated` item with a final status counts as completed. */
    completed: boolean;
    /** The tool call; absent for items that are not one. */
    tool?: CodexToolCall;
}

/** Read one Codex thread item (as received from the app-server) in `phase`. */
export function readCodexToolItem(item: unknown, phase: CodexToolPhase): CodexToolItemView {
    const text = item === undefined ? undefined : JSON.stringify(item);
    if (text === undefined) return { todoList: false, completed: phase === 'completed' };
    const view = loadNativeCodexItems().readCodexToolItem(text, phase);
    const tool = view.tool;
    return {
        todoList: view.todoList,
        ...(view.todoItems != null ? { todoItems: JSON.parse(view.todoItems) } : {}),
        completed: view.completed,
        ...(tool ? {
            tool: {
                id: tool.id,
                toolName: tool.toolName,
                parameters: JSON.parse(tool.parameters) as Record<string, unknown>,
                ...(tool.error != null ? { error: tool.error } : { result: tool.result ?? undefined }),
                enrichChanges: tool.enrichChanges,
            },
        } : {}),
    };
}

/**
 * Only image-bearing results change representation: `{ content: [...] }`
 * JSON with the primary text first, then each distinct inline base64 image.
 * `undefined` for anything without one, so text-only callers keep their own
 * formatting. The value is read as `JSON.stringify` sees it; one that cannot
 * be stringified (a cycle, a `BigInt`) has no images.
 */
export function serializeToolResultWithImages(value: unknown): string | undefined {
    let text: string | undefined;
    try {
        text = JSON.stringify(value);
    } catch {
        return undefined;
    }
    if (text === undefined) return undefined;
    return loadNativeCodexItems().serializeToolResultWithImages(text) ?? undefined;
}
