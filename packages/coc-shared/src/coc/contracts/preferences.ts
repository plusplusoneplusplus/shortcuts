import type { LanguageSetting } from '../../i18n';

export interface GlobalPreferences {
  theme?: 'light' | 'dark' | 'auto';
  language?: LanguageSetting;
  reposSidebarCollapsed?: boolean;
  gitGroupOrder?: string[];
  repoTabOrder?: string[];
  recentRemotes?: string[];
  hasSeenWelcome?: boolean;
  dismissedTips?: string[];
  /** Wrap long lines in Monaco diffs. Absent means false. */
  diffWordWrap?: boolean;
  htmlEmbed?: {
    enabled?: boolean;
  };
  promptAutocomplete?: {
    enabled?: boolean;
    ai?: {
      enabled?: boolean;
      debounceMs?: number;
      timeoutMs?: number;
      maxHistoryItems?: number;
      maxCompletionChars?: number;
      includeGlobalHistory?: boolean;
    };
  };
  [key: string]: unknown;
}

export interface PerRepoPreferences {
  lastModel?: string;
  lastModels?: Record<string, string | undefined>;
  lastDepth?: string;
  lastEffort?: string;
  lastSkills?: Record<string, string[] | undefined>;
  skillUsageMap?: Record<string, string>;
  /** Commit-scoped skill usage timestamps for the Git tab context menu (skillName → ISO timestamp). */
  commitSkillUsageMap?: Record<string, string>;
  linkedRepoIds?: string[];
  disabledLlmTools?: string[];
  /** LLM tools that pause for user approval on interactive turns. Default `[]`. */
  approvalRequiredLlmTools?: string[];
  filesViewMode?: 'flat' | 'tree';
  /** Repo-wide default model used when no explicit model is provided. */
  defaultModel?: string;
  /** Per-mode default model overrides. Take precedence over defaultModel. */
  defaultModels?: Record<string, string | undefined>;
  /** Max iterations a Ralph loop runs before stopping. Range 1..200. */
  maxRalphIterations?: number;
  /** Last agent provider selected for new chats in this workspace. Persisted per-repo. */
  lastChatProvider?: 'copilot' | 'codex' | 'claude' | 'freehand' | 'auto';
  /** Git-based notes sync settings (only for my_work / my_life virtual workspaces). */
  sync?: {
    gitRemote?: string;
    intervalMinutes?: number;
  };
  /**
   * Opt-in per-repo auto-pull: while enabled, the GIT panel runs `git pull` on the
   * current branch every `intervalMinutes`. Off by default; only runs when enabled.
   */
  autoPull?: {
    enabled: boolean;
    intervalMinutes: number;
  };
  /** Workspace opt-in for reviewable dream cards. Global dreams.enabled must also be on. */
  dreams?: {
    enabled?: boolean;
  };
  [key: string]: unknown;
}

export interface TaskSettings {
  folderPath?: string;
  taskRootPath: string;
  folderPaths: string[];
  hasDefaultFolderPaths?: boolean;
  [key: string]: unknown;
}

export interface TaskSettingsUpdate {
  folderPaths: string[];
}

