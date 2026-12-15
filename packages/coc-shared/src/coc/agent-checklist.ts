/**
 * The AI's progress checklist (shared by the dashboard's checklist card and
 * the server's thread status line). It comes from CoC's own `update_checklist`
 * tool or from the provider's native todo list:
 *
 * - Claude: `TodoWrite` (the whole list each call), or `TaskCreate` /
 *   `TaskUpdate` (one task per call, folded in order).
 * - Codex: `todo_list` items, which the SDK wrapper reports as a `todo_list`
 *   call per change.
 * - Copilot: the CLI's SQL todos, which the SDK wrapper reports as an
 *   `update_todos` call each time they change.
 *
 * Whichever wrote last wins, so the latest list is the checklist.
 */

/** A tool call as the dashboard renders it (`toolName`) or as the store keeps it (`name`). */
export interface ChecklistToolCall {
    id?: string;
    toolName?: string;
    name?: string;
    args?: unknown;
    result?: unknown;
    status?: string;
}

/** The parts of a conversation turn the checklist reads. */
export interface ChecklistTurn {
    role: string;
    timeline?: ReadonlyArray<{ toolCall?: ChecklistToolCall } | null | undefined>;
    toolCalls?: readonly ChecklistToolCall[];
}

/** A CoC LLM tool name without the MCP bridge prefix providers add. */
function bareToolName(name: string): string {
    return name.replace(/^mcp__coc_llm_tools__/, '').replace(/^coc_llm_tools-/, '');
}

export type ChecklistStepStatus = 'done' | 'in_progress' | 'pending';
export interface ChecklistStep { text: string; status: ChecklistStepStatus }
export interface Checklist { title?: string; steps: ChecklistStep[] }

/** Tools that replace the whole list on each call. */
const SNAPSHOT_TOOLS = new Set(['update_checklist', 'TodoWrite', 'todo_list', 'update_todos']);
/** Claude's task tools: one task per call. */
const TASK_TOOLS = new Set(['TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet']);

/** Whether a tool call feeds the checklist card (and so never renders as a tool row). */
export function isChecklistToolName(name: string | undefined): boolean {
    const bare = bareToolName(name ?? '');
    return SNAPSHOT_TOOLS.has(bare) || TASK_TOOLS.has(bare);
}

function safeParse(value: string): any {
    try { return JSON.parse(value); } catch { return undefined; }
}

function callName(call: ChecklistToolCall): string {
    // Stored transcripts name the tool `name`; live events and rendered calls use `toolName`.
    return bareToolName(call.toolName ?? call.name ?? '');
}

function callArgs(call: ChecklistToolCall): any {
    return typeof call.args === 'string' ? safeParse(call.args) : call.args;
}

