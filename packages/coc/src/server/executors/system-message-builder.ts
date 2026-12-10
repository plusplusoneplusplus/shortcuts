/**
 * System Message Builder
 *
 * Fluent builder for assembling executor system messages. Replaces the
 * deeply-nested free-function pattern with a readable left-to-right chain:
 *
 *   const systemMessage = await systemMessageBuilder()
 *       .appendGlobalSystemPrompt(globalSystemPrompt)
 *       .withBaseRepoInstructions(workingDirectory)
 *       .appendAutoFolder(autoFolderContext)
 *       .build();
 *
 * `build()` is always async and resolves deferred steps in insertion order.
 */

import type { AutoFolderContext, InstructionMode, InstructionScope } from '@plusplusoneplusplus/forge';
import type { SystemMessageConfig } from '@plusplusoneplusplus/coc-agent-sdk';
import {
    buildAutoFolderLocationBlock,
    loadInstructions,
} from '@plusplusoneplusplus/forge';
import { toForwardSlashes } from '@plusplusoneplusplus/coc-agent-sdk/platform/path-utils';
import type { ChatMode } from '../tasks/task-types';
import { resolveInstructionMode } from '../tasks/task-types';
import type { MemoryV2Addon } from './memory-v2-addon';

// ============================================================================
// Internal step types
// ============================================================================

/** A known, pre-computed string block. */
type EagerStep = { kind: 'eager'; block: string };

/** A deferred async step resolved at build time. */
type AsyncStep = { kind: 'async'; resolve: () => Promise<string | undefined> };

/**
 * A conditional step that is only included when prior content already exists.
 * Mirrors the legacy `appendAutoFolderBlock` contract: it was a no-op when
 * the incoming `systemMessage` was `undefined`.
 */
type ConditionalStep = { kind: 'conditional'; block: string };

type Step = EagerStep | AsyncStep | ConditionalStep;

/** Default guidance shared by user-facing agent executors across providers. */
export const DEFAULT_AGENT_INSTRUCTIONS =
    'Act, verify, and persist until complete. Make routine decisions yourself. Ask only when necessary.';

// ============================================================================
// Global admin system prompt block
// ============================================================================

/** Tag wrapping the admin-configured global system prompt block. */
export const GLOBAL_SYSTEM_PROMPT_TAG = 'admin-global-system-prompt';

/**
 * Wrap the admin-configured global system prompt in a labeled block.
 *
 * The block is framed so the model treats it as an operator-wide instruction
 * that *supplements* — never overrides — CoC runtime constraints (read-only
 * mode, tool and permission policy, and other system instructions). The tag
 * also makes the block identifiable in persisted Conversation Metadata.
 *
 * Returns `undefined` when the prompt is empty, undefined, or only whitespace
 * so the default (no global prompt) is inert.
 */
export function buildGlobalSystemPromptBlock(prompt: string | undefined): string | undefined {
    const trimmed = prompt?.trim();
    if (!trimmed) return undefined;
    return [
        `<${GLOBAL_SYSTEM_PROMPT_TAG}>`,
        trimmed,
        `</${GLOBAL_SYSTEM_PROMPT_TAG}>`,
    ].join('\n');
}

// ============================================================================
// SystemMessageBuilder
// ============================================================================

class SystemMessageBuilder {
    private readonly steps: Step[] = [];

    /** Append a raw string block. No-op when the block is empty or undefined. */
    append(block: string | undefined): this {
        if (block) {
            this.steps.push({ kind: 'eager', block });
        }
        return this;
    }

    /**
     * Append the admin-configured global system prompt as a labeled block.
     *
     * Used by user-facing agent sessions so an operator-wide instruction reaches
     * every provider through the shared `systemMessage` channel. The block is
     * framed as supplementing — not overriding — CoC runtime constraints.
     *
     * No-op when the prompt is empty, undefined, or only whitespace.
     */
    appendGlobalSystemPrompt(prompt: string | undefined): this {
        const block = buildGlobalSystemPromptBlock(prompt);
        if (block) {
            this.steps.push({ kind: 'eager', block });
        }
        return this;
    }

