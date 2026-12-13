/**
 * Defines the CLI commands and options using Commander.
 * Routes parsed arguments to the appropriate command handlers.
 */

import { Command } from 'commander';
import { executeRun } from './commands/run';
import { executeValidate } from './commands/validate';
import { executeList } from './commands/list';
import { executeQueueCancel, executeQueueList, executeQueueStatus, executeQueueSubmit } from './commands/queue';
import { resolveRunOptions, resolveListOptions, resolveServeOptions, resolveWipeDataOptions } from './commands/options-resolver';
import { resolveConfig } from './config';
import { setColorEnabled } from './logger';
import { executeSkillList, executeSkillInstallBundled, executeSkillInstall, executeSkillDelete, executeSkillCheckUpdates } from './commands/skills';
import {
    executeMarketplaceAdd, executeMarketplaceList, executeMarketplaceRefresh, executeMarketplaceRemove,
    executePluginBrowse, executePluginEnable, executePluginInstall, executePluginList, executePluginRemove, executePluginUpdate,
} from './commands/plugins';
import { readFileSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8'));

// ============================================================================
// Exit Codes
// ============================================================================

export const EXIT_CODES = {
    SUCCESS: 0,
    EXECUTION_ERROR: 1,
    CONFIG_ERROR: 2,
    AI_UNAVAILABLE: 3,
    RESTART_REQUESTED: 75,
    CANCELLED: 130,
} as const;

// ============================================================================
// CLI Setup
// ============================================================================

export function createProgram(): Command {
    const program = new Command();

    program
        .name('coc')
        .description('CoC (Copilot of Copilot) - Run AI workflows, manage skills, and serve your AI dashboard')
        .version(pkg.version);

    // ========================================================================
    // coc run <path>
    // ========================================================================

    program
        .command('run')
        .description('Execute a workflow from a YAML file')
        .argument('<path>', 'Path to pipeline.yaml or workflow package directory')
        .option('-m, --model <model>', 'Override AI model')
        .option('-p, --parallel <number>', 'Override parallelism limit', parseInt)
        .option('-o, --output <format>', 'Output format: table, json, csv, markdown', 'table')
        .option('-f, --output-file <path>', 'Write results to file instead of stdout')
        .option('-w, --workspace-root <path>', 'Workspace root for skill resolution')
        .option('--param <key=value...>', 'Workflow parameters (repeatable)', collectParams, {})
        .option('-v, --verbose', 'Verbose logging (shorthand for --log-level debug)', false)
        .option('--log-level <level>', 'Log level: trace, debug, info, warn, error, fatal', 'info')
        .option('--log-dir <path>', 'Directory for .ndjson log files (default: no file logging)')
        .option('--dry-run', 'Parse and validate without executing', false)
        .option('--timeout <seconds>', 'Overall execution timeout in seconds', parseInt)
        .option('--no-color', 'Disable colored output')
        .option('--approve-permissions', 'Auto-approve all AI permission requests', false)
        .option('--no-persist', 'Do not save run results to process store')
        .action(async (pipelinePath: string, opts: Record<string, unknown>) => {
            const config = resolveConfig();
            applyGlobalOptions(opts);
            const options = resolveRunOptions(opts, config);

            const exitCode = await executeRun(pipelinePath, options);
            process.exit(exitCode);
        });

    // ========================================================================
    // coc validate <path>
    // ========================================================================

    program
        .command('validate')
        .description('Validate a workflow YAML file without executing')
        .argument('<path>', 'Path to pipeline.yaml or workflow package directory')
        .option('--no-color', 'Disable colored output')
        .action((pipelinePath: string, opts: Record<string, unknown>) => {
            const config = resolveConfig();
            applyGlobalOptions(opts);

            const exitCode = executeValidate(pipelinePath);
            process.exit(exitCode);
        });

    // ========================================================================
    // coc list [dir]
    // ========================================================================

    program
        .command('list')
        .description('List workflow packages in a directory')
        .argument('[dir]', 'Directory to scan for workflow packages', '.')
        .option('-o, --output <format>', 'Output format: table, json, csv, markdown', 'table')
        .option('--no-color', 'Disable colored output')
        .action((dirPath: string, opts: Record<string, unknown>) => {
            const config = resolveConfig();
            applyGlobalOptions(opts);
            const { format } = resolveListOptions(opts, config);

            const exitCode = executeList(dirPath, format);
            process.exit(exitCode);
        });

    // ========================================================================
    // coc serve
    // ========================================================================

    program
        .command('serve')
        .description('Start the CoC (Copilot Of Copilot) web server')
        .option('-p, --port <number>', 'Port number', (v: string) => parseInt(v, 10))
        .option('-H, --host <string>', 'Bind address')
        .option('-d, --data-dir <path>', 'Data directory for process storage')
        .option('--no-open', 'Don\'t auto-open browser')
        .option('--theme <theme>', 'UI theme: auto, light, dark')
        .option('--drain-timeout <seconds>', 'Max wait for queue drain on shutdown (default: infinite)', (v: string) => parseInt(v, 10))
        .option('--no-drain', 'Skip graceful queue draining on shutdown')
        .option('--queue-restart-policy <policy>', 'Policy for tasks running at restart: fail, requeue, requeue-if-retriable')
        .option('--queue-history-limit <number>', 'Max history entries to persist per repo', (v: string) => parseInt(v, 10))
        .option('--queue-restart-delay <ms>', 'Delay in ms before processing restored tasks after restart', (v: string) => parseInt(v, 10))
        .option('--log-level <level>', 'Log level: trace, debug, info, warn, error, fatal', 'info')
        .option('--log-dir <path>', 'Directory for .ndjson log files (default: <data-dir>/logs)')
        .option('--no-color', 'Disable colored output')
        .option('--container-url <url>', 'Connect to container in call-home mode (agent registers to container)')
        .option('--container-agent-name <name>', 'Agent name for container registration (default: hostname)')
        .option('--mcp', 'Serve the local MCP endpoint at /mcp (Streamable HTTP) for this run', false)
        .action(async (opts: Record<string, unknown>) => {
            const config = resolveConfig();
            applyGlobalOptions(opts);
            const options = resolveServeOptions(opts, config);

            const { executeServe } = await import('./commands/serve');
            const exitCode = await executeServe(options);
            process.exit(exitCode);
        });

    // ========================================================================
    // coc queue
    // ========================================================================

    const queue = program
        .command('queue')
        .description('Submit and manage CoC server queue tasks');

    queue
        .command('submit')
        .description('Submit a chat task to the queue')
        .argument('[message]', 'Prompt text (reads from stdin when omitted)')
        .option('--mode <mode>', 'Chat mode: ask, autopilot', 'autopilot')
        .option('--provider <provider>', 'Agent provider: copilot, codex, claude')
        .option('--effort-tier <tier>', 'Effort tier: low, medium, high')
        .option('--model <model>', 'Explicit model override')
        .option('--reasoning-effort <effort>', 'Reasoning effort: low, medium, high, xhigh')
        .option('--workspace-id <id>', 'Workspace ID (defaults to the registered workspace for cwd)')
        .option('--priority <priority>', 'Queue priority: low, normal, high', 'normal')
        .option('--display-name <name>', 'Human-readable label for the task')
        .option('--server-url <url>', 'CoC server URL (default: COC_SERVER_URL or http://localhost:4000)')
        .option('-o, --output <format>', 'Output format: text, json', 'text')
        .action(async (message: string | undefined, opts: Record<string, unknown>) => {
            applyGlobalOptions(opts);
            const exitCode = await executeQueueSubmit(message, opts);
            process.exit(exitCode);
        });

    queue
        .command('list')
        .description('List queued and running queue tasks')
        .option('--workspace-id <id>', 'Filter by workspace')
        .option('--repo-id <id>', 'Filter by repo')
        .option('--status <status>', 'Filter by status: queued, running, completed, failed, cancelled')
        .option('--limit <n>', 'Max tasks to show', '20')
        .option('--server-url <url>', 'CoC server URL (default: COC_SERVER_URL or http://localhost:4000)')
        .option('-o, --output <format>', 'Output format: table, json', 'table')
        .action(async (opts: Record<string, unknown>) => {
            applyGlobalOptions(opts);
            const exitCode = await executeQueueList(opts);
            process.exit(exitCode);
        });

    queue
        .command('cancel')
        .description('Cancel a queued or running queue task')
        .argument('<taskId>', 'Queue task ID to cancel')
        .option('--reason <reason>', 'Optional cancellation reason')
        .option('--server-url <url>', 'CoC server URL (default: COC_SERVER_URL or http://localhost:4000)')
        .action(async (taskId: string, opts: Record<string, unknown>) => {
            applyGlobalOptions(opts);
            const exitCode = await executeQueueCancel(taskId, opts);
            process.exit(exitCode);
        });

    queue
        .command('status')
        .description('Show the current status of a queue task')
        .argument('<taskId>', 'Queue task ID to inspect')
        .option('--server-url <url>', 'CoC server URL (default: COC_SERVER_URL or http://localhost:4000)')
        .option('-o, --output <format>', 'Output format: text, json', 'text')
        .action(async (taskId: string, opts: Record<string, unknown>) => {
            applyGlobalOptions(opts);
            const exitCode = await executeQueueStatus(taskId, opts);
            process.exit(exitCode);
        });

    // ========================================================================
    // coc admin wipe-data
    // ========================================================================

    const admin = program
        .command('admin')
        .description('Administrative commands');

    admin
        .command('wipe-data')
        .description('Delete all runtime data (processes, workspaces, queues, preferences)')
        .option('--confirm', 'Skip interactive confirmation', false)
        .option('--dry-run', 'Preview what would be deleted without executing', false)
        .option('-d, --data-dir <path>', 'Data directory for process storage')
        .option('--no-color', 'Disable colored output')
        .action(async (opts: Record<string, unknown>) => {
            const config = resolveConfig();
            applyGlobalOptions(opts);
            const options = resolveWipeDataOptions(opts, config);

            const { executeWipeData } = await import('./commands/wipe-data');
            const exitCode = await executeWipeData(options);
            process.exit(exitCode);
        });

    // ========================================================================
    // coc skills
    // ========================================================================

    const skills = program
        .command('skills')
        .description('Manage Agent Skills in .github/skills/ or globally in ~/.coc/skills/');

    skills
        .command('list')
        .description('List installed skills')
        .option('-w, --workspace <path>', 'Workspace root directory (defaults to cwd)')
        .option('-g, --global', 'List global skills from ~/.coc/skills/')
        .option('-a, --all', 'List both global and repo skills')
        .option('--no-color', 'Disable colored output')
        .action(async (opts: Record<string, unknown>) => {
            applyGlobalOptions(opts);
            const exitCode = await executeSkillList({
                workspace: opts.workspace as string | undefined,
                global: opts.global as boolean | undefined,
                all: opts.all as boolean | undefined,
            });
            process.exit(exitCode);
        });

    skills
        .command('install-bundled [names...]')
        .description('Install bundled skills')
        .option('-w, --workspace <path>', 'Workspace root directory (defaults to cwd)')
        .option('-g, --global', 'Install to global ~/.coc/skills/ directory')
        .option('--replace', 'Replace existing skills', false)
        .option('--no-color', 'Disable colored output')
        .action(async (names: string[], opts: Record<string, unknown>) => {
            applyGlobalOptions(opts);
            const exitCode = await executeSkillInstallBundled(names, {
                workspace: opts.workspace as string | undefined,
                replace: opts.replace as boolean | undefined,
                global: opts.global as boolean | undefined,
            });
            process.exit(exitCode);
        });

    skills
        .command('install <source>')
        .description('Install skills from a GitHub URL or local path')
        .option('-w, --workspace <path>', 'Workspace root directory (defaults to cwd)')
        .option('-g, --global', 'Install to global ~/.coc/skills/ directory')
        .option('--replace', 'Replace existing skills', false)
        .option('--select <names>', 'Comma-separated list of skill names to install')
        .option('--no-color', 'Disable colored output')
        .action(async (source: string, opts: Record<string, unknown>) => {
            applyGlobalOptions(opts);
            const exitCode = await executeSkillInstall(source, {
                workspace: opts.workspace as string | undefined,
                replace: opts.replace as boolean | undefined,
                select: opts.select as string | undefined,
                global: opts.global as boolean | undefined,
            });
            process.exit(exitCode);
        });

    skills
        .command('delete <name>')
        .description('Delete an installed skill')
        .option('-w, --workspace <path>', 'Workspace root directory (defaults to cwd)')
        .option('-g, --global', 'Delete from global ~/.coc/skills/ directory')
        .option('--no-color', 'Disable colored output')
        .action(async (name: string, opts: Record<string, unknown>) => {
            applyGlobalOptions(opts);
            const exitCode = await executeSkillDelete(name, {
                workspace: opts.workspace as string | undefined,
                global: opts.global as boolean | undefined,
            });
            process.exit(exitCode);
        });

    skills
        .command('check-updates')
        .description('Check for available updates to globally-installed bundled skills')
        .option('--no-color', 'Disable colored output')
        .action(async (opts: Record<string, unknown>) => {
            applyGlobalOptions(opts);
            const exitCode = await executeSkillCheckUpdates();
            process.exit(exitCode);
        });

    // ========================================================================
    // coc plugin
    // ========================================================================

    const plugin = program
        .command('plugin')
        .alias('plugins')
        .description('Manage Claude and Copilot plugins in ~/.coc/plugins/ (GitHub marketplaces, private repos via connected accounts)');
    const exit = (code: number) => process.exit(code);

    const marketplace = plugin.command('marketplace').description('Manage plugin marketplaces');
    marketplace.command('add <source>').description('Add a marketplace: owner/repo[#ref], a GitHub URL, or a local folder')
        .action(async (source: string) => exit(await executeMarketplaceAdd(source)));
    marketplace.command('list').description('List added marketplaces')
        .action(async () => exit(await executeMarketplaceList()));
    marketplace.command('refresh [name]').description('Re-read one or every marketplace catalog')
        .action(async (name?: string) => exit(await executeMarketplaceRefresh(name)));
    marketplace.command('remove <name>').description('Remove a marketplace')
        .option('--force', 'Also remove plugins installed from it', false)
        .action(async (name: string, opts: { force?: boolean }) => exit(await executeMarketplaceRemove(name, { force: opts.force })));

    plugin.command('browse [marketplace]').description('List plugins offered by added marketplaces')
        .action(async (name?: string) => exit(await executePluginBrowse(name)));
    plugin.command('install <spec>').description('Install plugin@marketplace, owner/repo[:path][#ref], or a local folder')
        .action(async (spec: string) => exit(await executePluginInstall(spec)));
    plugin.command('list').description('List installed plugins')
        .action(async () => exit(await executePluginList()));
    plugin.command('update [id]').description('Update one plugin, or check every plugin for updates')
        .option('--all', 'Install every available update', false)
        .action(async (id: string | undefined, opts: { all?: boolean }) => exit(await executePluginUpdate(id, { all: opts.all })));
    plugin.command('remove <id>').alias('uninstall').description('Remove an installed plugin')
        .option('--delete-data', "Also delete the plugin's data folder", false)
        .action(async (id: string, opts: { deleteData?: boolean }) => exit(await executePluginRemove(id, { deleteData: opts.deleteData })));
    for (const [name, enabled] of [['enable', true], ['disable', false]] as const) {
        plugin.command(`${name} <id>`).description(`${enabled ? 'Turn on' : 'Turn off'} a plugin for every chat, a project, or one chat`)
            .option('--project <id>', 'Only for this project')
            .option('--chat <id>', 'Only for this chat')
            .action(async (id: string, opts: { project?: string; chat?: string }) => exit(await executePluginEnable(id, enabled, opts)));
    }

    // Git credential helper the server points Git at for hosts with a
    // connected GitHub account (see server/accounts/git-credential-helper.ts).
    program
        .command('git-credential <operation>', { hidden: true })
        .description('Git credential helper for connected accounts')
        .option('-d, --data-dir <path>', 'CoC data directory')
        .action(async (operation: string, opts: { dataDir?: string }) => {
            const { runGitCredentialHelper } = await import('./server/accounts/git-credential-helper');
            const chunks: Buffer[] = [];
            for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
            const dataDir = opts.dataDir || process.env.COC_DATA_DIR || join(homedir(), '.coc');
            try {
                exit(await runGitCredentialHelper(dataDir, operation, {
                    input: Buffer.concat(chunks).toString('utf8'),
                    cwd: process.cwd(),
                    write: text => process.stdout.write(text),
                }));
            } catch (error) {
                process.stderr.write(`coc git-credential: ${error instanceof Error ? error.message : String(error)}\n`);
                exit(1);
            }
        });

    return program;
}

// ============================================================================
// Helpers
// ============================================================================

/**
 * Collect --param key=value pairs into an object
 */
function collectParams(value: string, previous: Record<string, string>): Record<string, string> {
    const [key, ...rest] = value.split('=');
    if (key && rest.length > 0) {
        previous[key] = rest.join('=');
    }
    return previous;
}

/**
 * Apply global options (colors, verbosity) based on CLI flags and config
 */
function applyGlobalOptions(opts: Record<string, unknown>): void {
    // Handle --no-color: commander sets color: false when --no-color is used
    if (opts.color === false) {
        setColorEnabled(false);
    }

    // Also respect NO_COLOR env variable
    if (process.env.NO_COLOR !== undefined) {
        setColorEnabled(false);
    }
}