function text(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

/** A provider's status word as a step status; unknown words read as not started. */
function stepStatus(value: unknown): ChecklistStepStatus | null {
    switch (value) {
        case 'done': case 'completed': case 'complete': return 'done';
        case 'in_progress': case 'in-progress': case 'active': return 'in_progress';
        case 'pending': case 'blocked': case 'todo': case 'not_started': return 'pending';
        default: return null;
    }
}

/** A completed snapshot call's checklist, or null when the call failed or its arguments don't parse. */
export function checklistFromCall(call: ChecklistToolCall | undefined): Checklist | null {
    if (!call || call.status !== 'completed') return null;
    const name = callName(call);
    if (!SNAPSHOT_TOOLS.has(name)) return null;
    const args = callArgs(call);
    const steps: ChecklistStep[] = [];
    if (name === 'update_checklist') {
        for (const step of Array.isArray(args?.steps) ? args.steps : []) {
            const status = step?.status;
            if (text(step?.text) && (status === 'done' || status === 'in_progress' || status === 'pending')) steps.push({ text: text(step.text), status });
        }
        const title = text(args?.title);
        return steps.length === 0 ? null : title ? { title, steps } : { steps };
    }
    if (name === 'TodoWrite') {
        for (const todo of Array.isArray(args?.todos) ? args.todos : []) {
            const status = stepStatus(todo?.status);
            // The current step reads as what is happening ("Running tests").
            const label = status === 'in_progress' ? text(todo?.activeForm) || text(todo?.content) : text(todo?.content);
            if (label && status) steps.push({ text: label, status });
        }
    } else if (name === 'todo_list') {
        // Codex marks items done or not; the first open one is the current step.
        let current = false;
        for (const item of Array.isArray(args?.items) ? args.items : []) {
            const label = text(item?.text);
            if (!label) continue;
            const status: ChecklistStepStatus = item?.completed ? 'done' : current ? 'pending' : 'in_progress';
            if (status === 'in_progress') current = true;
            steps.push({ text: label, status });
        }
    } else {
        for (const todo of Array.isArray(args?.todos) ? args.todos : []) {
            const label = text(todo?.title) || text(todo?.description);
            if (label) steps.push({ text: label, status: stepStatus(todo?.status) ?? 'pending' });
        }
    }
    return steps.length === 0 ? null : { steps };
}

interface Task { id: string; subject: string; activeForm?: string; status: ChecklistStepStatus }

/** The id Claude gave a new task, read from the call's result ("Task #3 created…"). */
function createdTaskId(call: ChecklistToolCall, fallback: string): string {
    const parsed: any = typeof call.result === 'string' ? safeParse(call.result) : call.result;
    const fromJson = parsed?.task?.id;
    if (typeof fromJson === 'string' || typeof fromJson === 'number') return String(fromJson);
    const match = typeof call.result === 'string' ? /#\s*(\w+)/.exec(call.result) : null;
    return match?.[1] ?? fallback;
}

/** Applies one TaskCreate / TaskUpdate call to the task list. */
function applyTaskCall(tasks: Task[], call: ChecklistToolCall): boolean {
    const name = callName(call);
    const args = callArgs(call);
    if (name === 'TaskCreate') {
        const subject = text(args?.subject);
        if (!subject) return false;
        tasks.push({ id: createdTaskId(call, String(tasks.length + 1)), subject, activeForm: text(args?.activeForm) || undefined, status: 'pending' });
        return true;
    }
    if (name === 'TaskUpdate') {
        const index = tasks.findIndex(t => t.id === String(args?.taskId ?? ''));
        if (index < 0) return false;
        if (args?.status === 'deleted') { tasks.splice(index, 1); return true; }
        const task = tasks[index];
        const status = stepStatus(args?.status);
        tasks[index] = {
            ...task,
            ...(text(args?.subject) ? { subject: text(args.subject) } : {}),
            ...(text(args?.activeForm) ? { activeForm: text(args.activeForm) } : {}),
            ...(status ? { status } : {}),
        };
        return true;
    }
    return false;
}

/** Whether a call's arguments say anything (not missing, `{}` or `"{}"`). */
function hasArgs(args: unknown): boolean {
    if (typeof args === 'string') return args.trim() !== '' && args.trim() !== '{}';
    return !!args && typeof args === 'object' && Object.keys(args).length > 0;
}

function calls(turn: ChecklistTurn): ChecklistToolCall[] {
    const timelineCalls = (turn.timeline ?? []).map(item => item?.toolCall).filter((c): c is ChecklistToolCall => !!c);
    const list = timelineCalls.length > 0 ? timelineCalls : (turn.toolCalls ?? []);
    // Timeline items repeat a call as it progresses: keep each call once, at
    // its first position, in its latest state. Copilot's finished rows carry
    // no arguments, so a call keeps the ones it started with.
    const latest = new Map<string, ChecklistToolCall>();
    const order: string[] = [];
    list.forEach((c, i) => {
        const key = c.id || `#${i}`;
        const previous = latest.get(key);
        if (!previous) order.push(key);
        latest.set(key, previous && !hasArgs(c.args) && hasArgs(previous.args) ? { ...c, args: previous.args } : c);
    });
    return order.map(key => latest.get(key)!);
}

/**
 * The latest checklist across the transcript, or null when the AI never kept
 * one. A finished list belongs to the reply that made it: once a later reply
 * starts, it no longer counts unless that reply writes its own. An unfinished
 * list stays current.
 */
export function latestChecklist(turns: readonly ChecklistTurn[]): Checklist | null {
    let list: Checklist | null = null;
    const tasks: Task[] = [];
    for (const turn of turns) {
        if (turn.role !== 'assistant') continue;
        if (list && list.steps.every(step => step.status === 'done')) {
            list = null;
            tasks.length = 0;
        }
        for (const call of calls(turn)) {
            const snapshot = checklistFromCall(call);
            if (snapshot) { list = snapshot; continue; }
            if (call.status === 'failed' || !applyTaskCall(tasks, call)) continue;
            list = tasks.length === 0 ? null : {
                steps: tasks.map(t => ({ text: t.status === 'in_progress' ? t.activeForm ?? t.subject : t.subject, status: t.status })),
            };
        }
    }
    return list;
}

/** What the AI is doing now: the current step of its latest checklist, or null. */
export function currentChecklistStep(turns: readonly ChecklistTurn[]): string | null {
    return latestChecklist(turns)?.steps.find(step => step.status === 'in_progress')?.text ?? null;
}
