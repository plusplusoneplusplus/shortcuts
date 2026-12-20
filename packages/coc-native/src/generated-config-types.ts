/** Generated from Rust config registry contracts. Do not edit. */
import type { CONFIG_SPEC } from './generated-config-spec';
import type { FileConfigOf, ResolvedConfigOf } from './shared-config';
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

export interface LoggingStoreConfig {
    level?: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
    file?: boolean;
}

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

export type CLIConfig = FileConfigOf<typeof CONFIG_SPEC>;
export type ResolvedCLIConfig = ResolvedConfigOf<typeof CONFIG_SPEC>;
