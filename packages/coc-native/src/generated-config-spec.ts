/** Generated from Rust config registry. Do not edit. */
import { setting, typed } from './shared-config-spec';
import { validateCustomSetting, normalizeCustomSetting } from './shared-config';
import type { ProviderModelSettings, LoggingConfig, AutoProviderRoutingConfig, ResolvedAutoProviderRoutingConfig } from './generated-config-types';
import type { ChatStylePromptOverrides } from './generated-helper-types';
export const DEFAULT_BUNDLED_SKILLS: readonly string[] = [
    "rethink",
    "kb-refresh",
    "fresh-written",
    "terse-replies",
    "delegate",
    "grill-me",
    "cron",
    "canvas",
    "ultra-ralph",
    "dream",
    "trace-callstack",
    "propose-diff",
    "why",
    "what",
    "how"
];
export const CONFIG_SPEC = {
    "model": setting({ "runtime": "live", "value": {"kind":"string","nonEmpty":true}, default: undefined }),
    "parallel": setting({ "default": 5, "runtime": "live", "value": {"gt":0,"integer":true,"kind":"number"} }),
    "output": setting({ "default": "table", "runtime": "live", "value": {"kind":"enum","values":["table","json","csv","markdown"]} } as const),
    "approvePermissions": setting({ "default": false, "value": {"kind":"boolean"} }),
    "mcpConfig": setting({ "value": {"kind":"string"}, default: undefined }),
    "timeout": setting({ "runtime": "live", "value": {"gt":0,"kind":"number","nullable":true}, default: undefined }),
    "idleTimeout": setting({ "runtime": "live", "value": {"gt":0,"kind":"number","nullable":true}, default: undefined }),
    "persist": setting({ "default": true, "value": {"kind":"boolean"} }),
    "showReportIntent": setting({ "default": false, "runtime": "live", "value": {"kind":"boolean"} }),
    "showPlanDepTab": setting({ "default": false, "runtime": "live", "runtimeFlag": "showPlanDepTab", "ui": {"group":"devTools","hint":"Show the deprecated Plans/Tasks sub-tab in the repo view. The tab and its data model are deprecated.","label":"Show Plans (Dep.) tab","order":70,"testId":"toggle-show-plan-dep-tab"}, "value": {"kind":"boolean"} }),
    "toolCompactness": typed<0 | 1 | 2 | 3>()(setting({ "default": 3, "runtime": "live", "value": {"integer":true,"kind":"number","max":3,"message":"toolCompactness must be 0, 1, 2, or 3","min":0} })),
    "taskCardDensity": setting({ "default": "dense", "runtime": "live", "value": {"kind":"enum","message":"taskCardDensity must be \"compact\" or \"dense\"","values":["compact","dense"]} } as const),
    "groupSingleLineMessages": setting({ "default": true, "runtime": "live", "value": {"kind":"boolean"} }),
    "chat": {
        "orchestratorAutoCompactTokens": setting({ "default": 100000, "runtime": "live", "ui": {"control":{"min":1,"type":"number"},"group":"aiModes","hint":"A project chat that has no auto-compaction setting of its own turns it on at this token count, so its context stays small as thread results pile up. Each project chat can change or disable its own setting.","label":"Project chat auto-compaction threshold (tokens)","order":50.5,"tab":"chat","testId":"input-orchestrator-auto-compact-tokens"}, "value": {"integer":true,"kind":"number","max":9007199254740991,"min":1} }),
        "orchestratorThreadAutoCompactTokens": setting({ "default": 500000, "runtime": "live", "ui": {"control":{"min":1,"type":"number"},"group":"aiModes","hint":"New threads started by an orchestrator enable auto-compaction at this token count. Providers may compact earlier to fit their context limits. Each thread can change or disable its own setting.","label":"Orchestrator thread auto-compaction threshold (tokens)","order":51,"tab":"chat","testId":"input-orchestrator-thread-auto-compact-tokens"}, "value": {"integer":true,"kind":"number","max":9007199254740991,"min":1} }),
        "followUpSuggestions": {
            "enabled": setting({ "default": true, "runtime": "live", "value": {"kind":"boolean"} }),
            "count": setting({ "default": 3, "runtime": "live", "value": {"integer":true,"kind":"number","max":5,"min":1} })
        },
        "askUser": {
            "enabled": setting({ "default": true, "runtime": "live", "value": {"kind":"boolean"} })
        },
        "usageLimitAutoRetry": setting({ "default": true, "runtime": "live", "ui": {"group":"aiModes","hint":"When a chat turn fails because the provider hit its usage limit, retry it on the same provider once the limit resets. Uses Cron & Wakeups.","label":"Auto-retry after usage limits","order":47,"tab":"chat","testId":"toggle-usage-limit-auto-retry"}, "value": {"kind":"boolean"} }),
        "threadResultBatching": {
            "enabled": setting({ "default": true, "runtime": "live", "ui": {"group":"aiModes","hint":"When several project threads finish close together, the chat that started them gets one message and writes one reply. A failed thread, or the last running one, posts at once; results never interrupt a reply to you.","label":"Batch thread results","order":52,"tab":"chat","testId":"toggle-thread-result-batching"}, "value": {"kind":"boolean"} }),
            "windowSeconds": setting({ "default": 30, "runtime": "live", "ui": {"control":{"min":0,"type":"number"},"dependsOn":"chat.threadResultBatching.enabled","group":"aiModes","hint":"While other threads are still running, held results post once no new one has arrived for this long.","label":"Batch quiet window (seconds)","order":53,"tab":"chat","testId":"input-thread-result-window"}, "value": {"integer":true,"kind":"number","max":600,"min":0} }),
            "maxWaitSeconds": setting({ "default": 180, "runtime": "live", "ui": {"control":{"min":0,"type":"number"},"dependsOn":"chat.threadResultBatching.enabled","group":"aiModes","hint":"Held results always post this long after the first one arrived.","label":"Batch max wait (seconds)","order":54,"tab":"chat","testId":"input-thread-result-max-wait"}, "value": {"integer":true,"kind":"number","max":3600,"min":0} })
        },
        "restartAutoResume": setting({ "default": true, "runtime": "live", "ui": {"group":"aiModes","hint":"When the server restarts while a chat is working, send it a \"continue\" message once the server is back. Only for turns started in the last 24 hours, at most twice per request. Uses Cron & Wakeups.","label":"Resume chats after a restart","order":48,"tab":"chat","testId":"toggle-restart-auto-resume"}, "value": {"kind":"boolean"} }),
        "resolvedThreadArchive": {
            "enabled": setting({ "default": false, "runtime": "live", "ui": {"group":"aiModes","hint":"New feature, still in development: nothing is archived until you turn this on. Once a day, archives project threads resolved longer than the days below. History and search are kept. Open, running, queued, pinned and PR-linked threads stay.","label":"Archive old resolved threads","order":49,"tab":"chat","testId":"toggle-resolved-thread-archive"}, "value": {"kind":"boolean"} }),
            "days": setting({ "default": 30, "runtime": "live", "ui": {"control":{"min":1,"type":"number"},"dependsOn":"chat.resolvedThreadArchive.enabled","group":"aiModes","hint":"Counted from when the thread was resolved, or from its last activity if it has no resolve time.","label":"Archive resolved threads after (days)","order":49.5,"tab":"chat","testId":"input-resolved-thread-archive-days"}, "value": {"integer":true,"kind":"number","min":1} })
        },
        "globalSystemPrompt": setting({ "runtime": "live", "value": {"clearOnEmpty":true,"kind":"string","nullable":true}, default: undefined })
    },
    "serve": {
        "port": setting({ "default": 4000, "value": {"gt":0,"integer":true,"kind":"number","max":65535} }),
        "host": setting({ "default": "127.0.0.1", "value": {"kind":"string"} }),
        "dataDir": setting({ "default": "~/.coc", "value": {"kind":"string"} }),
        "theme": setting({ "default": "auto", "value": {"kind":"enum","values":["auto","light","dark"]} } as const),
        "devTunnelPhonePortEnabled": setting({ "default": true, "runtime": "restartRequired", "ui": {"badge":"restart","group":"infrastructure","hint":"Turn off to pair phones through the main tunnel port using tunnel-wide tokens (broader server access). Restart the server and re-pair affected phones.","label":"Dedicated Dev Tunnel phone port","order":50,"tab":"server","testId":"toggle-devtunnel-phone-port-enabled"}, "value": {"kind":"boolean"} }),
        "serverName": setting({ "runtime": "live", "value": {"clearOnEmpty":true,"kind":"string","maxLength":64,"nullable":true}, default: undefined })
    },
    "queue": {
        "historyLimit": setting({ "customMerge": true, "value": {"gt":0,"integer":true,"kind":"number"}, default: undefined }),
        "restartPolicy": setting({ "customMerge": true, "value": {"kind":"enum","values":["fail","requeue","requeue-if-retriable"]}, default: undefined } as const),
        "restartPickupDelayMs": setting({ "customMerge": true, "value": {"integer":true,"kind":"number","min":0}, default: undefined }),
        "quotaAutoPause": {
            "enabled": setting({ "customMerge": true, "value": {"kind":"boolean"}, default: undefined }),
            "threshold": setting({ "customMerge": true, "value": {"kind":"number","max":1,"min":0}, default: undefined }),
            "action": setting({ "customMerge": true, "value": {"kind":"enum","values":["autopilot","all"]}, default: undefined } as const),
            "respectOverage": setting({ "customMerge": true, "value": {"kind":"boolean"}, default: undefined })
        }
    },
    "models": {
        "enabled": typed<string[]>()(setting({ "customMerge": true, "value": {"kind":"custom"}, default: undefined })),
        "reasoningEfforts": typed<Record<string, string>>()(setting({ "customMerge": true, "value": {"kind":"custom"}, default: undefined })),
        "providers": typed<Record<string, ProviderModelSettings>>()(setting({ "customMerge": true, "value": {"kind":"custom"}, default: undefined }))
    },
    "logging": typed<LoggingConfig>()(setting({ "customMerge": true, "value": {"kind":"custom"}, default: undefined })),
    "terminal": {
        "enabled": setting({ "default": true, "runtime": "restartRequired", "runtimeFlag": "terminalEnabled", "ui": {"badge":"restart","group":"devTools","hint":"Web terminal for shell access to the server machine. Toggling requires a server restart.","label":"Terminal","order":10,"testId":"toggle-terminal-enabled"}, "value": {"kind":"boolean"} })
    },
    "myWork": {
        "enabled": setting({ "default": false, "runtime": "live", "runtimeFlag": "myWorkEnabled", "ui": {"group":"dashboard","hint":"Personal landing page with action items and weekly summaries.","label":"My Work","order":20,"testId":"toggle-mywork-enabled"}, "value": {"kind":"boolean"} }),
        "todayView": setting({ "default": false, "runtime": "live", "runtimeFlag": "myWorkTodayViewEnabled", "ui": {"group":"dashboard","hint":"Actionable Today tab in My Work with checkbox toggling and quick-add.","label":"My Work — Today view","order":21,"testId":"toggle-mywork-today-view-enabled"}, "value": {"kind":"boolean"} })
    },
    "pullRequests": {
        "enabled": setting({ "absentFallback": false, "default": true, "runtime": "live", "runtimeFlag": "pullRequestsEnabled", "ui": {"group":"devTools","hint":"Pull request list tab in repo view.","label":"Pull Requests Tab","order":30,"testId":"toggle-pull-requests-enabled"}, "value": {"kind":"boolean"} }),
        "autoRepairProjectThreads": setting({ "default": true, "runtime": "live", "ui": {"group":"devTools","hint":"When a project thread opens a pull request, turn on Auto-fix CI & conflicts for it: failing checks and merge conflicts that block merging are sent back to that thread to fix, with a retry limit. Turning it off for one PR keeps it off. Works for GitHub and Azure DevOps.","label":"Auto-fix project thread PRs","order":31,"testId":"toggle-pull-requests-auto-repair-project-threads"}, "value": {"kind":"boolean"} })
    },
    "servers": {
        "enabled": setting({ "absentFallback": false, "default": true, "runtime": "live", "runtimeFlag": "serversEnabled", "ui": {"group":"devTools","hint":"Multi-server connection manager (devtunnel).","label":"Servers","order":60,"testId":"toggle-servers-enabled"}, "value": {"kind":"boolean"} })
    },
    "sandboxes": {
        "location": setting({ "default": "", "runtime": "live", "ui": {"control":{"placeholder":"~/.coc/sandboxes","type":"text"},"group":"sandboxes","hint":"Folder where sandboxes and Git worktrees are made, with one shared clone per repo URL under its repos folder. Leave empty to use the sandboxes folder in the CoC data directory. Existing sandboxes stay where they were made.","label":"Sandbox location","order":10,"tab":"sandboxes","testId":"input-sandboxes-location"}, "value": {"kind":"string"} }),
        "hostEnabled": setting({ "default": false, "runtime": "live", "ui": {"badge":"experimental","group":"sandboxes","hint":"Lets other CoC servers that can reach this one run project chats here. For each chat this server clones the repo URLs with its own Git credentials (once per URL) and makes a fresh worktree set on a new branch. Any URL its Git can clone is accepted; local paths and file:// are refused.","label":"Host sandboxes for other servers","order":20,"tab":"sandboxes","testId":"toggle-sandboxes-host-enabled"}, "value": {"kind":"boolean"} }),
        "maxSandboxes": setting({ "default": 10, "runtime": "live", "ui": {"control":{"min":1,"type":"number"},"dependsOn":"sandboxes.hostEnabled","group":"sandboxes","hint":"How many hosted sandboxes may exist at once. New requests are refused until one is discarded.","label":"Maximum sandboxes","order":30,"tab":"sandboxes","testId":"input-sandboxes-max"}, "value": {"integer":true,"kind":"number","min":1} }),
        "idleDays": setting({ "default": 7, "runtime": "live", "ui": {"control":{"min":0,"type":"number"},"dependsOn":"sandboxes.hostEnabled","group":"sandboxes","hint":"Hosted sandboxes with no chat activity for this many days are removed. A sandbox with uncommitted changes, or commits that are in no pull request, is kept. 0 keeps them until discarded.","label":"Remove idle sandboxes after (days)","order":40,"tab":"sandboxes","testId":"input-sandboxes-idle-days"}, "value": {"integer":true,"kind":"number","min":0} }),
        "maxPerRepo": setting({ "default": 5, "runtime": "live", "ui": {"control":{"min":1,"type":"number"},"dependsOn":"sandboxes.hostEnabled","group":"sandboxes","hint":"How many hosted sandboxes may use the same repo URL at once. Per-repo limits below override it.","label":"Maximum sandboxes per repo","order":32,"tab":"sandboxes","testId":"input-sandboxes-max-per-repo"}, "value": {"integer":true,"kind":"number","min":1} }),
        "repoLimits": setting({ "default": "", "runtime": "live", "ui": {"control":{"type":"textarea"},"dependsOn":"sandboxes.hostEnabled","group":"sandboxes","hint":"One repo per line as host/owner/repo = N, for example github.com/acme/monorepo = 2. Lines that do not parse are ignored.","label":"Per-repo limits","order":34,"tab":"sandboxes","testId":"textarea-sandboxes-repo-limits"}, "value": {"kind":"string"} }),
        "minFreeGb": setting({ "default": 5, "runtime": "live", "ui": {"control":{"min":0,"type":"number"},"dependsOn":"sandboxes.hostEnabled","group":"sandboxes","hint":"Before making a sandbox, CoC measures each repo's checkout size from Git and checks the free space on the disk that holds the sandbox location. If the checkouts would leave less than this much free, the sandbox is refused with the size it needs, so big repos get fewer sandboxes as the disk fills.","label":"Keep free on disk (GB)","order":36,"tab":"sandboxes","testId":"input-sandboxes-min-free"}, "value": {"kind":"number","min":0} }),
        "maxBusy": setting({ "default": 0, "runtime": "live", "ui": {"control":{"min":0,"type":"number"},"group":"sandboxes","hint":"A project chat does not start a new thread on this machine by default while this many sandboxes here are preparing or running a chat; it names another machine with room or waits. 0 uses half the CPU cores, at least 1. A thread started here on purpose (an explicit server) is not held back.","label":"Busy sandboxes before this machine is full","order":37,"tab":"sandboxes","testId":"input-sandboxes-max-busy"}, "value": {"integer":true,"kind":"number","min":0} }),
        "minFreeMemoryGb": setting({ "default": 2, "runtime": "live", "ui": {"control":{"min":0,"type":"number"},"group":"sandboxes","hint":"A project chat does not start a new thread on this machine by default while less than this much memory is available. Not checked on macOS, which reports no usable figure. 0 turns the check off.","label":"Keep free memory (GB)","order":37.5,"tab":"sandboxes","testId":"input-sandboxes-min-free-memory"}, "value": {"kind":"number","min":0} }),
        "prewarm": setting({ "default": true, "runtime": "live", "ui": {"group":"sandboxes","hint":"Keeps one spare, set-up checkout of the default branch for each repo a sandbox used in the last 30 days. A new sandbox takes it and resets it hard onto the latest origin commit; setup reruns only if that commit changed. Costs one checkout of disk per repo; skipped near the free-space limit.","label":"Prewarm a sandbox per used repo","order":38,"tab":"sandboxes","testId":"toggle-sandboxes-prewarm"}, "value": {"kind":"boolean"} })
    },
    "languageServers": {
        "maxSessions": setting({ "default": 24, "runtime": "live", "value": {"integer":true,"kind":"number","min":1} }),
        "maxSessionsPerWorkspace": setting({ "default": 8, "runtime": "live", "value": {"integer":true,"kind":"number","min":1} })
    },
    "ralph": {
        "enabled": setting({ "default": false, "runtime": "live", "runtimeFlag": "ralphEnabled", "ui": {"badge":"experimental","group":"aiModes","hint":"Autonomous iterative coding loop — stateless agents with fresh context per iteration.","label":"Ralph Mode","order":10,"tab":"ai","testId":"toggle-ralph-enabled"}, "value": {"kind":"boolean"} }),
        "finalCheck": {
            "maxGapFixLoops": setting({ "default": 3, "runtime": "live", "value": {"integer":true,"kind":"number","min":1} })
        }
    },
    "dangerousCommandGuard": {
        "enabled": setting({ "default": false, "runtime": "live", "runtimeFlag": "dangerousCommandGuardEnabled", "ui": {"badge":"experimental","group":"aiModes","hint":"In ask mode, screen shell commands against a built-in disallow list (rm -rf /, dd, curl | sh, shutdown) and ask you to approve before they run.","label":"Dangerous command guard","order":35,"tab":"ai","testId":"toggle-dangerous-command-guard-enabled"}, "value": {"kind":"boolean"} })
    },
    "cron": {
        "enabled": setting({ "absentFallback": false, "default": true, "runtime": "restartRequired", "runtimeFlag": "cronEnabled", "ui": {"badge":"restart","group":"infrastructure","hint":"Recurring follow-up crons and one-shot scheduleWakeup tool. Toggling requires a server restart to (de)wire infrastructure.","label":"Cron & Wakeups","order":10,"testId":"toggle-cron-enabled"}, "value": {"kind":"boolean"} })
    },
    "dreams": {
        "enabled": setting({ "default": false, "runtime": "live", "runtimeFlag": "dreamsEnabled", "value": {"kind":"boolean"} }),
        "provider": setting({ "runtime": "live", "value": {"kind":"enum","message":"dreams.provider must be \"copilot\", \"codex\", \"claude\", or \"freehand\"","nullable":true,"values":["copilot","codex","claude","freehand"]}, default: undefined } as const),
        "model": setting({ "runtime": "live", "value": {"clearOnEmpty":true,"kind":"string","nullable":true}, default: undefined }),
        "idleCheckIntervalMs": setting({ "default": 300000, "runtime": "restartRequired", "value": {"gt":0,"integer":true,"kind":"number","message":"dreams.idleCheckIntervalMs must be a positive integer number of milliseconds"} }),
        "minIdleMs": setting({ "default": 900000, "value": {"integer":true,"kind":"number","min":0} }),
        "confidenceThreshold": setting({ "default": 0.85, "value": {"kind":"number","max":1,"min":0} }),
        "maxCandidates": setting({ "default": 8, "value": {"gt":0,"integer":true,"kind":"number"} }),
        "conversationLimit": setting({ "default": 20, "value": {"gt":0,"integer":true,"kind":"number"} }),
        "timeoutMs": setting({ "default": 3600000, "runtime": "live", "value": {"gt":0,"integer":true,"kind":"number","message":"dreams.timeoutMs must be a positive integer number of milliseconds"} })
    },
    "mcpOauth": {
        "enabled": setting({ "default": false, "runtime": "restartRequired", "runtimeFlag": "mcpOauthEnabled", "ui": {"badge":"restart","group":"infrastructure","hint":"Handle OAuth flows for MCP servers that require authentication. Toggling requires a server restart.","label":"MCP OAuth","order":20,"tab":"integrations","testId":"toggle-mcp-oauth-enabled"}, "value": {"kind":"boolean"} }),
        "autoRefresh": {
            "enabled": setting({ "default": false, "runtime": "restartRequired", "ui": {"badge":"restart","dependsOn":"mcpOauth.enabled","group":"infrastructure","hint":"Periodically dedup ~/.copilot/mcp-oauth-config/ and refresh AAD-backed tokens before they expire so HTTP MCP servers don't re-prompt for auth. Toggling requires a server restart.","label":"MCP OAuth auto-refresh","order":30,"tab":"integrations","testId":"toggle-mcp-oauth-auto-refresh-enabled"}, "value": {"kind":"boolean"} })
        }
    },
    "vimNavigation": {
        "enabled": setting({ "default": false, "runtime": "live", "runtimeFlag": "vimNavigationEnabled", "ui": {"group":"uiGeneral","hint":"Enable hjkl pane navigation, j/k to step through chats and messages, gg/G to jump, i to focus the input, Esc to blur.","label":"Vim-style navigation","order":40,"tab":"appearance","testId":"toggle-vim-navigation-enabled"}, "value": {"kind":"boolean"} })
    },
    "voice": {
        "enabled": setting({ "default": false, "runtime": "live", "runtimeFlag": "voiceDictationEnabled", "ui": {"badge":"experimental","group":"voice","hint":"Mic button in the chat composer. Audio is transcribed locally by whisper.cpp (or a running Foundry Local) and never leaves this machine.","label":"Voice dictation","order":10,"tab":"voice","testId":"toggle-voice-dictation-enabled"}, "value": {"kind":"boolean"} }),
        "sounds": setting({ "default": true, "runtime": "live", "runtimeFlag": "voiceSoundsEnabled", "ui": {"dependsOn":"voice.enabled","group":"voice","hint":"A short tone when the mic starts and stops listening, and a low tone if dictation fails.","label":"Play start and stop sounds","order":15,"tab":"voice","testId":"toggle-voice-sounds-enabled"}, "value": {"kind":"boolean"} }),
        "engine": setting({ "default": "whisper-cpp", "runtime": "live", "ui": {"control":{"options":[{"label":"whisper.cpp","value":"whisper-cpp"},{"label":"Foundry Local","value":"foundry-local"}],"type":"select"},"dependsOn":"voice.enabled","group":"voice","hint":"whisper.cpp runs the whisper-cli binary with a model downloaded below. Foundry Local uses its local service on localhost.","label":"Transcription engine","order":20,"tab":"voice","testId":"select-voice-engine"}, "value": {"kind":"enum","values":["whisper-cpp","foundry-local"]} } as const),
        "model": setting({ "default": "base.en", "runtime": "live", "value": {"kind":"enum","values":["tiny.en","base.en","small.en","medium.en","tiny","base","small","medium","large-v3-turbo-q5_0","large-v3-turbo","large-v3"]} } as const),
        "whisperPath": setting({ "value": {"kind":"string"}, default: undefined }),
        "language": setting({ "default": "auto", "value": {"kind":"string"} }),
        "foundryModel": setting({ "default": "whisper-tiny", "value": {"kind":"string"} })
    },
    "excalidraw": {
        "enabled": setting({ "default": false, "runtime": "live", "runtimeFlag": "excalidrawEnabled", "ui": {"group":"review","hint":"AI can generate and read Excalidraw diagrams during conversations.","label":"Excalidraw diagrams","order":60,"testId":"toggle-excalidraw-enabled"}, "value": {"kind":"boolean"} })
    },
    "canvas": {
        "enabled": setting({ "absentFallback": false, "default": true, "runtime": "live", "runtimeFlag": "canvasEnabled", "ui": {"badge":"experimental","group":"review","hint":"AI can write documents, code, diagrams, HTML pages and images that open beside the chat for you to review and edit.","label":"Artifacts","order":61,"testId":"toggle-canvas-enabled"}, "value": {"kind":"boolean"} })
    },
    "canvasExtensions": {
        "enabled": setting({ "default": false, "runtime": "live", "ui": {"badge":"experimental","group":"review","hint":"Allows Node code from opened repos, ~/.copilot/extensions and conversation-generated packages. This grants filesystem and network access; a guest view is not a Node sandbox.","label":"Copilot canvas extensions","order":61.5,"testId":"toggle-canvas-extensions-enabled"}, "value": {"kind":"boolean"} }),
        "singletonPerSession": setting({ "default": true, "runtime": "live", "ui": {"badge":"experimental","dependsOn":"canvasExtensions.enabled","group":"review","hint":"Opening an extension canvas reuses its saved instance in the same chat instead of creating another. Existing extra instances are kept.","label":"One canvas extension instance per chat","order":61.6,"testId":"toggle-canvas-extensions-singleton"}, "value": {"kind":"boolean"} })
    },
    "plugins": {
        "enabled": setting({ "default": true, "runtime": "live", "ui": {"group":"review","hint":"Install Claude Code and Copilot plugins from GitHub marketplaces, including private repos, with your connected GitHub accounts (Admin > Plugins). Claude and Copilot chats then load only these plugins, not ones installed straight into the CLIs. Plugins can run hooks and MCP servers on this machine.","label":"Plugins","order":61.7,"testId":"toggle-plugins-enabled"}, "value": {"kind":"boolean"} }),
        "unifiedSkills": setting({ "default": true, "runtime": "live", "ui": {"badge":"experimental","dependsOn":"plugins.enabled","group":"review","hint":"Resolve project skills, plugin skills and Global skills through one precedence chain. Project skills win, followed by plugins and Global.","label":"Unified skills","order":61.8,"testId":"toggle-plugins-unified-skills"}, "value": {"kind":"boolean"} })
    },
    "browserControl": {
        "enabled": setting({ "default": false, "runtime": "live", "runtimeFlag": "browserControlEnabled", "ui": {"badge":"experimental","group":"browserAutomation","hint":"Allow AI tools to control the desktop browser. Use /browser to activate browser guidance.","label":"Browser control","order":10,"tab":"browser","testId":"toggle-browser-control-enabled"}, "value": {"kind":"boolean"} }),
        "framesEnabled": setting({ "default": true, "runtime": "live", "runtimeFlag": "browserFrameControlEnabled", "ui": {"badge":"experimental","dependsOn":"browserControl.enabled","group":"browserAutomation","hint":"Include and target nested browser frames when browser control is enabled.","label":"Browser frame control","order":11,"tab":"browser","testId":"toggle-browser-frame-control-enabled"}, "value": {"kind":"boolean"} }),
        "richPasteEnabled": setting({ "default": true, "runtime": "live", "runtimeFlag": "browserRichPasteEnabled", "ui": {"badge":"experimental","dependsOn":"browserControl.framesEnabled","group":"browserAutomation","hint":"Allow bounded HTML and plain-text clipboard paste into an already focused editable selection. Requires frame control. Clipboard contents are not restored.","label":"Browser rich paste","order":12,"tab":"browser","testId":"toggle-browser-rich-paste-enabled"}, "value": {"kind":"boolean"} }),
        "backgroundEnabled": setting({ "default": true, "runtime": "live", "runtimeFlag": "browserBackgroundControlEnabled", "ui": {"badge":"experimental","dependsOn":"browserControl.enabled","group":"browserAutomation","hint":"Keep browser control working for a workspace while the desktop window shows another workspace. Actions run on the hidden tab without switching or taking focus.","label":"Background browser control","order":13,"tab":"browser","testId":"toggle-browser-background-control-enabled"}, "value": {"kind":"boolean"} }),
        "navigationApprovalEnabled": setting({ "default": true, "runtime": "live", "runtimeFlag": "browserNavigationApprovalEnabled", "ui": {"badge":"experimental","dependsOn":"browserControl.enabled","group":"browserAutomation","hint":"Ask before AI browser control loads a page from a new root domain (for example google.com). Turn off to allow every site.","label":"Ask before new sites","order":14,"tab":"browser","testId":"toggle-browser-navigation-approval-enabled"}, "value": {"kind":"boolean"} }),
        "humanTakeoverEnabled": setting({ "default": false, "runtime": "live", "runtimeFlag": "browserHumanTakeoverEnabled", "ui": {"badge":"experimental","dependsOn":"browserControl.enabled","group":"browserAutomation","hint":"Pause browser input and observation privately until you explicitly return control. Pending actions require page validation.","label":"Browser human takeover","order":15,"tab":"browser","testId":"toggle-browser-human-takeover-enabled"}, "value": {"kind":"boolean"} }),
        "cursorOverlayEnabled": setting({ "default": true, "runtime": "live", "runtimeFlag": "browserCursorOverlayEnabled", "ui": {"badge":"experimental","dependsOn":"browserControl.enabled","group":"browserAutomation","hint":"Draw a cursor and short click, typing, key and scroll effects inside the page while AI controls a browser tab. Hidden from AI screenshots and snapshots.","label":"Show AI cursor","order":16,"tab":"browser","testId":"toggle-browser-cursor-overlay-enabled"}, "value": {"kind":"boolean"} }),
        "demoRecordingEnabled": setting({ "default": false, "runtime": "live", "runtimeFlag": "browserDemoRecordingEnabled", "ui": {"badge":"experimental","group":"browserAutomation","hint":"Show Record in desktop browser tabs to capture a reviewed, action-only demo for the current chat. Typed values, screenshots and video are never captured; nothing is sent until you choose Send.","label":"Record browser demos","order":17,"tab":"browser","testId":"toggle-browser-demo-recording-enabled"}, "value": {"kind":"boolean"} }),
        "annotationEnabled": setting({ "default": true, "runtime": "live", "runtimeFlag": "browserAnnotationEnabled", "ui": {"group":"browserAutomation","hint":"Select page elements or areas and attach screenshot comments to chat messages in desktop browser tabs.","label":"Browser annotations","order":18,"tab":"browser","testId":"toggle-browser-annotation-enabled"}, "value": {"kind":"boolean"} }),
        "serverBrowserEnabled": setting({ "default": false, "runtime": "live", "runtimeFlag": "serverBrowserEnabled", "ui": {"badge":"experimental","dependsOn":"browserControl.enabled","group":"browserAutomation","hint":"Chats on this server use a headless Chrome or Chromium on this server instead of the desktop app's browser. It opens only pages this machine serves, such as localhost:3000, and keeps no sign-ins.","label":"Run the browser on this server","order":19,"tab":"browser","testId":"toggle-server-browser-enabled"}, "value": {"kind":"boolean"} })
    },
    "teamsIc3OwnCommands": {
        "workspaceId": typed<string>()(setting({ "default": "", "runtime": "live", "ui": {"control":{"includeRepoGroups":true,"type":"workspace"},"dependsOn":"features.teamsIc3OwnCommands","group":"teamsOwnCommands","hint":"Required. Teams commands run in this registered local workspace or project on the configured machine, not the dashboard selection.","label":"Command workspace","order":20,"tab":"teams","testId":"select-teams-ic3-command-workspace"}, "value": { ...{"kind":"custom"}, validate: (value: unknown) => validateCustomSetting("teamsIc3OwnCommands.workspaceId", value) } }))
    },
    "teamsRouting": {
        "workspaceId": typed<string>()(setting({ "default": "", "runtime": "live", "ui": {"control":{"includeRepoGroups":true,"type":"workspace"},"group":"teamsBridge","hint":"Teams mentions and reactions use this workspace on the configured server.","label":"Mention and reaction workspace","order":2,"tab":"teams","testId":"select-teams-routing-workspace"}, "value": { ...{"kind":"custom"}, validate: (value: unknown) => validateCustomSetting("teamsRouting.workspaceId", value) } }))
    },
    "teamsReactionDelegation": {
        "workspaceId": typed<string>()(setting({ "default": "", "runtime": "live", "ui": {"control":{"includeRepoGroups":true,"type":"workspace"},"dependsOn":"features.teamsReactionDelegation","group":"teamsReactionDelegation","hint":"Required when enabled. Teams reaction jobs run in this registered local workspace or project on the configured machine, with its normal provider and model defaults.","label":"Execution workspace","order":20,"tab":"teams","testId":"select-teams-reaction-workspace"}, "value": { ...{"kind":"custom"}, validate: (value: unknown) => validateCustomSetting("teamsReactionDelegation.workspaceId", value) } })),
        "dispatcherSkill": typed<string>()(setting({ "default": "", "runtime": "live", "ui": {"control":{"type":"skill","workspaceKey":"teamsRouting.workspaceId"},"dependsOn":"features.teamsReactionDelegation","group":"teamsReactionDelegation","hint":"Select one enabled skill from the execution workspace to handle Teams reactions. Its instructions define task interpretation, specialists, permissions and procedure. This is prompt policy, not an authorization boundary.","label":"Dispatcher skill","order":30,"tab":"teams","testId":"select-teams-reaction-dispatcher-skill"}, "value": { ...{"kind":"custom"}, validate: (value: unknown) => validateCustomSetting("teamsReactionDelegation.dispatcherSkill", value) } }))
    },
    "teamsOutboundCompliance": {
        "prompt": setting({ "default": "", "runtime": "live", "ui": {"control":{"type":"textarea"},"dependsOn":"features.teamsOutboundCompliance","group":"teamsOutboundCompliance","hint":"Describe when outbound text is allowed or blocked (required while the check is on). The check sees the full outgoing message and what triggered it, not other chat history. If the policy rejects it or the check fails, nothing is sent to Teams and the Teams status card shows why.","label":"Compliance decision prompt","order":20,"tab":"teams","testId":"textarea-teams-outbound-compliance-prompt"}, "value": {"kind":"string"} })
    },
    "kusto": {
        "enabled": setting({ "default": false, "runtime": "live", "runtimeFlag": "kustoEnabled", "ui": {"badge":"experimental","group":"review","hint":"AI and users can run Kusto (KQL) queries against Azure Data Explorer in an interactive canvas with tables and charts.","label":"Kusto query canvas","order":62,"tab":"integrations","testId":"toggle-kusto-enabled"}, "value": {"kind":"boolean"} }),
        "azureCli": {
            "account": typed<string>()(setting({ "default": "", "value": {"kind":"custom"} })),
            "tenant": typed<string>()(setting({ "default": "", "value": {"kind":"custom"} })),
            "subscription": typed<string>()(setting({ "default": "", "value": {"kind":"custom"} }))
        }
    },
    "LLMToolSystemOne": {
        "enabled": setting({ "default": true, "runtime": "live", "runtimeFlag": "llmToolSystemOneEnabled", "ui": {"badge":"experimental","group":"review","hint":"Chat AI can call `system_one` for fast yes/no, choice, or score judgments over earlier tool output, files, or short text. Always runs on Copilot (gpt-6-luna), so in Claude, Codex, or ACP chats the referenced content is also sent to Copilot.","label":"System One tool","order":64,"testId":"toggle-llm-tool-system-one-enabled"}, "value": {"kind":"boolean"} })
    },
    "agentProviderRouting": {
        "auto": typed<AutoProviderRoutingConfig, ResolvedAutoProviderRoutingConfig>()(setting({ "customMerge": true, "default": {"fallbackProvider":"copilot","rules":[{"enabled":true,"minimumRemainingPercent":33,"provider":"claude","weeklyGuard":{"enabled":true,"minimumRemainingPercent":33}},{"enabled":true,"minimumRemainingPercent":33,"provider":"codex","weeklyGuard":{"enabled":true,"minimumRemainingPercent":33}},{"enabled":true,"minimumRemainingPercent":10,"provider":"copilot","weeklyGuard":{"enabled":true,"minimumRemainingPercent":10}}]}, "runtime": "restartRequired", "value": { ...{"kind":"custom"}, validate: (value: unknown) => validateCustomSetting("agentProviderRouting.auto", value) } }))
    },
    "codex": {
        "enabled": setting({ "default": false, "runtime": "live", "runtimeFlag": "codexEnabled", "value": {"kind":"boolean"} }),
        "backgroundCompaction": setting({ "default": false, "runtime": "live", "ui": {"badge":"experimental","group":"aiModes","hint":"Codex chats compact in the background with Codex's own async compaction, so they don't pause. A chat's auto-compact threshold becomes Codex's compaction limit. Codex still marks this feature as under development.","label":"Codex background compaction","order":43,"tab":"ai","testId":"toggle-codex-background-compaction"}, "value": {"kind":"boolean"} })
    },
    "claude": {
        "enabled": setting({ "default": false, "runtime": "live", "runtimeFlag": "claudeEnabled", "value": {"kind":"boolean"} })
    },
    "freehand": {
        "enabled": setting({ "default": false, "runtime": "live", "runtimeFlag": "freehandEnabled", "value": {"kind":"boolean"} })
    },
    "defaultProvider": setting({ "default": "copilot", "runtime": "restartRequired", "runtimeFlag": "defaultProvider", "value": {"kind":"enum","message":"defaultProvider must be \"copilot\", \"codex\", \"claude\", or \"freehand\"","values":["copilot","codex","claude","freehand"]} } as const),
    "copilot": {
        "transformTransport": setting({ "default": "direct", "runtime": "restartRequired", "ui": {"badge":"restart","control":{"options":[{"label":"SDK","value":"sdk"},{"label":"Direct HTTP","value":"direct"}],"type":"select"},"group":"aiModes","hint":"Used by System One, titles, and other one-shot requests. Direct HTTP uses the Copilot CLI login. Restart the server to apply.","label":"Copilot one-shot transport","order":42,"tab":"ai","testId":"select-copilot-transform-transport"}, "value": {"kind":"enum","values":["sdk","direct"]} } as const)
    },
    "features": {
        "autoMemoryPromotion": setting({ "default": false, "value": {"kind":"boolean"} }),
        "gitCommitLookup": setting({ "default": false, "sourceTracked": false, "value": {"kind":"boolean"} }),
        "diffContentSearch": setting({ "default": false, "runtime": "live", "runtimeFlag": "diffContentSearchEnabled", "ui": {"group":"editorFiles","hint":"Search the old and new contents of changed files in commit, branch, pull request and working changes reviews.","label":"Diff content search","order":55,"tab":"appearance","testId":"toggle-diff-content-search-enabled"}, "value": {"kind":"boolean"} }),
        "chatPad": setting({ "default": false, "runtime": "live", "runtimeFlag": "chatPadEnabled", "ui": {"badge":"experimental","group":"review","hint":"A sticky note at the top-right of each chat where the AI saves key facts (IDs, accounts, times) with the pad_set tool. You can copy, edit, add and delete rows.","label":"Chat Pad","order":35,"tab":"chat","testId":"toggle-chat-pad-enabled"}, "value": {"kind":"boolean"} }),
        "commitChatLens": setting({ "absentFallback": false, "default": true, "runtime": "live", "runtimeFlag": "commitChatLensEnabled", "ui": {"badge":"experimental","group":"uiChat","hint":"Open unpinned commit and pull-request review chat as a desktop bottom-right lens instead of the side panel or drawer.","label":"Review chat lens","order":50,"tab":"appearance","testId":"toggle-commit-chat-lens-enabled"}, "value": {"kind":"boolean"} }),
        "commitChatLensDormantMode": setting({ "default": "ghost", "runtime": "live", "runtimeFlag": "commitChatLensDormantMode", "ui": {"control":{"options":[{"label":"Ghost fade","value":"ghost"},{"label":"Collapse to pill","value":"pill"},{"label":"Ghost fade, then pill","value":"ghost-then-pill"}],"type":"select"},"dependsOn":"features.commitChatLens","group":"uiChat","hint":"How the lens recedes when your cursor leaves it. Ghost fades to near-transparent; Pill collapses to a compact status pill; Ghost fade, then pill fades first and auto-collapses to the pill after 15s of inactivity.","label":"Lens dormant mode","order":51,"tab":"appearance","testId":"select-commit-chat-lens-dormant-mode"}, "value": {"kind":"enum","message":"features.commitChatLensDormantMode must be 'ghost', 'pill', or 'ghost-then-pill'","values":["ghost","pill","ghost-then-pill"]} } as const),
        "autoAgentProviderRouting": setting({ "default": false, "runtime": "restartRequired", "runtimeFlag": "autoAgentProviderRoutingEnabled", "value": {"kind":"boolean"} }),
        "teamsMessages": setting({ "default": true, "runtime": "live", "ui": {"group":"teamsMessages","hint":"Show your Teams chats in the Messages view, with desktop notifications and the unread badge. Turn off to stop all Teams chat syncing and live updates right away. The Teams channel bridge, @coc own commands and reactions below have their own settings.","label":"Enable Messages","order":10,"tab":"teamsMessages","testId":"toggle-teams-messages-enabled"}, "value": {"kind":"boolean"} }),
        "teamsBridgeObservability": setting({ "default": false, "runtime": "live", "runtimeFlag": "teamsBridgeObservabilityEnabled", "ui": {"badge":"experimental","group":"teamsBridge","hint":"Collect safe, bounded history for normal CoC Teams channel connections.","label":"Teams bridge observability","order":61,"tab":"teams","testId":"toggle-teams-bridge-observability-enabled"}, "value": {"kind":"boolean"} }),
        "teamsAiAnswerRelay": setting({ "default": true, "runtime": "live", "runtimeFlag": "teamsAiAnswerRelayEnabled", "ui": {"badge":"experimental","group":"teamsBridge","hint":"Reply with completed Ask answers or safe terminal notices in their originating Teams threads for new requests. Turn off to stop answer relay and thread reply polling immediately; no restart or reconnect required.","label":"Teams AI answer relay","order":61.5,"tab":"teams","testId":"toggle-teams-ai-answer-relay-enabled"}, "value": {"kind":"boolean"} }),
        "teamsMessageReaction": setting({ "default": false, "runtime": "live", "runtimeFlag": "teamsMessageReactionEnabled", "ui": {"badge":"experimental","group":"teamsBridge","hint":"Attempt a Like reaction on new channel messages before processing; ordinary replies remain unchanged.","label":"Teams message reaction","order":61.75,"tab":"teams","testId":"toggle-teams-message-reaction-enabled"}, "value": {"kind":"boolean"} }),
        "teamsIc3OwnCommands": setting({ "default": false, "runtime": "live", "ui": {"badge":"experimental","group":"teamsOwnCommands","hint":"Answer Teams messages of the form @coc <prompt>. Each Teams chat gets one Ask conversation in the shared mention and reaction workspace, and answers go back through IC3. Needs the IC3 region saved in the Teams connection card. Interactive questions stay in the dashboard.","label":"Enable IC3 @coc own commands","order":10,"tab":"teams","testId":"toggle-teams-ic3-own-commands-enabled"}, "value": {"kind":"boolean"} }),
        "teamsReactionDelegation": setting({ "default": false, "runtime": "live", "ui": {"badge":"experimental","group":"teamsReactionDelegation","hint":"When you react with the Robot emoji in your own, direct or group Teams chats, start a separate Ask job in the shared mention and reaction workspace. The dispatcher skill decides what is allowed and checked; done adds Checkmark, rejected adds Crossmark. Existing approval for the current revision counts as done; missing evidence is rejected. Questions stay in the dashboard.","label":"Enable Robot reaction delegation","order":10,"tab":"teams","testId":"toggle-teams-reaction-delegation-enabled"}, "value": {"kind":"boolean"} }),
        "teamsOutboundCompliance": setting({ "default": false, "runtime": "live", "ui": {"group":"teamsOutboundCompliance","hint":"Require one Copilot compliance decision before each outbound text message from native @coc mentions and Robot reactions. Applies live to all workspaces on this server.","label":"Outbound compliance check","order":10,"tab":"teams","testId":"toggle-teams-outbound-compliance-enabled"}, "value": {"kind":"boolean"} }),
        "toolScripting": setting({ "default": true, "runtime": "live", "runtimeFlag": "toolScriptingEnabled", "ui": {"badge":"experimental","group":"review","hint":"Chat AI can call `run_tool_script` to run a short JavaScript script that calls other enabled CoC tools in loops or in parallel, returning only the script result. Approval-gated tools still ask.","label":"Tool scripting","order":64.5,"testId":"toggle-tool-scripting-enabled"}, "value": {"kind":"boolean"} }),
        "toolScriptingMcp": setting({ "default": true, "runtime": "live", "ui": {"badge":"experimental","dependsOn":"features.toolScripting","group":"review","hint":"Allow chat and owner-bound tool scripts to list and call the workspace’s MCP tools, subject to server/tool allowlists and existing approval policy. Requires tool scripting.","label":"MCP in tool scripts","order":64.55,"testId":"toggle-tool-scripting-mcp-enabled"}, "value": {"kind":"boolean"} }),
        "queryPullRequestTool": setting({ "default": true, "runtime": "live", "runtimeFlag": "queryPullRequestToolEnabled", "ui": {"badge":"experimental","group":"review","hint":"Chat AI can call `query_pull_request` to read GitHub or Azure DevOps pull requests (list with filters, or get by ID) for a repository it names, using this server's credentials. Read-only.","label":"Query pull request tool","order":64.6,"testId":"toggle-query-pull-request-tool-enabled"}, "value": {"kind":"boolean"} }),
        "botManagedConversations": setting({ "default": false, "runtime": "live", "runtimeFlag": "botManagedConversationsEnabled", "ui": {"badge":"experimental","group":"dashboard","hint":"Identify conversations controlled by the Teams or WhatsApp bridge, independently of their AI provider.","label":"Bot-managed conversations","order":61.9,"tab":"integrations","testId":"toggle-bot-managed-conversations-enabled"}, "value": {"kind":"boolean"} }),
        "scopeSwitcher": setting({ "absentFallback": false, "default": true, "runtime": "live", "runtimeFlag": "scopeSwitcherEnabled", "ui": {"badge":"experimental","group":"uiGeneral","hint":"Replace the My Work / My Life toggles and the workspace identity chip with one sliding segmented switcher in the remote-first desktop header.","label":"Scope slide switcher","order":66,"tab":"appearance","testId":"toggle-scope-switcher-enabled"}, "value": {"kind":"boolean"} }),
        "repoGroupExclusiveWriter": setting({ "default": false, "runtime": "live", "runtimeFlag": "repoGroupExclusiveWriterEnabled", "ui": {"badge":"experimental","group":"dashboard","hint":"Shared repos default to read-only in additional projects. Revoke the existing project writer before granting another. Existing conflicts remain unchanged.","label":"Exclusive project writer","order":67,"testId":"toggle-repo-group-exclusive-writer-enabled"}, "value": {"kind":"boolean"} }),
        "repoGroupAggregatedChats": setting({ "default": false, "runtime": "live", "runtimeFlag": "repoGroupAggregatedChatsEnabled", "ui": {"badge":"experimental","group":"uiChat","hint":"A project's Workspace chat list also shows every chat in its member repos, with a muted repo prefix. Chats keep their own repo, queue and server; nothing is moved.","label":"Aggregated project chats","order":30,"tab":"appearance","testId":"toggle-repo-group-aggregated-chats-enabled"}, "value": {"kind":"boolean"} }),
        "schedulesInScheduledSlide": setting({ "default": true, "runtime": "live", "runtimeFlag": "schedulesInScheduledSlideEnabled", "ui": {"badge":"experimental","group":"uiGeneral","hint":"Moves schedule management (create/edit/run/pause/delete + run history) into the chat-list \"Scheduled\" slide, opening create and detail in the main pane and hiding the old Schedules tab.","label":"Schedules in Scheduled slide","order":68,"tab":"appearance","testId":"toggle-schedules-in-scheduled-slide-enabled"}, "value": {"kind":"boolean"} }),
        "chatFolders": setting({ "default": false, "runtime": "live", "runtimeFlag": "chatFoldersEnabled", "ui": {"badge":"experimental","group":"uiChat","hint":"Adds user-created folders to the chat list: name and color a folder, file chats and task rows into it by drag or context menu, and collapse it away. Filing is manual and reversible; nothing is auto-filed.","label":"Chat folders","order":20,"tab":"appearance","testId":"toggle-chat-folders-enabled"}, "value": {"kind":"boolean"} }),
        "projectsShell": setting({ "default": false, "runtime": "live", "runtimeFlag": "projectsShellEnabled", "ui": {"badge":"preview","group":"uiGeneral","hint":"Replaces the dashboard shell with a projects sidebar: each project (a repo, a group of repos, or an empty project you attach repos and folders to) lists its chats, and each chat lists the threads it started. Turn it off to return to the classic look.","label":"New look: Projects","order":78,"tab":"appearance","testId":"toggle-projects-shell-enabled"}, "value": {"kind":"boolean"} }),
        "gitWorktreeExecution": setting({ "default": false, "runtime": "live", "runtimeFlag": "gitWorktreeExecutionEnabled", "ui": {"badge":"experimental","group":"aiModes","hint":"Adds an opt-in \"Use isolated Git worktree\" option to Work Item and Ralph launches so autonomous coding runs in a per-run worktree while the workspace checkout stays untouched.","label":"Git Worktree Execution","order":50,"tab":"ai","testId":"toggle-git-worktree-execution-enabled"}, "value": {"kind":"boolean"} }),
        "sensitiveInput": setting({ "default": false, "runtime": "live", "ui": {"badge":"experimental","group":"browserAutomation","hint":"Lets the AI ask for a secret (browser login cookies) with an ask_user sensitive-input question. You paste it in the CoC desktop dashboard and it goes straight to the desktop browser; the AI and server only get a count.","label":"Sensitive input for ask_user","order":20,"tab":"browser","testId":"toggle-sensitive-input-enabled"}, "value": {"kind":"boolean"} }),
        "explorerEditorTabs": setting({ "default": true, "runtime": "live", "runtimeFlag": "explorerEditorTabsEnabled", "ui": {"badge":"experimental","group":"editorFiles","hint":"VS Code-style editor tabs in the File Explorer: single-click opens a preview tab, double-click or editing pins it, drag to reorder, and tabs restore per workspace. Off keeps the single preview pane.","label":"Explorer editor tabs","order":10,"tab":"appearance","testId":"toggle-explorer-editor-tabs-enabled"}, "value": {"kind":"boolean"} }),
        "explorerDelete": setting({ "default": true, "runtime": "live", "runtimeFlag": "explorerDeleteEnabled", "ui": {"badge":"experimental","group":"editorFiles","hint":"Allow confirmed permanent file and folder deletion in the owning workspace.","label":"Explorer deletion","order":60,"tab":"appearance","testId":"toggle-explorer-delete-enabled"}, "value": {"kind":"boolean"} }),
        "mcpServer": setting({ "default": true, "runtime": "live", "ui": {"group":"infrastructure","hint":"Serve CoC chat tools to local MCP clients over Streamable HTTP at /mcp on this server's port. Loopback clients only. Other CoC servers start sandbox threads here through it over a tunnel.","label":"Local MCP server","order":40,"tab":"integrations","testId":"toggle-mcp-server-enabled"}, "value": {"kind":"boolean"} }),
        "fileHistory": setting({ "default": false, "runtime": "live", "runtimeFlag": "fileHistoryEnabled", "ui": {"badge":"experimental","group":"editorFiles","hint":"Adds a History button to right-panel file tabs. It lists the commits on the current branch that changed the file, following renames, and shows each commit's diff for that file. Read-only.","label":"File history","order":48,"tab":"appearance","testId":"toggle-file-history-enabled"}, "value": {"kind":"boolean"} }),
        "fileBlame": setting({ "default": false, "runtime": "live", "runtimeFlag": "fileBlameEnabled", "ui": {"badge":"experimental","group":"editorFiles","hint":"Adds a Blame button to right-panel file tabs. It shows who last changed each line on the current branch; hover for the full commit and click to open it. Unsaved or changed lines show \"Not committed yet\". Read-only.","label":"File blame","order":49,"tab":"appearance","testId":"toggle-file-blame-enabled"}, "value": {"kind":"boolean"} }),
        "chatScopedBrowserTabs": setting({ "default": false, "runtime": "live", "runtimeFlag": "chatScopedBrowserTabsEnabled", "ui": {"badge":"experimental","group":"browserPages","hint":"Web pages opened in a conversation show in the right panel only while that conversation is selected. Switching away hides them without closing them; pages opened with no conversation selected stay visible everywhere.","label":"Conversation browser tabs","order":30,"tab":"browser","testId":"toggle-chat-scoped-browser-tabs-enabled"}, "value": {"kind":"boolean"} }),
        "browserFavorites": setting({ "default": false, "runtime": "live", "runtimeFlag": "browserFavoritesEnabled", "ui": {"badge":"experimental","group":"browserPages","hint":"Adds a star button to the desktop browser toolbar. It saves favorite pages for every workspace and lists your 10 most-visited sites from browser history. Clearing history clears most-visited sites but keeps favorites.","label":"Browser favorites","order":40,"tab":"browser","testId":"toggle-browser-favorites-enabled"}, "value": {"kind":"boolean"} }),
        "browserSearchEngine": setting({ "default": "off", "runtime": "live", "runtimeFlag": "browserSearchEngine", "ui": {"control":{"options":[{"label":"Off","value":"off"},{"label":"Google","value":"google"},{"label":"Bing","value":"bing"},{"label":"DuckDuckGo","value":"duckduckgo"}],"type":"select"},"group":"browserPages","hint":"Text typed in the browser address bar that is not a web address opens a search with this engine. Off shows an error instead. Links from chats and restored tabs never become searches.","label":"Address bar search","order":50,"tab":"browser","testId":"select-browser-search-engine"}, "value": {"kind":"enum","message":"features.browserSearchEngine must be 'off', 'google', 'bing', or 'duckduckgo'","values":["off","google","bing","duckduckgo"]} } as const),
        "chatStyleSelector": setting({ "absentFallback": false, "default": true, "runtime": "live", "runtimeFlag": "chatStyleSelectorEnabled", "ui": {"badge":"experimental","group":"aiModes","hint":"Adds a Style chip (Human / Direct / Terse / Structured) beside Effort in chat composers. Style changes how the response is written — not the model, effort, tools, or permissions.","label":"Chat style selector","order":45,"tab":"chat","testId":"toggle-chat-style-selector-enabled"}, "value": {"kind":"boolean"} }),
        "chatProviderSwitching": setting({ "default": false, "runtime": "live", "runtimeFlag": "chatProviderSwitchingEnabled", "ui": {"badge":"experimental","group":"aiModes","hint":"Allow idle Ask and Autopilot conversations to continue with a different concrete AI provider.","label":"Follow-up provider switching","order":46,"tab":"chat","testId":"toggle-chat-provider-switching-enabled"}, "value": {"kind":"boolean"} }),
        "defaultChatStyle": setting({ "default": "default", "runtime": "live", "runtimeFlag": "defaultChatStyle", "value": {"kind":"enum","message":"features.defaultChatStyle must be one of default, human, direct, terse, structured","values":["default","human","direct","terse","structured"]} } as const),
        "chatStylePrompts": typed<ChatStylePromptOverrides>()(setting({ "default": {}, "runtime": "live", "value": { ...{"kind":"custom"}, validate: (value: unknown) => validateCustomSetting("features.chatStylePrompts", value) }, normalize: (value: unknown) => normalizeCustomSetting("features.chatStylePrompts", value) }))
    },
    "memoryPromotion": {
        "batchSize": setting({ "default": 50, "value": {"gt":0,"integer":true,"kind":"number"} }),
        "timeoutMs": setting({ "default": 90000, "value": {"gt":0,"integer":true,"kind":"number"} }),
        "model": setting({ "value": {"kind":"string"}, default: undefined }),
        "aiNormalization": {
            "enabled": setting({ "default": false, "value": {"kind":"boolean"} }),
            "timeoutMs": setting({ "default": 60000, "value": {"gt":0,"integer":true,"kind":"number"} }),
            "model": setting({ "value": {"kind":"string"}, default: undefined })
        }
    },
    "store": {
        "backend": setting({ "customMerge": true, "default": "sqlite", "value": {"kind":"enum","values":["file","sqlite"]} } as const)
    },
    "monitoring": {
        "heapCheck": {
            "enabled": setting({ "default": true, "sourceTracked": false, "value": {"kind":"boolean"} }),
            "intervalMs": setting({ "default": 30000, "sourceTracked": false, "value": {"gt":0,"integer":true,"kind":"number"} }),
            "warnThreshold": setting({ "default": 70, "sourceTracked": false, "value": {"kind":"number","max":100,"min":0} }),
            "criticalThreshold": setting({ "default": 85, "sourceTracked": false, "value": {"kind":"number","max":100,"min":0} })
        }
    },
    "skills": {
        "autoUpdate": setting({ "default": true, "sourceTracked": false, "value": {"kind":"boolean"} }),
        "defaultSkills": typed<string[]>()(setting({ "default": ["rethink","kb-refresh","fresh-written","terse-replies","delegate","grill-me","cron","canvas","ultra-ralph","dream","trace-callstack","propose-diff","why","what","how"], "sourceTracked": false, "value": {"kind":"custom"} })),
        "globalExtraFolders": typed<string[]>()(setting({ "default": [], "sourceTracked": false, "value": {"kind":"custom"} })),
        "autoDetectDefaultFolders": setting({ "default": true, "sourceTracked": false, "value": {"kind":"boolean"} })
    },
    "workItems": {
        "hierarchy": {
            "enabled": setting({ "absentFallback": false, "default": true, "runtime": "live", "runtimeFlag": "workItemsHierarchyEnabled", "ui": {"group":"workItems","hint":"Extends the Work Items tab into an Epic → Feature → PBI → Work Item / Bug hierarchy board.","label":"Work Items Hierarchy Board","order":10,"testId":"toggle-work-items-hierarchy-enabled"}, "value": {"kind":"boolean"} })
        },
        "sync": {
            "enabled": setting({ "default": false, "runtime": "live", "runtimeFlag": "workItemsSyncEnabled", "ui": {"badge":"preview","group":"workItems","hint":"Enables remote provider integration for hierarchy mode: provider status, imports, save-to-provider updates, and background polling. Requires the hierarchy board and never stores provider tokens.","label":"Remote Work Items","order":20,"tab":"integrations","testId":"toggle-work-items-sync-enabled"}, "value": {"kind":"boolean"} })
        },
        "aiAuthoring": {
            "enabled": setting({ "default": false, "runtime": "live", "runtimeFlag": "workItemsAiAuthoringEnabled", "ui": {"badge":"experimental","group":"workItems","hint":"Adds AI-assisted work item creation and improvement to the Work Items tab.","label":"Work Items AI Authoring","order":30,"testId":"toggle-work-items-ai-authoring-enabled"}, "value": {"kind":"boolean"} })
        },
        "workflow": {
            "enabled": setting({ "default": false, "runtime": "live", "runtimeFlag": "workItemsWorkflowEnabled", "ui": {"badge":"experimental","group":"workItems","hint":"Enables the durable Work Items/Goals command-center workflow.","label":"Work Items Workflow","order":40,"testId":"toggle-work-items-workflow-enabled"}, "value": {"kind":"boolean"} })
        }
    },
    "effortLevels": {
        "enabled": setting({ "default": true, "runtime": "live", "runtimeFlag": "effortLevelsEnabled", "ui": {"badge":"experimental","group":"aiModes","hint":"Use a single Very Low / Low / Medium / High effort selector in chat composers instead of separate model and reasoning-effort controls. Configure tier mappings per provider on the AI Provider page; turn this off to use the legacy controls.","label":"Effort Tiers","order":40,"tab":"ai","testId":"toggle-effort-levels-enabled"}, "value": {"kind":"boolean"} })
    }
};
