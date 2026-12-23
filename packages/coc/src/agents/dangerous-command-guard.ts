/**
 * The dangerous-command guard, provider side.
 *
 * Ask mode auto-approves bare `Bash`, so nothing today stands between the model
 * and `rm -rf /`. This module is the piece that sits in the middle: it screens a
 * shell tool call against the hardcoded Rust rule set in `coc-native` and, when
 * a rule fires, asks the host for a human decision before the command runs.
 *
 * It is deliberately small and free of provider types so both gates use it —
 * Claude's `canUseTool` and Copilot's `onPermissionRequest`.
 *
 * ## Two fail directions, on purpose
 *
 * - **Missing matcher → allow.** `tryMatchDangerousCommand` returns `null` when
 *   the native addon is absent or too old. The guard ships dark and defaults
 *   off, so it must never be the reason a turn breaks on a platform where the
 *   binary did not build. `null` means "not screened, run it as before".
 * - **Missing answer → deny.** Once a rule *has* fired, the command only runs
 *   on an explicit human approval. No approval channel (a cron turn, a Ralph
 *   loop, no attached client) and a channel that throws both deny.
 *
 * ## Session approvals live in the host, not here
 *
 * "Approve for this session" has to outlive a single turn, and a turn is the
 * lifetime of everything in this file. The host owns the chat process, so it
 * owns the set of session-approved rule ids and simply answers
 * `approve-session` again — without re-prompting — the next time the same rule
 * fires. That keeps this module stateless and testable.
 */

import { dangerousCommandVerdict, tryMatchDangerousCommand } from '@plusplusoneplusplus/coc-native';

/** What the user (or the host, on their behalf) decided about one command. */
export type DangerousCommandDecision = 'approve-once' | 'approve-session' | 'deny';

/** The rule that fired, as reported by the native matcher. */
export interface DangerousCommandMatch {
    /** Stable id of the built-in rule, e.g. `rm-recursive-dangerous-target`. */
    ruleId: string;
    /** Human-readable description of what the rule guards against. */
    description: string;
    /** The `;`/`&&`/`||`/`|`-delimited segment the rule actually matched. */
    matchedSegment: string;
}

/** Everything the approval prompt needs to render. */
export interface DangerousCommandApprovalRequest extends DangerousCommandMatch {
    /** The tool whose call was screened (`Bash`). */
    toolName: string;
    /** The full command text as the model asked to run it, not just the segment. */
    command: string;
}

/** Asks a human. Rejecting, or resolving `deny`, blocks the command. */
export type DangerousCommandApprovalHandler = (
    request: DangerousCommandApprovalRequest,
    signal?: AbortSignal,
) => Promise<DangerousCommandDecision>;

/**
 * How a fired rule was resolved, in audit vocabulary.
 *
 * Wider than {@link DangerousCommandDecision} because the audit trail has to
 * name outcomes the approval channel never saw: a turn with no one to ask, and
 * a prompt that failed.
 */
export type DangerousCommandAuditDecision =
    | 'approved-once'
    | 'approved-session'
    | 'denied'
    | 'auto-denied-non-interactive';

/**
 * One line of the audit trail (AC-08). Deliberately carries no command text —
 * a command can contain secrets, and this record is persisted.
 */
export interface DangerousCommandAuditRecord {
    /** Stable id of the rule that fired. */
    ruleId: string;
    /** How it was resolved. */
    decision: DangerousCommandAuditDecision;
    /** ISO timestamp of the decision. */
    timestamp: string;
}

/** Receives one record per fired rule. Must not throw; the guard swallows it either way. */
export type DangerousCommandAuditSink = (record: DangerousCommandAuditRecord) => void;

/** The guard wiring a caller hands to a provider service via `SendMessageOptions`. */
export interface DangerousCommandGuardOptions {
    /** Mirror of the `dangerousCommandGuard.enabled` admin flag. Off → no screening at all. */
    enabled?: boolean;
    /**
     * Host approval prompt. Absent means there is no one to ask, which denies
     * on a match — that is the non-interactive path (cron, schedule, Ralph).
     */
    requestApproval?: DangerousCommandApprovalHandler;
    /**
     * Audit sink (AC-08), called exactly once for every rule that fires —
     * including the non-interactive path, where `requestApproval` is absent and
     * the host would otherwise never learn a command was blocked.
     *
     * It lives here rather than in either gate because there are two gates
     * (Claude's `canUseTool` and Copilot's permission handler) and both route
     * through {@link screenDangerousCommand}, which is the one place that sees
     * every outcome.
     */
    reportDecision?: DangerousCommandAuditSink;
}

