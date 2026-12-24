/**
 * The user-toggleable LLM tools of chat executor sessions. The table, its
 * feature groups and the off/approval list rules live in coc-native
 * (`rust/core/src/llm_tool_registry/`); this module names them for coc.
 */

import { llmToolGroups, llmToolRegistry, type LlmToolMeta } from '@plusplusoneplusplus/coc-native';

export type { LlmToolMeta, LlmToolParam } from '@plusplusoneplusplus/coc-native';
export {
    filterApprovalRequiredLlmToolNames,
    filterDisabledLlmTools,
    filterRemovedLlmToolNames,
    getEffectiveDefaultDisabledTools,
    getEffectiveLlmToolRegistry,
    isLlmToolApprovalGateable,
    isRemovedLlmToolName,
    isScriptableLlmTool,
} from '@plusplusoneplusplus/coc-native';

const groups = llmToolGroups();

/** Canonical list of user-toggleable LLM tools, in settings display order. */
export const LLM_TOOL_REGISTRY: readonly LlmToolMeta[] = llmToolRegistry();

/** Artifact and canvas-read tools. */
export const CANVAS_LLM_TOOL_NAMES: readonly string[] = groups.canvas;

/** Installed-extension tools, independently gated by `canvasExtensions.enabled`. */
export const CANVAS_EXTENSION_LLM_TOOL_NAMES: readonly string[] = groups.canvasExtension;

/** Tool names belonging to the Kusto feature (gated by `kusto.enabled`). */
export const KUSTO_LLM_TOOL_NAMES: readonly string[] = groups.kusto;

/** Tool names belonging to the System One feature (gated by `LLMToolSystemOne.enabled`). */
export const SYSTEM_ONE_LLM_TOOL_NAMES: readonly string[] = groups.systemOne;

/** Tool names belonging to the tool-scripting feature. */
export const TOOL_SCRIPTING_LLM_TOOL_NAMES: readonly string[] = groups.toolScripting;

/** Tool names belonging to the query-pull-request feature. */
export const QUERY_PULL_REQUEST_LLM_TOOL_NAMES: readonly string[] = groups.queryPullRequest;

/** Tool names belonging to the Chat Pad feature (gated by `features.chatPad`). */
export const CHAT_PAD_LLM_TOOL_NAMES: readonly string[] = groups.chatPad;

/** Tool names disabled by the registry-level default, independent of UI layout mode. */
export const DEFAULT_DISABLED_LLM_TOOLS: string[] = groups.defaultDisabled;

/**
 * Tools that can never be gated behind user approval: `ask_user` is the
 * approval prompt itself, `suggest_follow_ups` and `react` only render chips, and
 * `update_checklist` only renders a card.
 */
export const NON_GATEABLE_LLM_TOOLS: readonly string[] = groups.nonGateable;

/**
 * Tools that ask before running unless the repo opts out
 * (`approvalOptOutLlmTools`). Approval is opt-in for every tool, including
 * `mcp_call` inside scripts.
 */
export const DEFAULT_APPROVAL_REQUIRED_LLM_TOOLS: readonly string[] = groups.defaultApprovalRequired;

/** Names of tools that no longer exist, as a fresh copy. */
export function getRemovedLlmToolNames(): string[] {
    return [...groups.removed];
}
