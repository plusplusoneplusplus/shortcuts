/**
 * Opt-in approval gate for CoC's own LLM tools.
 *
 * A user can mark individual tools "Require approval" per repo
 * (`approvalRequiredLlmTools`). This module wraps those tools' handlers so a
 * call is held until the user answers through the turn's `ask_user` approval
 * prompt. It sits at the CoC tool-handler layer, not on any provider's
 * permission hooks, so Copilot, Claude, and Codex chats behave the same.
 *
 * Kusto management commands always require a fresh foreground approval,
 * independently of preferences and saved session approvals.
 *
 * Which tools are gated, the card labels and the texts are fixed rules owned
 * by coc-native (`executor-policies`, `llmToolApprovalConstants`); this module
 * wraps the handlers and holds the prompt and session approvals. A gated tool
 * that `coc-server` runs itself is settled here all the same.
 */

import { heldForApproval, type Tool, type ToolInvocation, type ToolResultObject } from '../../agents';
import type { ToolCallApprovalOutcome } from '@plusplusoneplusplus/forge';
import type { AskUserApprovalDecision, AskUserLlmToolApproval } from '../llm-tools/ask-user-tool';
import { gatedLlmTools, llmToolApprovalConstants, llmToolApprovalLabel } from '@plusplusoneplusplus/coc-native';
import { DangerousCommandSessionApprovals } from './dangerous-command-session-approvals';

/**
 * How a gated call was settled. `approve-session` covers both a fresh
 * "Approve for this session" answer and a later call it let through.
 */
export type LlmToolApprovalOutcome = ToolCallApprovalOutcome;

export interface LlmToolApprovalRecord {
    toolName: string;
    toolCallId?: string;
    outcome: LlmToolApprovalOutcome;
}

export type LlmToolAskApprovalFn = (request: AskUserLlmToolApproval) => Promise<AskUserApprovalDecision>;

export interface LlmToolApprovalGateInput {
    /** Chat process the turn belongs to — the scope of a session approval. */
    processId?: string;
    /** The repo's `approvalRequiredLlmTools` list; commands are always gated. */
    approvalRequired: readonly string[];
    /**
     * Whether a human can answer this turn. Checked at call time; a
     * non-interactive turn (cron, wakeup, Ralph, workflows) auto-allows
     * unless denyApprovals is set. Kusto commands always deny without a prompt.
     */
    isInteractive: () => boolean;
    /** The turn's approval prompt. Absent → auto-allow preferences, deny commands. */
    getAskApproval: () => LlmToolAskApprovalFn | undefined;
    /** Deny every gated call without consulting prompts or saved session approvals. */
    denyApprovals?: boolean;
    /** Overridable for tests. Defaults to the process-wide store. */
    approvals?: DangerousCommandSessionApprovals;
    /** Called once per gated call with how it was settled. */
    onDecision?: (record: LlmToolApprovalRecord) => void;
}

/**
 * "Approve for this session" memory for gated LLM tools, keyed by
 * `(processId, toolName)`. Same lifetime rules as the dangerous-command store:
 * in memory, per chat process, outliving the turn and the executor.
 */
export const llmToolSessionApprovals = new DangerousCommandSessionApprovals();

/** Pretty-print and cap a tool call's args for the approval card. */
export function formatLlmToolApprovalArgs(args: unknown): { argsJson: string; argsTruncated: boolean } {
    // `JSON.stringify` semantics (`toJSON`, dropped `undefined`, cycles) stay in JavaScript.
    const { LLM_TOOL_APPROVAL_ARGS_CAP } = llmToolApprovalConstants();
    let json: string;
    try {
        json = JSON.stringify(args ?? {}, null, 2) ?? String(args);
    } catch {
        json = String(args);
    }
    if (json.length <= LLM_TOOL_APPROVAL_ARGS_CAP) {
        return { argsJson: json, argsTruncated: false };
    }
    return { argsJson: json.slice(0, LLM_TOOL_APPROVAL_ARGS_CAP), argsTruncated: true };
}

function deniedResult(): ToolResultObject {
    const { LLM_TOOL_DENIED_MESSAGE } = llmToolApprovalConstants();
    return { textResultForLlm: LLM_TOOL_DENIED_MESSAGE, resultType: 'denied', error: LLM_TOOL_DENIED_MESSAGE };
}

/**
 * Wrap Kusto commands and handlers listed in `approvalRequired`. Tools not listed,
 * not gateable (`ask_user`, `suggest_follow_ups`), or without a handler are
 * returned as-is.
 */
export function applyLlmToolApprovalGate(tools: Tool<any>[], input: LlmToolApprovalGateInput): Tool<any>[] {
    const gated = gatedLlmTools(input.approvalRequired, tools.map(tool => tool.name));
    if (gated.size === 0) return tools;
    const {
        KUSTO_COMMAND_TOOL, LLM_TOOL_UNATTENDED_DENIED_MESSAGE, KUSTO_COMMAND_APPROVAL_REQUIRED_MESSAGE,
    } = llmToolApprovalConstants();

    const approvals = input.approvals ?? llmToolSessionApprovals;

    return tools.map((tool) => {
        const handler = tool.handler;
        if (!handler || !gated.has(tool.name)) return tool;

        const command = tool.name === KUSTO_COMMAND_TOOL;
        /** The refusal, or nothing when the call may run. */
        const settle = async (args: unknown, invocation: ToolInvocation): Promise<ToolResultObject | undefined> => {
            if (command) invocation?.signal?.throwIfAborted();
            const report = (outcome: LlmToolApprovalOutcome) => input.onDecision?.({
                toolName: tool.name,
                ...(invocation?.toolCallId ? { toolCallId: invocation.toolCallId } : {}),
                outcome,
            });

            if (input.denyApprovals) {
                report('deny');
                return {
                    textResultForLlm: LLM_TOOL_UNATTENDED_DENIED_MESSAGE,
                    resultType: 'denied',
                    error: LLM_TOOL_UNATTENDED_DENIED_MESSAGE,
                };
            }

            const askApproval = input.isInteractive() ? input.getAskApproval() : undefined;
            if (!askApproval) {
                if (command) {
                    report('deny');
                    return {
                        textResultForLlm: KUSTO_COMMAND_APPROVAL_REQUIRED_MESSAGE,
                        resultType: 'denied',
                        error: KUSTO_COMMAND_APPROVAL_REQUIRED_MESSAGE,
                    };
                }
                report('auto-allowed');
                return undefined;
            }

            if (!command && input.processId && approvals.has(input.processId, tool.name)) {
                report('approve-session');
                return undefined;
            }

            const decision = await askApproval({
                kind: 'llm-tool',
                toolName: tool.name,
                label: llmToolApprovalLabel(tool.name),
                ...formatLlmToolApprovalArgs(args),
            });
            report(decision);

            if (decision !== 'approve-once' && decision !== 'approve-session') return deniedResult();
            if (command) invocation?.signal?.throwIfAborted();
            // The shared prompt offers session approval; for commands that answer
            // authorizes this call only. Every later command prompts again.
            if (!command && decision === 'approve-session' && input.processId) {
                approvals.add(input.processId, tool.name);
            }
            return undefined;
        };
        const gatedHandler = async (args: unknown, invocation: ToolInvocation): Promise<unknown> => {
            // Hold the exact arguments shown for approval, even if the caller
            // mutates its input while the user is deciding.
            const callArgs = command ? structuredClone(args) : args;
            return await settle(callArgs, invocation) ?? handler(callArgs, invocation);
        };

        return heldForApproval(tool, { ...tool, handler: gatedHandler }, settle);
    });
}
