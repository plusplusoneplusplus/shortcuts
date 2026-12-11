import type { ClientConversationTurn, ClientToolCall } from '../types/dashboard';
import { getApplyPatchText, parseApplyPatchFileChanges } from './applyPatchParser';
import { FILE_WRITE_TOOLS } from './fileWriteTools';
import {
    normalizeToolArgs,
    normalizeToolName,
} from '../features/chat/conversation/tool-calls/toolNormalization';

/** File extensions considered "plan/doc" files worth pinning */
export const PINNED_EXTENSIONS = ['.md', '.txt', '.yaml', '.yml', '.json'];

/** Regex to extract file path from tool-complete result prose. */
const CREATED_FILE_RE = /Created file (.+\.\w+)/;

/** Regex to extract file paths from apply_patch result: "Added N file(s): path1, path2" */
const ADDED_FILES_RE = /Added \d+ file\(s\): (.+)/;

/** Regex to extract file paths from Codex apply_patch result lines: "add: path" */
const ADD_FILE_RE = /^add:\s*(.+)$/gm;

/** Shell tool names whose command args may contain file moves. */
const SHELL_MOVE_TOOLS = new Set(['shell', 'bash']);

export interface CreatedFileRecord {
    filePath: string;
    toolCall: ClientToolCall;
    turnIndex: number;
}

/** Resolve the effective tool name, falling back to the raw `name` field on persisted entries. */
function resolveToolName(tc: ClientToolCall): string {
    return tc.toolName || (tc as any).name || '';
}

/**
 * Build a map from toolCallId → args using tool-start timeline entries.
 * tool-start events carry the full parameters while tool-complete may not.
 */
function buildToolStartArgsMap(
    timeline: ClientConversationTurn['timeline']
): Map<string, Record<string, any>> {
    const map = new Map<string, Record<string, any>>();
    for (const item of timeline ?? []) {
        if (item.type === 'tool-start' && item.toolCall) {
            const args = typeof item.toolCall.args === 'object' ? item.toolCall.args ?? {} : {};
            if (item.toolCall.id && Object.keys(args).length > 0) {
                map.set(item.toolCall.id, args);
            }
        }
    }
    return map;
}

/**
 * Build a map from toolCallId → raw string args from tool-start entries.
 * Used for tools like apply_patch where args is a string (patch text).
 */
function buildToolStartStringArgsMap(
    timeline: ClientConversationTurn['timeline']
): Map<string, string> {
    const map = new Map<string, string>();
    for (const item of timeline ?? []) {
        if (item.type === 'tool-start' && item.toolCall) {
            const patchText = getApplyPatchText(item.toolCall.args);
            if (patchText && item.toolCall.id) {
                map.set(item.toolCall.id, patchText);
            }
        }
    }
    return map;
}

/** Try to extract a file path from tool-complete result text. */
function parseFilePathFromResult(result: string | undefined): string {
    if (!result) return '';
    const match = CREATED_FILE_RE.exec(result);
    return match?.[1] ?? '';
}

function getCommandText(args: unknown): string {
    if (!args || typeof args !== 'object') return '';
    const record = args as Record<string, unknown>;
    const value = record.command ?? record.cmd;
    return typeof value === 'string' ? value : '';
}

function splitShellCommands(command: string): string[] {
    const parts: string[] = [];
    let current = '';
    let quote: '"' | "'" | null = null;
    let escaped = false;

    for (let i = 0; i < command.length; i++) {
        const ch = command[i];
        if (escaped) {
            current += ch;
            escaped = false;
            continue;
        }
        if (ch === '\\' && quote !== "'") {
            current += ch;
            escaped = true;
            continue;
        }
        if ((ch === '"' || ch === "'") && !quote) {
            quote = ch;
            current += ch;
            continue;
        }
        if (quote === ch) {
            quote = null;
            current += ch;
            continue;
        }
        if (!quote && (ch === '\n' || ch === ';' || (ch === '&' && command[i + 1] === '&'))) {
            const trimmed = current.trim();
            if (trimmed) parts.push(trimmed);
            current = '';
            if (ch === '&') i++;
            continue;
        }
        current += ch;
    }

    const trimmed = current.trim();
    if (trimmed) parts.push(trimmed);
    return parts;
}