/** The verdict on one screened tool call. */
export interface DangerousCommandGuardResult {
    /** Whether the command may run. */
    allowed: boolean;
    /** The rule that fired. Absent when nothing was screened or nothing matched. */
    match?: DangerousCommandMatch;
    /** How the decision was reached. Absent when no rule fired. */
    decision?: DangerousCommandDecision;
    /** Text handed back to the model on a block. Present iff `allowed` is false. */
    denialMessage?: string;
}

/** Tools this guard screens. Shell only — not MCP shell wrappers, not file tools. */
const SCREENED_TOOL_NAMES = new Set(['Bash']);

/** Whether a tool call is one the guard has an opinion about. */
export function isScreenedShellTool(toolName: string): boolean {
    return SCREENED_TOOL_NAMES.has(toolName);
}

/**
 * The command string out of a tool input, or `null` when there is nothing to
 * screen. A `Bash` call always carries `command`; anything else is a shape the
 * guard does not understand and therefore does not gate.
 */
export function extractShellCommand(
    toolName: string,
    input: Record<string, unknown> | undefined,
): string | null {
    if (!isScreenedShellTool(toolName)) return null;
    const command = input?.command;
    if (typeof command !== 'string' || command.trim() === '') return null;
    return command;
}

/**
 * The command text out of a Copilot SDK permission request, or `null` when the
 * request is not a shell ask.
 *
 * Copilot does not hand its permission handler a tool name and an input object
 * the way Claude's `canUseTool` does — it hands over a discriminated request
 * whose `shell` variant carries `fullCommandText`. This narrows that shape
 * structurally rather than by importing the SDK's types, so the guard stays
 * provider-free and testable without `@github/copilot-sdk`.
 */
export function extractPermissionRequestShellCommand(
    request: { kind?: unknown; fullCommandText?: unknown } | undefined,
): string | null {
    if (request?.kind !== 'shell') return null;
    const command = request.fullCommandText;
    if (typeof command !== 'string' || command.trim() === '') return null;
    return command;
}

/** Split a command line the way a POSIX shell would, or `null` when quotes do not close. */
function splitShellWords(line: string): string[] | null {
    const words: string[] = [];
    let word = '';
    let open = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (ch === "'") {
            const end = line.indexOf("'", i + 1);
            if (end < 0) return null;
            word += line.slice(i + 1, end);
            open = true;
            i = end;
        } else if (ch === '"') {
            i++;
            for (; i < line.length && line[i] !== '"'; i++) {
                if (line[i] === '\\' && i + 1 < line.length && '"\\$`'.includes(line[i + 1])) i++;
                word += line[i];
            }
            if (i >= line.length) return null;
            open = true;
        } else if (ch === '\\' && i + 1 < line.length && /[\s'"\\$`]/.test(line[i + 1])) {
            word += line[++i];
            open = true;
        } else if (/\s/.test(ch)) {
            if (open) words.push(word);
            word = '';
            open = false;
        } else {
            word += ch;
            open = true;
        }
    }
    if (open) words.push(word);
    return words;
}

const PS_UTF8_PREFIX = /^try \{ \[Console\]::OutputEncoding=\[System\.Text\.Encoding\]::UTF8 \} catch \{\}\s*/;

