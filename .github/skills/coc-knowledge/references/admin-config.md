# Settings and Admin

## One registry

Every server setting is declared once in `packages/coc-native/rust/core/src/shared_helpers/config-registry.json`: its path in `config.yaml`, type, default, whether it applies live or after a restart, and its Admin placement. Types, defaults, file validation, the Admin UI and runtime feature flags are generated from it. Look there for the current list of flags and defaults.

To add a setting:

1. Add one entry to the registry and rebuild `coc-native` and `coc-shared`.
2. If the browser needs it, set `runtimeFlag` and add the name to `RuntimeDashboardConfig.features`.
3. Test the behavior it gates. The registry has its own contract tests.

New in-development flags default to off.

## How settings apply

- Precedence is CLI, then `config.yaml`, then defaults.
- `RuntimeConfigService` holds the live values and announces changes.
- Queue and executor code reads settings through the narrow `QueueRuntimeConfig` port, never from the config file.
- Per-repo choices (default models, tools, MCP policy, instructions) are preferences under the workspace, not server settings.
- The dashboard reads the owning server's flags. A remote repo uses the remote server's settings.

## Accounts and providers

Admin holds provider enablement, default provider and routing, usage and quota, connected GitHub and Azure DevOps accounts, Teams and WhatsApp connections, sandboxes, browser and plugins. Repo operations use the account that the resolver selects for that repo. They never fall back to another one.

## Skills and plugins

Skills resolve in order: repo, plugin, managed global, extra folders, auto-detected folders, bundled. Execution, diagnostics and the UI must use the same order. Plugins come from marketplaces, repos or folders and can be enabled globally, per project or per chat.

## Admin UI

Code is in `packages/coc-dashboard/src/react/admin/`, with its own stylesheet `admin-redesign.css`. Admin opens as a dialog, so layout rules use container queries, not media queries. Registry settings render automatically; build a custom card only for something the registry cannot express. All browser controls belong on the Browser page. Every page is one sidebar row, defined in `adminNavigation.ts`; there are no tabs inside a page. Set `advanced: true` on a rarely used registry setting to fold it under Advanced on its page. Once a feature is always on, delete its flag instead of keeping a switch for it.