function parseShellWords(command: string): string[] {
    const words: string[] = [];
    let current = '';
    let quote: '"' | "'" | null = null;
    let escaped = false;

    for (let i = 0; i < command.length; i++) {
        const ch = command[i];
        if (escaped) {
            current += ch;
            escaped = false;
            continue;
        }
        if (ch === '\\' && quote !== "'") {
            escaped = true;
            continue;
        }
        if ((ch === '"' || ch === "'") && !quote) {
            quote = ch;
            continue;
        }
        if (quote === ch) {
            quote = null;
            continue;
        }
        if (!quote && /\s/.test(ch)) {
            if (current) {
                words.push(current);
                current = '';
            }
            continue;
        }
        current += ch;
    }

    if (current) words.push(current);
    return words;
}

function extractMovedFilePathsFromCommand(command: string, depth = 0): string[] {
    if (!command || depth > 2) return [];
    const paths: string[] = [];

    for (const part of splitShellCommands(command)) {
        const words = parseShellWords(part);
        if (words.length === 0) continue;

        const executable = words[0].replace(/\\/g, '/').split('/').pop() ?? words[0];
        if ((executable === 'bash' || executable === 'sh') && words.length >= 3) {
            const commandIndex = words.findIndex(word => word === '-c' || word === '-lc');
            if (commandIndex >= 0 && words[commandIndex + 1]) {
                paths.push(...extractMovedFilePathsFromCommand(words[commandIndex + 1], depth + 1));
            }
            continue;
        }

        if (executable !== 'mv' && executable !== 'move') continue;
        const operands = words.slice(1).filter(word => word === '--' || !word.startsWith('-'));
        const dashDashIndex = operands.indexOf('--');
        const fileOperands = dashDashIndex >= 0 ? operands.slice(dashDashIndex + 1) : operands;
        if (fileOperands.length < 2) continue;
        paths.push(fileOperands[fileOperands.length - 1]);
    }

    return paths;
}

function extractApplyPatchResultPaths(result: string): string[] {
    const paths: string[] = [];
    const addedMatch = ADDED_FILES_RE.exec(result);
    if (addedMatch) {
        paths.push(...addedMatch[1].split(',').map(p => p.trim()).filter(Boolean));
    }
    for (const match of result.matchAll(ADD_FILE_RE)) {
        const path = match[1].trim();
        if (path) paths.push(path);
    }
    return paths;
}

/** Extract created file paths from an apply_patch tool call. */
function extractApplyPatchPaths(
    tc: ClientToolCall,
    toolStartStringArgs: Map<string, string>
): string[] {
    const paths: string[] = [];
    const localSeen = new Set<string>();

    // 1. Parse result text from either apply_patch implementation.
    if (tc.result) {
        for (const p of extractApplyPatchResultPaths(tc.result)) {
            const trimmed = p.trim();
            if (trimmed && !localSeen.has(trimmed)) {
                localSeen.add(trimmed);
                paths.push(trimmed);
            }
        }
    }

    // 2. Parse tool-start args when tool-complete args no longer include the patch text.
    const stringArgs = getApplyPatchText(tc.args)
        || (tc.id ? toolStartStringArgs.get(tc.id) : '')
        || '';
    if (stringArgs) {
        for (const change of parseApplyPatchFileChanges(stringArgs)) {
            if (!change.isCreate) continue;
            const trimmed = change.path.trim();
            if (trimmed && !localSeen.has(trimmed)) {
                localSeen.add(trimmed);
                paths.push(trimmed);
            }
        }
    }

    return paths;
}

