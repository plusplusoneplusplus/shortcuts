//! The commands of `coc`, as `packages/coc/src/cli.ts` declares them. A test
//! (`coc/test/conformance/rust-front-command-line.conformance.test.ts`)
//! compares the help of every one with commander's.

use super::parser::{Arg, Command, Opt, OptionValue};

fn flag(flags: &'static str, description: &'static str) -> Opt {
    Opt { flags, description, default: None }
}

/// A flag whose help says `(default: false)`.
fn off(flags: &'static str, description: &'static str) -> Opt {
    Opt { flags, description, default: Some(OptionValue::Flag(false)) }
}

fn or(flags: &'static str, description: &'static str, default: &str) -> Opt {
    Opt { flags, description, default: Some(OptionValue::Text(default.to_owned())) }
}

fn arg(declared: &'static str, description: &'static str) -> Arg {
    Arg { declared, description }
}

/// A command from `name <argument>`.
fn leaf(name_and_args: &'static str, description: &'static str, options: Vec<Opt>) -> Command {
    let mut words = name_and_args.split(' ');
    let name = words.next().unwrap_or_default();
    let arguments = words.map(|word| arg(word, "")).collect();
    Command { name, description, options, arguments, ..Default::default() }
}

fn group(name: &'static str, description: &'static str, commands: Vec<Command>) -> Command {
    Command { name, description, commands, ..Default::default() }
}

fn no_color() -> Opt {
    flag("--no-color", "Disable colored output")
}

fn server_url() -> Opt {
    flag("--server-url <url>", "CoC server URL (default: COC_SERVER_URL or http://localhost:4000)")
}

/// `archive`: coc-server runs from a server archive, which updates itself.
pub fn program(version: &str, archive: bool) -> Command {
    let mut commands = vec![serve(), queue(), admin(), skills(), plugin(), git_credential()];
    commands.extend(archive.then(update));
    Command {
        name: "coc",
        description: "CoC (Copilot of Copilot) - Manage skills and serve your AI dashboard",
        version: Some(version.to_owned()),
        options: vec![flag("-V, --version", "output the version number")],
        commands,
        ..Default::default()
    }
}

fn serve() -> Command {
    let options = vec![
        flag("-p, --port <number>", "Port number"),
        flag("-H, --host <string>", "Bind address"),
        flag(
            "-d, --data-dir <path>",
            "Data directory (default: COC_DATA_DIR, saved setting, then ~/.coc)",
        ),
        flag(
            "-c, --config <path>",
            "Config file (default: CLI or COC_DATA_DIR folder, else ~/.coc/config.yaml)",
        ),
        flag("--no-open", "Don't auto-open browser"),
        flag("--theme <theme>", "UI theme: auto, light, dark"),
        flag(
            "--drain-timeout <seconds>",
            "Max wait for queue drain on shutdown (default: infinite)",
        ),
        flag("--no-drain", "Skip graceful queue draining on shutdown"),
        flag(
            "--queue-restart-policy <policy>",
            "Policy for tasks running at restart: fail, requeue, requeue-if-retriable",
        ),
        flag("--queue-history-limit <number>", "Max history entries to persist per repo"),
        flag(
            "--queue-restart-delay <ms>",
            "Delay in ms before processing restored tasks after restart",
        ),
        or("--log-level <level>", "Log level: trace, debug, info, warn, error, fatal", "info"),
        flag("--log-dir <path>", "Directory for .ndjson log files (default: <data-dir>/logs)"),
        no_color(),
        off("--mcp", "Serve the local MCP endpoint at /mcp (Streamable HTTP) for this run"),
    ];
    leaf("serve", "Start the CoC (Copilot Of Copilot) web server", options)
}

fn update() -> Command {
    let hash = flag("--sha256 <hash>", "SHA-256 of the archive");
    Command {
        arguments: vec![arg("<archive>", "Server archive (.tar.gz): a file or a web address")],
        ..leaf("update", "Switch to the CoC of another server archive", vec![hash, no_color()])
    }
}

fn queue() -> Command {
    let submit = Command {
        arguments: vec![arg("[message]", "Prompt text (reads from stdin when omitted)")],
        ..leaf(
            "submit",
            "Submit a chat task to the queue",
            vec![
                or("--mode <mode>", "Chat mode: ask, autopilot", "autopilot"),
                flag("--provider <provider>", "Agent provider: copilot, codex, claude"),
                flag("--effort-tier <tier>", "Effort tier: low, medium, high"),
                flag("--model <model>", "Explicit model override"),
                flag("--reasoning-effort <effort>", "Reasoning effort: low, medium, high, xhigh"),
                flag(
                    "--workspace-id <id>",
                    "Workspace ID (defaults to the registered workspace for cwd)",
                ),
                or("--priority <priority>", "Queue priority: low, normal, high", "normal"),
                flag("--display-name <name>", "Human-readable label for the task"),
                server_url(),
                or("-o, --output <format>", "Output format: text, json", "text"),
            ],
        )
    };
    let list = leaf(
        "list",
        "List queued and running queue tasks",
        vec![
            flag("--workspace-id <id>", "Filter by workspace"),
            flag("--repo-id <id>", "Filter by repo"),
            flag(
                "--status <status>",
                "Filter by status: queued, running, completed, failed, cancelled",
            ),
            or("--limit <n>", "Max tasks to show", "20"),
            server_url(),
            or("-o, --output <format>", "Output format: table, json", "table"),
        ],
    );
    let cancel = Command {
        arguments: vec![arg("<taskId>", "Queue task ID to cancel")],
        ..leaf(
            "cancel",
            "Cancel a queued or running queue task",
            vec![flag("--reason <reason>", "Optional cancellation reason"), server_url()],
        )
    };
    let status = Command {
        arguments: vec![arg("<taskId>", "Queue task ID to inspect")],
        ..leaf(
            "status",
            "Show the current status of a queue task",
            vec![server_url(), or("-o, --output <format>", "Output format: text, json", "text")],
        )
    };
    group("queue", "Submit and manage CoC server queue tasks", vec![submit, list, cancel, status])
}