/** One layer of `<shell> -c '<script>'`, `powershell -Command <script>` or `cmd /c <script>`. */
function unwrapOnce(command: string): string | null {
    // A Windows path keeps its backslashes: the split only escapes before quotes and spaces.
    const words = splitShellWords(command.trim());
    if (!words || words.length < 3) return null;
    const shell = (words[0].split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.exe$/, '');
    if (/^(?:ba|z|da|k|a)?sh$/.test(shell)) {
        return /^-[a-z]*c[a-z]*$/.test(words[1]) ? words[2] : null;
    }
    if (shell === 'powershell' || shell === 'pwsh') {
        const at = words.findIndex((w, i) => i > 0 && /^-(?:command|c)$/i.test(w));
        if (at < 0 || at + 1 >= words.length) return null;
        return words.slice(at + 1).join(' ').replace(PS_UTF8_PREFIX, '');
    }
    if (shell === 'cmd') {
        const at = words.findIndex((w, i) => i > 0 && /^\/[ck]$/i.test(w));
        if (at < 0 || at + 1 >= words.length) return null;
        return words.slice(at + 1).join(' ');
    }
    return null;
}

/**
 * The command as reported, then each script inside nested shell wrappers.
 * Every layer must be screened: a wrapper can carry words after its script
 * (`bash -c 'ls'; rm -rf ~`) that the inner layer no longer holds. When the
 * text does not split (open quote, heredoc, newline) only the raw text is left.
 */
export function shellCommandLayers(command: string): string[] {
    const layers = [command];
    let current = command;
    for (let depth = 0; depth < 4; depth++) {
        const inner = unwrapOnce(current);
        if (inner === null) break;
        layers.push(inner);
        current = inner;
    }
    return layers;
}

/** The innermost script of nested shell wrappers, or the command unchanged. */
export function unwrapShellCommand(command: string): string {
    return shellCommandLayers(command).pop() as string;
}

/** The matcher seam, so tests do not need the native addon. */
export type DangerousCommandMatcher = (command: string) => {
    matched: boolean;
    ruleId?: string | null;
    description?: string | null;
    matchedSegment?: string | null;
} | null;

/**
 * Screen one tool call and, on a match, resolve it into an allow or a block.
 *
 * Returns `{ allowed: true }` without touching the approval channel whenever
 * the guard is off, the tool is not a shell tool, the matcher is unavailable,
 * or no rule fired — those are all "behaves exactly like today" paths.
 */
export async function screenDangerousCommand(
    toolName: string,
    input: Record<string, unknown> | undefined,
    guard: DangerousCommandGuardOptions | undefined,
    options: { signal?: AbortSignal; matcher?: DangerousCommandMatcher } = {},
): Promise<DangerousCommandGuardResult> {
    if (!guard?.enabled) return { allowed: true };

    const command = extractShellCommand(toolName, input);
    if (command === null) return { allowed: true };

    const matcher = options.matcher ?? tryMatchDangerousCommand;
    // Fail open: `null` is an unavailable native addon, not a clean command.
    let verdict: ReturnType<DangerousCommandMatcher>;
    try {
        verdict = matcher(command);
    } catch {
        verdict = null;
    }
    if (!verdict?.matched) return { allowed: true };

    const match: DangerousCommandMatch = {
        ruleId: verdict.ruleId ?? 'unknown',
        description: verdict.description ?? 'matched a dangerous-command rule',
        matchedSegment: verdict.matchedSegment ?? command,
    };

    let answer: DangerousCommandDecision | 'error' | undefined;
    if (guard.requestApproval) {
        try {
            answer = await guard.requestApproval({ ...match, toolName, command }, options.signal);
        } catch {
            answer = 'error';
        }
    }
    const { result, audit } = dangerousCommandVerdict(match, answer);
    // Every fired rule leaves one audit record. The sink is best-effort: an
    // audit write must never be the reason a turn dies.
    try {
        guard.reportDecision?.({ ruleId: match.ruleId, decision: audit, timestamp: new Date().toISOString() });
    } catch {
        // Ignore — the decision itself still stands.
    }
    return result;
}

/** A matcher that flags a command when it, or any unwrapped layer of it, matches. */
export function layeredMatcher(base: DangerousCommandMatcher = tryMatchDangerousCommand): DangerousCommandMatcher {
    return command => {
        let clean: ReturnType<DangerousCommandMatcher> = null;
        for (const layer of shellCommandLayers(command)) {
            const verdict = base(layer);
            if (verdict?.matched) return verdict;
            clean = clean ?? verdict;
        }
        return clean;
    };
}