/**
 * Scan all turns for completed create/write_file/create_file/apply_patch tool calls.
 * Uses turn.timeline (has status) with fallback to turn.toolCalls
 * for historical turns loaded without timeline data.
 *
 * Handles three data-shape variations:
 * 1. Normal: toolName + args.path present on tool-complete
 * 2. Persisted: name (not toolName) field, args may be empty
 * 3. Live SSE: toolName='unknown', args={} — resolved via tool-start or result parsing
 * 4. apply_patch: string args with "*** Add File:" lines, result "Added N file(s): ..."
 *
 * Tool names and args are run through normalizeToolName/normalizeToolArgs so
 * provider-specific shapes are recognised — e.g. Claude Code's PascalCase
 * Write/Edit/MultiEdit (with a `file_path` arg) map to the canonical
 * create/edit tools used by FILE_WRITE_TOOLS.
 */
export function scanTurnsForCreatedFiles(
    turns: ClientConversationTurn[]
): CreatedFileRecord[] {
    const seen = new Set<string>();
    const results: CreatedFileRecord[] = [];

    for (let i = 0; i < turns.length; i++) {
        const turn = turns[i];
        const toolCalls: ClientToolCall[] = [];

        // Build args lookup from tool-start entries (carries full parameters)
        const toolStartArgs = buildToolStartArgsMap(turn.timeline);
        const toolStartStringArgs = buildToolStartStringArgsMap(turn.timeline);

        // Also build a toolName lookup from tool-start entries
        const toolStartNames = new Map<string, string>();
        for (const item of turn.timeline ?? []) {
            if (item.type === 'tool-start' && item.toolCall) {
                const name = resolveToolName(item.toolCall);
                if (item.toolCall.id && name) {
                    toolStartNames.set(item.toolCall.id, name);
                }
            }
        }

        // Primary: timeline events (live + recent history)
        for (const item of turn.timeline ?? []) {
            if (item.type === 'tool-complete' && item.toolCall) {
                toolCalls.push(item.toolCall);
            }
        }
        // Fallback: flat toolCalls array (older history format)
        if (toolCalls.length === 0 && turn.toolCalls?.length) {
            toolCalls.push(...turn.toolCalls);
        }

        for (const tc of toolCalls) {
            // Resolve tool name: tc.toolName > tc.name > matching tool-start name
            const rawName = resolveToolName(tc) !== 'unknown'
                ? resolveToolName(tc)
                : (tc.id && toolStartNames.get(tc.id)) || resolveToolName(tc);

            // Normalize provider-specific names to canonical ones so detection
            // works across providers — e.g. Claude Code's PascalCase
            // Write/Edit/MultiEdit map to create/edit and Bash maps to bash.
            const effectiveName = normalizeToolName(rawName);

            if (SHELL_MOVE_TOOLS.has(effectiveName)) {
                const args = typeof tc.args === 'object' ? tc.args ?? {} : {};
                const command = getCommandText(args)
                    || (tc.id ? getCommandText(toolStartArgs.get(tc.id)) : '');
                const filePaths = extractMovedFilePathsFromCommand(command);
                for (const filePath of filePaths) {
                    if (seen.has(filePath)) continue;
                    const ext = filePath.slice(filePath.lastIndexOf('.'));
                    if (!PINNED_EXTENSIONS.includes(ext)) continue;
                    seen.add(filePath);
                    results.push({ filePath, toolCall: tc, turnIndex: i });
                }
                continue;
            }

            if (!FILE_WRITE_TOOLS.has(effectiveName)) continue;

            // Special handling for apply_patch: may create multiple files
            if (effectiveName === 'apply_patch') {
                const filePaths = extractApplyPatchPaths(tc, toolStartStringArgs);
                for (const filePath of filePaths) {
                    if (seen.has(filePath)) continue;
                    const ext = filePath.slice(filePath.lastIndexOf('.'));
                    if (!PINNED_EXTENSIONS.includes(ext)) continue;
                    seen.add(filePath);
                    results.push({ filePath, toolCall: tc, turnIndex: i });
                }
                continue;
            }

            // Resolve args: tc.args > tool-start args (by toolCallId)
            let rawArgs = typeof tc.args === 'object' ? tc.args ?? {} : {};
            const hasPath = rawArgs.path || rawArgs.filePath || rawArgs.file_path;
            if (!hasPath && tc.id && toolStartArgs.has(tc.id)) {
                rawArgs = toolStartArgs.get(tc.id)!;
            }

            // Normalize args (e.g. Claude's `file_path` → `path`) before reading.
            const args = normalizeToolArgs(effectiveName, rawArgs) as Record<string, any>;

            let filePath: string = args.path || args.filePath || '';

            // Last resort: parse file path from result text
            if (!filePath && tc.result) {
                filePath = parseFilePathFromResult(tc.result);
            }

            if (!filePath || seen.has(filePath)) continue;

            const ext = filePath.slice(filePath.lastIndexOf('.'));
            if (!PINNED_EXTENSIONS.includes(ext)) continue;

            seen.add(filePath);
            results.push({ filePath, toolCall: tc, turnIndex: i });
        }
    }

    return results;
}

