/**
 * Defines the CLI commands and options using Commander.
 * Routes parsed arguments to the appropriate command handlers.
 */

import { Command } from 'commander';
import { executeQueueCancel, executeQueueList, executeQueueStatus, executeQueueSubmit } from './commands/queue';
import { resolveServeOptions, resolveWipeDataOptions } from './commands/options-resolver';
import { loadConfigFile, resolveConfig, resolveServeConfigPath, setConfigFilePathOverride } from './config';
import { setColorEnabled } from './logger';
import { executeSkillList, executeSkillInstallBundled, executeSkillInstall, executeSkillDelete, executeSkillCheckUpdates } from './commands/skills';
import {
    executeMarketplaceAdd, executeMarketplaceList, executeMarketplaceRefresh, executeMarketplaceRemove,
    executePluginBrowse, executePluginEnable, executePluginInstall, executePluginList, executePluginRemove, executePluginUpdate,
} from './commands/plugins';
import { resolveDataDir } from './data-dir';
import { readCocVersion } from './server/core/build-metadata';

// ============================================================================
// Exit Codes
// ============================================================================

export { EXIT_CODES } from './exit-codes';

// ============================================================================
// CLI Setup
// ============================================================================

export function createProgram(): Command {
    const program = new Command();

    program
        .name('coc')
        .description('CoC (Copilot of Copilot) - Manage skills and serve your AI dashboard')
        .version(readCocVersion());

    // ========================================================================
    // coc serve
    // ========================================================================

    program
        .command('serve')
        .description('Start the CoC (Copilot Of Copilot) web server')
        .option('-p, --port <number>', 'Port number', (v: string) => parseInt(v, 10))
        .option('-H, --host <string>', 'Bind address')
        .option('-d, --data-dir <path>', 'Data directory (default: COC_DATA_DIR, saved setting, then ~/.coc)')
        .option('-c, --config <path>', 'Config file (default: CLI or COC_DATA_DIR folder, else ~/.coc/config.yaml)')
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
        .option('--mcp', 'Serve the local MCP endpoint at /mcp (Streamable HTTP) for this run', false)
        .action(async (opts: Record<string, unknown>) => {
            // Settle the config file before anything reads it, so a separate
            // data dir never reads or rewrites ~/.coc/config.yaml.
            const { executeServe } = await import('./commands/serve');
            const configPath = resolveServeConfigPath(opts);
            setConfigFilePathOverride(configPath);
            const fileConfig = loadConfigFile();
            const config = resolveConfig(undefined, fileConfig);
            applyGlobalOptions(opts);
            const options = resolveServeOptions(opts, config, fileConfig?.serve?.dataDir);

            // The light launcher's helper (commands/serve-launcher.ts) stops here.
            const { answerFrontAddress } = await import('./commands/serve-launcher');
            const helperExit = await answerFrontAddress({ host: options.host, port: options.port });
            if (helperExit !== undefined) process.exit(helperExit);

            const { BEHIND_FRONT_ENV, serveStart, serveThroughFront } = await import('./commands/serve-front');
            if (!process.env[BEHIND_FRONT_ENV]) {
                const start = serveStart(process.env);
                if ('exitCode' in start) process.exit(start.exitCode);
                process.exit(await serveThroughFront({ binary: start.binary, host: options.host ?? '127.0.0.1', port: options.port ?? 4000 }));
            }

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
            setConfigFilePathOverride(resolveServeConfigPath(opts));
            const fileConfig = loadConfigFile();
            applyGlobalOptions(opts);
            const options = resolveWipeDataOptions(opts, fileConfig?.serve?.dataDir);

            const { executeWipeData } = await import('./commands/wipe-data');
            const exitCode = await executeWipeData(options);
            process.exit(exitCode);
        });

    admin
        .command('compact-db')
        .description('Store tool output once per chat turn and optionally VACUUM processes.db (stop the server first)')
        .option('--vacuum', 'Then swap in a compacted copy without free pages (keeps processes.db.pre-vacuum.bak)', false)
        .option('--batch-size <n>', 'Rows per write transaction', (v: string) => parseInt(v, 10))
        .option('-d, --data-dir <path>', 'Data directory for process storage')
        .option('--no-color', 'Disable colored output')
        .action(async (opts: Record<string, unknown>) => {
            setConfigFilePathOverride(resolveServeConfigPath(opts));
            const fileConfig = loadConfigFile();
            applyGlobalOptions(opts);
            const { executeCompactDb } = await import('./commands/compact-db');
            const exitCode = await executeCompactDb({
                dataDir: resolveDataDir(opts.dataDir as string | undefined, fileConfig?.serve?.dataDir),
                vacuum: Boolean(opts.vacuum),
                batchSize: opts.batchSize as number | undefined,
            });
            process.exit(exitCode);
        });

    // Only coc-server can use Postgres, so it always answers this one (rust-cli.ts).
    admin
        .command('move-db')
        .description('Move the chats to a Postgres database, whose address it asks for (stop the server first)')
        .option('--back', 'Move them back into processes.db', false)
        .option('-d, --data-dir <path>', 'Data directory for process storage')
        .option('--no-color', 'Disable colored output');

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
            const dataDir = resolveDataDir(opts.dataDir);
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