fn admin() -> Command {
    let data_dir = || flag("-d, --data-dir <path>", "Data directory for process storage");
    let wipe = leaf(
        "wipe-data",
        "Delete all runtime data (processes, workspaces, queues, preferences)",
        vec![
            off("--confirm", "Skip interactive confirmation"),
            off("--dry-run", "Preview what would be deleted without executing"),
            data_dir(),
            no_color(),
        ],
    );
    let compact = leaf(
        "compact-db",
        "Store tool output once per chat turn and optionally VACUUM processes.db (stop the server first)",
        vec![
            off("--vacuum", "Then swap in a compacted copy without free pages (keeps processes.db.pre-vacuum.bak)"),
            flag("--batch-size <n>", "Rows per write transaction"),
            data_dir(),
            no_color(),
        ],
    );
    let move_db = leaf(
        "move-db",
        "Move the chats to a Postgres database, whose address it asks for (stop the server first)",
        vec![off("--back", "Move them back into processes.db"), data_dir(), no_color()],
    );
    group("admin", "Administrative commands", vec![wipe, compact, move_db])
}

fn skills() -> Command {
    let workspace = || flag("-w, --workspace <path>", "Workspace root directory (defaults to cwd)");
    let install_global = || flag("-g, --global", "Install to global ~/.coc/skills/ directory");
    let replace = || off("--replace", "Replace existing skills");
    group(
        "skills",
        "Manage Agent Skills in .github/skills/ or globally in ~/.coc/skills/",
        vec![
            leaf(
                "list",
                "List installed skills",
                vec![
                    workspace(),
                    flag("-g, --global", "List global skills from ~/.coc/skills/"),
                    flag("-a, --all", "List both global and repo skills"),
                    no_color(),
                ],
            ),
            leaf(
                "install-bundled [names...]",
                "Install bundled skills",
                vec![workspace(), install_global(), replace(), no_color()],
            ),
            leaf(
                "install <source>",
                "Install skills from a GitHub URL or local path",
                vec![
                    workspace(),
                    install_global(),
                    replace(),
                    flag("--select <names>", "Comma-separated list of skill names to install"),
                    no_color(),
                ],
            ),
            leaf(
                "delete <name>",
                "Delete an installed skill",
                vec![
                    workspace(),
                    flag("-g, --global", "Delete from global ~/.coc/skills/ directory"),
                    no_color(),
                ],
            ),
            leaf(
                "check-updates",
                "Check for available updates to globally-installed bundled skills",
                vec![no_color()],
            ),
        ],
    )
}

fn plugin() -> Command {
    let marketplace = group(
        "marketplace",
        "Manage plugin marketplaces",
        vec![
            leaf(
                "add <source>",
                "Add a marketplace: owner/repo[#ref], a GitHub URL, or a local folder",
                vec![],
            ),
            leaf("list", "List added marketplaces", vec![]),
            leaf("refresh [name]", "Re-read one or every marketplace catalog", vec![]),
            leaf(
                "remove <name>",
                "Remove a marketplace",
                vec![off("--force", "Also remove plugins installed from it")],
            ),
        ],
    );
    let scope = || {
        vec![
            flag("--project <id>", "Only for this project"),
            flag("--chat <id>", "Only for this chat"),
        ]
    };
    Command {
        alias: Some("plugins"),
        ..group(
            "plugin",
            "Manage Claude and Copilot plugins in ~/.coc/plugins/ (GitHub marketplaces, private repos via connected accounts)",
            vec![
                marketplace,
                leaf("browse [marketplace]", "List plugins offered by added marketplaces", vec![]),
                leaf("install <spec>", "Install plugin@marketplace, owner/repo[:path][#ref], or a local folder", vec![]),
                leaf("list", "List installed plugins", vec![]),
                leaf("update [id]", "Update one plugin, or check every plugin for updates", vec![
                    off("--all", "Install every available update"),
                ]),
                Command {
                    alias: Some("uninstall"),
                    ..leaf("remove <id>", "Remove an installed plugin", vec![
                        off("--delete-data", "Also delete the plugin's data folder"),
                    ])
                },
                leaf("enable <id>", "Turn on a plugin for every chat, a project, or one chat", scope()),
                leaf("disable <id>", "Turn off a plugin for every chat, a project, or one chat", scope()),
            ],
        )
    }
}

fn git_credential() -> Command {
    let options = vec![flag("-d, --data-dir <path>", "CoC data directory")];
    Command {
        hidden: true,
        ..leaf(
            "git-credential <operation>",
            "Git credential helper for connected accounts",
            options,
        )
    }
}
