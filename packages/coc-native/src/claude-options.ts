/**
 * A Claude Code session's fixed settings, planned natively
 * (`rust/core/src/claude/options.rs`): the CLI's model and effort names, the
 * permission mode, extra folders, the write sandbox for read-only folders,
 * blocked built-ins and the system prompt.
 */

import * as os from 'os';
import { loadNativeAddon, nativeAddonStatus, NativeAddonLoadError } from './loader';
import type * as Bindings from './native-bindings';

/** The turn options the plan reads; folders and platform default to this process's. */
export type ClaudeSessionInput = Omit<Bindings.ClaudeSessionInput, 'homeDir' | 'tempDir' | 'platform'>
    & Partial<Pick<Bindings.ClaudeSessionInput, 'homeDir' | 'tempDir' | 'platform'>>;

export interface ClaudeSessionPlan {
    model?: string;
    effort?: string;
    permissionMode: 'bypassPermissions' | 'acceptEdits';
    allowDangerouslySkipPermissions: boolean;
    askModeAllowedTools: string[];
    guardsAskModeShell: boolean;
    additionalDirectories: string[];
    /** `Read(//<folder>/**)` per read-only folder, for the allowed tools. */
    readOnlyAllowRules: string[];
    /** `Edit(//<folder>/**)` per read-only folder, for the disallowed tools. */
    readOnlyDenyRules: string[];
    sandbox?: { allowWrite: string[]; denyWrite: string[] };
    disallowedTools: string[];
    systemPrompt?: { text: string; mode: 'replace' | 'append' };
}

/** The slice of the addon this capability needs. */
export interface NativeClaudeOptionsAddon {
    claudePlanSession: typeof Bindings.claudePlanSession;
    claudeNormalizeToolName: typeof Bindings.claudeNormalizeToolName;
    claudeStopsAfterTool: typeof Bindings.claudeStopsAfterTool;
}

function isClaudeOptionsAddon(addon: unknown): addon is NativeClaudeOptionsAddon {
    const candidate = addon as Partial<NativeClaudeOptionsAddon> | null;
    return typeof candidate?.claudePlanSession === 'function'
        && typeof candidate.claudeNormalizeToolName === 'function'
        && typeof candidate.claudeStopsAfterTool === 'function';
}

let cached: NativeClaudeOptionsAddon | undefined;

/** Required Claude options capability; a missing or stale addon is a hard error. */
export function loadNativeClaudeOptions(): NativeClaudeOptionsAddon {
    if (cached) return cached;
    const addon = loadNativeAddon();
    if (isClaudeOptionsAddon(addon)) return (cached = addon);
    throw new NativeAddonLoadError(
        `@plusplusoneplusplus/coc-native: ${nativeAddonStatus().binaryPath} loaded but does not export the Claude options capability.\n` +
            'Rebuild it with `npm run build:native -w packages/coc-native`.',
    );
}

/** Plans a Claude Code session's settings from a turn's options. */
export function planClaudeSession(input: ClaudeSessionInput): ClaudeSessionPlan {
    const plan = loadNativeClaudeOptions().claudePlanSession({
        ...input,
        homeDir: input.homeDir ?? os.homedir(),
        tempDir: input.tempDir ?? os.tmpdir(),
        platform: input.platform ?? process.platform,
    });
    return {
        ...(plan.model != null ? { model: plan.model } : {}),
        ...(plan.effort != null ? { effort: plan.effort } : {}),
        permissionMode: plan.permissionMode as ClaudeSessionPlan['permissionMode'],
        allowDangerouslySkipPermissions: plan.allowDangerouslySkipPermissions,
        askModeAllowedTools: plan.askModeAllowedTools,
        guardsAskModeShell: plan.guardsAskModeShell,
        additionalDirectories: plan.additionalDirectories,
        readOnlyAllowRules: plan.readOnlyAllowRules,
        readOnlyDenyRules: plan.readOnlyDenyRules,
        ...(plan.sandbox ? { sandbox: { allowWrite: plan.sandbox.allowWrite, denyWrite: plan.sandbox.denyWrite } } : {}),
        disallowedTools: plan.disallowedTools,
        ...(plan.systemPrompt != null
            ? { systemPrompt: { text: plan.systemPrompt, mode: plan.systemPromptMode as 'replace' | 'append' } }
            : {}),
    };
}

/** A Claude tool name as CoC reports it (bridged tools bare, `Agent`/`Task` as `task`). */
export function normalizeClaudeToolName(name: string): string {
    return loadNativeClaudeOptions().claudeNormalizeToolName(name);
}

/** Whether the `PostToolUse` hook ends the turn (the main agent's `suggest_follow_ups`). */
export function claudeStopsAfterTool(toolName: string | undefined, agentId: boolean): boolean {
    return loadNativeClaudeOptions().claudeStopsAfterTool(toolName, agentId);
}