/** Detected plan-purpose canvas: the canvas id plus a display title. */
export interface PlanCanvasRecord {
    canvasId: string;
    title: string;
}

/**
 * Tools that write a plan document: `write_artifact` today, `write_canvas` in
 * transcripts recorded before artifacts were split from canvases.
 */
const PLAN_WRITER_TOOLS = new Set(['write_artifact', 'write_canvas']);

/** Extract the record id (`artifactId`, or legacy `canvasId`) from a writer's tool-complete result string. */
function parseCanvasIdFromResult(result: string | undefined): string {
    if (!result) return '';
    try {
        const parsed = JSON.parse(result);
        if (parsed && typeof parsed === 'object') {
            if (typeof parsed.artifactId === 'string') return parsed.artifactId;
            if (typeof parsed.canvasId === 'string') return parsed.canvasId;
        }
    } catch {
        // Not JSON — fall back to a targeted match below.
    }
    const match = /"(?:artifactId|canvasId)"\s*:\s*"([^"]+)"/.exec(result);
    return match?.[1] ?? '';
}

/**
 * Scan all turns for a plan writer call (see {@link PLAN_WRITER_TOOLS}) that declared `purpose: 'plan'`,
 * returning the first match's canvas id and title (first match wins, mirroring
 * `scanTurnsForCreatedFiles`). Returns null when no plan canvas was written.
 *
 * The id comes from the tool-complete result (the create call returns
 * `{ artifactId }`, or `{ canvasId }` in older transcripts); args (carrying `purpose` + `title`) are resolved from the
 * tool-complete entry first, then the tool-start entry for live SSE shapes.
 */
export function scanTurnsForPlanCanvas(
    turns: ClientConversationTurn[]
): PlanCanvasRecord | null {
    for (const turn of turns) {
        const toolStartArgs = buildToolStartArgsMap(turn.timeline);

        const toolStartNames = new Map<string, string>();
        for (const item of turn.timeline ?? []) {
            if (item.type === 'tool-start' && item.toolCall) {
                const name = resolveToolName(item.toolCall);
                if (item.toolCall.id && name) {
                    toolStartNames.set(item.toolCall.id, name);
                }
            }
        }

        const toolCalls: ClientToolCall[] = [];
        for (const item of turn.timeline ?? []) {
            if (item.type === 'tool-complete' && item.toolCall) {
                toolCalls.push(item.toolCall);
            }
        }
        if (toolCalls.length === 0 && turn.toolCalls?.length) {
            toolCalls.push(...turn.toolCalls);
        }

        for (const tc of toolCalls) {
            const rawName = resolveToolName(tc) !== 'unknown'
                ? resolveToolName(tc)
                : (tc.id && toolStartNames.get(tc.id)) || resolveToolName(tc);
            if (!PLAN_WRITER_TOOLS.has(bareCocToolName(normalizeToolName(rawName)))) continue;

            // Resolve args: tc.args > tool-start args (by toolCallId).
            let rawArgs = typeof tc.args === 'object' ? tc.args ?? {} : {};
            if (rawArgs.purpose === undefined && tc.id && toolStartArgs.has(tc.id)) {
                rawArgs = toolStartArgs.get(tc.id)!;
            }
            if (rawArgs.purpose !== 'plan') continue;

            const canvasId = parseCanvasIdFromResult(tc.result);
            if (!canvasId) continue;

            const title = typeof rawArgs.title === 'string' && rawArgs.title.trim()
                ? rawArgs.title.trim()
                : canvasId;
            return { canvasId, title };
        }
    }

    return null;
}