    /**
     * Append the redesigned coc-memory v2 context (frozen snapshot + per-turn recall).
     * No-op when the addon has no system message suffix (feature disabled or no facts).
     */
    appendMemoryV2(addon: MemoryV2Addon | undefined): this {
        if (addon?.systemMessageSuffix) {
            this.steps.push({ kind: 'eager', block: addon.systemMessageSuffix });
        }
        return this;
    }

    /**
     * Append the aggregated LLM-tool-guidance block (concatenated `suffix`
     * strings from each enabled addon, as produced by
     * `buildChatTurnContext` (via `chatCtx.toolGuidance`).
     *
     * Lives in the system message rather than appended to the user prompt
     * so the prose is sent exactly once at session creation instead of
     * being repeated on every turn.
     *
     * No-op when `block` is empty, undefined, or only whitespace.
     */
    appendToolGuidance(block: string | undefined): this {
        if (block && block.trim().length > 0) {
            this.steps.push({ kind: 'eager', block });
        }
        return this;
    }

    /**
     * Defer loading per-repo `.github/coc/` instructions.
     * No-op when `workingDir` or `mode` is `undefined`.
     */
    withRepoInstructions(workingDir: string | undefined, mode: ChatMode | undefined): this {
        if (!workingDir || !mode) return this;
        return this.pushRepoInstructions(workingDir, resolveInstructionMode(mode), 'both');
    }

    /**
     * Defer loading the shared `.github/coc/instructions.md` only.
     *
     * The mode-specific half rides the user turn (see `chat-mode-directive.ts`)
     * so the system prompt stays byte-identical across a mid-chat mode switch.
     *
     * No-op when `workingDir` is `undefined`.
     */
    withBaseRepoInstructions(workingDir: string | undefined): this {
        if (!workingDir) return this;
        return this.pushRepoInstructions(workingDir, 'base', 'base');
    }

    private pushRepoInstructions(
        workingDir: string,
        mode: InstructionMode,
        scope: InstructionScope,
    ): this {
        this.steps.push({
            kind: 'async',
            resolve: async () => {
                try {
                    return (await loadInstructions(workingDir, mode, { scope })) ?? undefined;
                } catch {
                    return undefined;
                }
            },
        });
        return this;
    }

    /**
     * Append a directive permitting edits to the attached note file.
     *
     * This step is **conditional**: it is only included when prior content
     * already exists at build time (preserving the same behaviour as
     * `appendAutoFolder`).
     *
     * No-op when `notePath` is `undefined` or empty.
     */
    appendNoteFile(notePath: string | undefined): this {
        if (!notePath) return this;
        const block = `You may also edit the attached note file: \`${notePath}\``;
        this.steps.push({ kind: 'conditional', block });
        return this;
    }

    /**
     * Append the auto-folder location directive.
     *
     * This step is **conditional**: it is only included when prior content
     * already exists at build time. This preserves the legacy behaviour of
     * `appendAutoFolderBlock`, which was a no-op when `systemMessage` was
     * `undefined`.
     *
     * No-op when `ctx` is `undefined`.
     */
    appendAutoFolder(ctx: AutoFolderContext | undefined): this {
        if (!ctx) return this;
        const block = buildAutoFolderLocationBlock(
            toForwardSlashes(ctx.tasksRoot),
            ctx.existingFolders,
        );
        this.steps.push({ kind: 'conditional', block });
        return this;
    }

    /**
     * Resolve all steps in insertion order and return the assembled
     * `SystemMessageConfig`, or `undefined` when nothing was produced.
     */
    async build(): Promise<SystemMessageConfig | undefined> {
        const parts: string[] = [];

        for (const step of this.steps) {
            if (step.kind === 'eager') {
                parts.push(step.block);
            } else if (step.kind === 'async') {
                const value = await step.resolve();
                if (value) parts.push(value);
            } else {
                // conditional: only append when prior content exists
                if (parts.length > 0) {
                    parts.push(step.block);
                }
            }
        }

        if (parts.length === 0) return undefined;
        return { mode: 'append' as const, content: parts.join('\n\n') };
    }
}

// ============================================================================
// Factory
// ============================================================================

/** Create a builder with the default agent instructions as its first block. */
export function systemMessageBuilder(): SystemMessageBuilder {
    return new SystemMessageBuilder().append(DEFAULT_AGENT_INSTRUCTIONS);
}
