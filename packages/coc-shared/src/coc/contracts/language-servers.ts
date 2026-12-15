/**
 * Language-server configuration contract.
 *
 * Mirrors the server's language-neutral definition shape. Nothing here knows
 * about TypeScript — presets arrive from the server like any other definition.
 */

export type LanguageServerJsonValue =
  | string
  | number
  | boolean
  | null
  | LanguageServerJsonValue[]
  | { [key: string]: LanguageServerJsonValue };

export interface LanguageServerDefinition {
  /** Stable identifier, unique within a workspace. */
  id: string;
  /** Human-readable name shown in settings and status. */
  displayName: string;
  /** LSP language ids this server serves. */
  languageIds: string[];
  /** Glob patterns matched against the workspace-relative file path. */
  filePatterns: string[];
  /** Executable name or absolute path. Never a shell command line. */
  command: string;
  /** Structured argument vector. Passed to the process without a shell. */
  args: string[];
  /** File names that mark a project root, most specific first. */
  rootMarkers: string[];
  /** Maps a lowercase file extension (with dot) to an LSP language id. */
  extensionLanguageIds?: Record<string, string>;
  initializationOptions?: LanguageServerJsonValue;
  settings?: LanguageServerJsonValue;
  /** Higher wins when several definitions match one document. */
  priority?: number;
  /** Process identity boundary. Defaults to one process per editing session and root. */
  sessionScope?: 'editing-session' | 'workspace';
  /** Maximum live processes for this definition in one workspace. */
  maxSessions?: number;
  /** Per-request timeout for this definition. */
  requestTimeoutMs?: number;
  /** Stop an unreferenced process after this idle interval. */
  idleTimeoutMs?: number;
  /** Whether Go To All starts this server. Defaults to true. */
  workspaceSymbols?: boolean;
  /** True for definitions shipped with CoC. Built-ins can be overridden, not deleted. */
  builtIn?: boolean;
}

/** A single field-level validation failure, addressed by dotted path. */
export interface LanguageServerDefinitionError {
  /** Dotted path anchored on the request body, e.g. `definitions.0.command` or `searchPaths.1`. */
  field: string;
  message: string;
}

export interface LanguageServerConfigWarning {
  kind: string;
  message: string;
}

export type LanguageServerRuntimeStatus =
  | 'disabled'
  | 'unavailable'
  | 'starting'
  | 'indexing'
  | 'ready'
  | 'reconnecting'
  | 'timeout'
  | 'failed';

export interface LanguageServerRuntimeState {
  sessionId: string;
  workspaceId: string;
  definitionId: string;
  displayName: string;
  projectRoot: string;
  status: LanguageServerRuntimeStatus;
  detail?: string;
  runtime?: string;
  recoveryCommand?: string;
  lastAttemptAt?: string;
}

/** Read/write response for `/workspaces/:id/language-servers`. */
export interface LanguageServerConfigResponse {
  /** Definitions as stored for this workspace, without preset layering. */
  definitions: LanguageServerDefinition[];
  /** Presets layered with workspace overrides — what settings should render. */
  effective: LanguageServerDefinition[];
  /** Definitions available for lazy activation. */
  startable: LanguageServerDefinition[];
  /**
   * Executable folders placed before the owning server's inherited PATH for
   * discovery and server processes. `~` expands to that host's home folder.
   */
  searchPaths: string[];
  /** Definition ids this workspace turned off. */
  disabled: string[];
  /** Definition ids the owning host can install with one click. */
  installable?: string[];
  status: 'ok' | 'missing' | 'invalid';
  warnings: LanguageServerConfigWarning[];
  /** Live per-project-root sessions. Untested roots are intentionally absent. */
  runtimes: LanguageServerRuntimeState[];
}

export interface LanguageServerConfigUpdate {
  definitions?: LanguageServerDefinition[];
  searchPaths?: string[];
  disabled?: string[];
}

/** Stored configuration echoed back with a rejected write. */
export interface LanguageServerStoredConfig {
  definitions: LanguageServerDefinition[];
  searchPaths?: string[];
  disabled?: string[];
}

/** Body of a 400 from a language-server config write. */
export interface LanguageServerConfigRejection {
  errors: LanguageServerDefinitionError[];
  /** The untouched on-disk config, so the UI can restore the last valid state. */
  config?: LanguageServerStoredConfig;
}
