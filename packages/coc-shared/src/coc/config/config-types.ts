/**
 * Config file and resolved config types. CLIConfig and ResolvedCLIConfig are
 * derived from CONFIG_SPEC (config-spec.ts), where each setting and its docs live.
 *
 * Browser-safe: shared by the CoC server and the dashboard.
 */

import type { CONFIG_SPEC } from './config-spec';
import type { FileConfigOf, ResolvedConfigOf } from './setting-spec';

// ============================================================================
// Types
// ============================================================================

export type ConcreteAgentProvider = 'copilot' | 'codex' | 'claude' | 'opencode' | 'freehand';
export type DefaultAgentProvider = ConcreteAgentProvider;
export type AutoProviderRoutingRule = {
    provider: ConcreteAgentProvider;
    enabled?: boolean;
    minimumRemainingPercent?: number;
    weeklyGuard?: {
        enabled?: boolean;
        minimumRemainingPercent?: number;
    };
};
export interface AutoProviderRoutingConfig {
    rules?: AutoProviderRoutingRule[];
    fallbackProvider?: ConcreteAgentProvider;
}
export interface AgentProviderRoutingConfig {
    auto?: AutoProviderRoutingConfig;
}

/** Provider-scoped model settings under `models.providers.<provider>`. */
export interface ProviderModelSettings {
    enabled?: string[];
    reasoningEfforts?: Record<string, string>;
    /** Per-provider effort-tier mappings (tier → model + reasoningEffort). */
    effortTiers?: {
        'very-low'?: { model: string; reasoningEffort?: string | null };
        low?: { model: string; reasoningEffort?: string | null };
        medium?: { model: string; reasoningEffort?: string | null };
        high?: { model: string; reasoningEffort?: string | null };
    };
}

/** Fully resolved auto provider routing (`agentProviderRouting.auto`). */
export interface ResolvedAutoProviderRoutingConfig {
    rules: {
        provider: ConcreteAgentProvider;
        enabled: boolean;
        minimumRemainingPercent: number;
        weeklyGuard: {
            enabled: boolean;
            minimumRemainingPercent: number;
        };
    }[];
    fallbackProvider: ConcreteAgentProvider;
}

/**
 * CLI configuration as stored in the config file — derived from CONFIG_SPEC
 * (config-spec.ts), where each setting and its docs live.
 */
export type CLIConfig = FileConfigOf<typeof CONFIG_SPEC>;

// ============================================================================
// Logging Types
// ============================================================================

/** Per-store logging overrides */
export interface LoggingStoreConfig {
    level?: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
    file?: boolean;
}

/** Logging section of the config file */
export interface LoggingConfig {
    level?: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
    /** Log file directory, default '~/.coc/logs' */
    dir?: string;
    /** 'auto' = true if TTY, true/false to force */
    pretty?: 'auto' | boolean;
    stores?: {
        [store: string]: LoggingStoreConfig | undefined;
    };
}

/** Fully resolved logging configuration with defaults applied */
export interface ResolvedLoggingConfig {
    /** Effective log level */
    level: string;
    /** Log file directory. No file logging when undefined. */
    dir?: string;
    /** Pretty mode: 'auto' means use TTY detection at logger creation time */
    pretty: 'auto' | boolean;
    /** Per-store level/file overrides */
    stores: {
        [store: string]: LoggingStoreConfig | undefined;
    };
}

/**
 * Resolved CLI configuration with all defaults applied — derived from
 * CONFIG_SPEC: a leaf with a default (and every section holding one) is
 * required.
 */
export type ResolvedCLIConfig = ResolvedConfigOf<typeof CONFIG_SPEC>;