/**
 * A CoC LLM tool name without the MCP bridge prefix providers add
 * (`mcp__coc_llm_tools__write_artifact` from Claude/Codex,
 * `coc_llm_tools-write_artifact` from Copilot).
 */
export function bareCocToolName(name: string): string {
    return name.replace(/^mcp__coc_llm_tools__/, '').replace(/^coc_llm_tools-/, '');
}

/** Tools whose successful result names an artifact the chat created or updated. */
const ARTIFACT_WRITER_TOOLS = new Set(['write_artifact', 'save_artifact_file']);

/** An artifact a chat wrote, as recorded by its writer tool call. */
export interface ChatArtifactRef {
    artifactId: string;
    title: string;
    /** `markdown`, `code`, `svg`, `excalidraw`, `html` or `image`; '' when the result did not say. */
    kind: string;
    revision: number;
}

function parseJsonObject(text: string | undefined): Record<string, unknown> | null {
    if (!text) return null;
    try {
        const parsed = JSON.parse(text);
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

/** Successful artifact writes in one turn, in call order (an artifact written twice appears twice). */
export function scanTurnForArtifacts(turn: ClientConversationTurn): ChatArtifactRef[] {
    const startArgs = buildToolStartArgsMap(turn.timeline);
    const startNames = new Map<string, string>();
    const calls: ClientToolCall[] = [];
    for (const item of turn.timeline ?? []) {
        if (!item.toolCall) continue;
        if (item.type === 'tool-start' && item.toolCall.id) startNames.set(item.toolCall.id, resolveToolName(item.toolCall));
        if (item.type === 'tool-complete') calls.push(item.toolCall);
    }
    if (calls.length === 0 && turn.toolCalls?.length) calls.push(...turn.toolCalls);

    const refs: ChatArtifactRef[] = [];
    for (const tc of calls) {
        const rawName = resolveToolName(tc) || (tc.id ? startNames.get(tc.id) : '') || '';
        if (!ARTIFACT_WRITER_TOOLS.has(bareCocToolName(normalizeToolName(rawName)))) continue;
        const result = parseJsonObject(typeof tc.result === 'string' ? tc.result : undefined);
        if (!result || result.success !== true || typeof result.artifactId !== 'string') continue;
        let args: Record<string, any> = typeof tc.args === 'object' && tc.args ? tc.args : {};
        if (Object.keys(args).length === 0 && tc.id && startArgs.has(tc.id)) args = startArgs.get(tc.id)!;
        const title = typeof result.title === 'string' && result.title.trim() ? result.title.trim()
            : typeof args.title === 'string' && args.title.trim() ? args.title.trim()
                : result.artifactId;
        const kind = typeof result.kind === 'string' ? result.kind
            : typeof args.kind === 'string' ? args.kind : '';
        refs.push({
            artifactId: result.artifactId,
            title,
            kind,
            revision: typeof result.revision === 'number' ? result.revision : 0,
        });
    }
    return refs;
}

/**
 * Every artifact the conversation wrote, once each, in order of first write,
 * carrying its latest title, kind and revision.
 */
export function scanTurnsForArtifacts(turns: ClientConversationTurn[]): ChatArtifactRef[] {
    const byId = new Map<string, ChatArtifactRef>();
    for (const turn of turns) {
        for (const ref of scanTurnForArtifacts(turn)) {
            const previous = byId.get(ref.artifactId);
            byId.set(ref.artifactId, previous ? {
                ...ref,
                // Updates omit what didn't change; keep what an earlier write told us.
                title: ref.title === ref.artifactId ? previous.title : ref.title,
                kind: ref.kind || previous.kind,
            } : ref);
        }
    }
    return [...byId.values()];
}
