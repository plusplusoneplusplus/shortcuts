/**
 * A running chat's status line from its latest tool call, for when the
 * provider reports no intent or todo step (GPT models on Copilot rarely call
 * `report_intent`). Short and phrased as status ("Running: …", "Reading x"),
 * never as the chat's reply.
 */

/** Tools that say nothing about what the chat is doing, or set the status themselves. */
const SILENT_TOOLS = new Set([
    'report_intent', 'suggest_follow_ups', 'react', 'update_checklist', 'update_todos', 'TodoWrite', 'todo_list',
    'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'task_complete', 'read_bash', 'write_bash', 'stop_bash',
    'list_bash', 'read_powershell', 'write_powershell', 'stop_powershell', 'list_powershell',
]);

const SHELL_TOOLS = new Set(['bash', 'Bash', 'powershell', 'shell', 'run_in_terminal', 'exec_command', 'command_execution']);
const READ_TOOLS = new Set(['view', 'Read', 'read_file', 'read']);
const EDIT_TOOLS = new Set(['edit', 'Edit', 'str_replace', 'str_replace_editor', 'create', 'Write', 'write', 'apply_patch', 'MultiEdit', 'NotebookEdit']);
const SEARCH_TOOLS = new Set(['grep', 'Grep', 'glob', 'Glob', 'rg', 'search', 'file_search']);
const FETCH_TOOLS = new Set(['web_fetch', 'WebFetch', 'fetch']);
const SUBAGENT_TOOLS = new Set(['task', 'Task', 'Agent']);

const MAX = 120;

function bareToolName(name: string): string {
    return name.replace(/^mcp__coc_llm_tools__/, '').replace(/^coc_llm_tools-/, '');
}

function str(value: unknown): string {
    return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
}

function clip(text: string): string {
    return text.length > MAX ? `${text.slice(0, MAX - 1).trimEnd()}…` : text;
}

function baseName(path: string): string {
    const parts = path.split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] ?? path;
}

function hostOf(url: string): string {
    try { return new URL(url).host || url; } catch { return url; }
}

/** The caller's own short description of the call, without a closing period. */
function describedAs(args: Record<string, unknown>): string {
    return str(args.description).replace(/[.;:]+$/, '');
}

/**
 * Status line for a tool call that just started, or null when the call says
 * nothing useful (status tools, todo tools, follow-up suggestions).
 */
export function toolActivityStatus(toolName: string | undefined, args: Record<string, unknown> | undefined): string | null {
    const name = bareToolName(toolName ?? '');
    if (!name || SILENT_TOOLS.has(name)) return null;
    const a = args ?? {};
    const described = describedAs(a);
    if (SHELL_TOOLS.has(name)) {
        if (described) return clip(`Running: ${described}`);
        const command = str(a.command ?? a.cmd).split(/ (?:&&|\|\||;) /)[0];
        return command ? clip(`Running: ${command}`) : 'Running a command';
    }
    if (SUBAGENT_TOOLS.has(name)) return clip(described ? `Subagent: ${described}` : 'Running a subagent');
    const path = str(a.path ?? a.file_path ?? a.filePath ?? a.notebook_path);
    if (READ_TOOLS.has(name)) return path ? clip(`Reading ${baseName(path)}`) : 'Reading files';
    if (EDIT_TOOLS.has(name)) return path ? clip(`Editing ${baseName(path)}`) : 'Editing files';
    if (SEARCH_TOOLS.has(name)) {
        const pattern = str(a.pattern ?? a.query);
        return pattern ? clip(`Searching: ${pattern}`) : 'Searching files';
    }
    if (FETCH_TOOLS.has(name)) {
        const url = str(a.url);
        return url ? clip(`Fetching ${hostOf(url)}`) : 'Fetching a page';
    }
    if (described) return clip(described);
    return clip(`Using ${name.replace(/^mcp__/, '').replace(/__/g, ' ')}`);
}
