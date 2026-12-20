/**
 * Pure-Node prompt builder for feature-folder discovery.
 * Builds a discovery request prompt from a feature description,
 * keywords, and scope parameters.
 */

import {
    forgeTasksBuildDiscoveryPrompt, forgeTasksParseDiscoveryResponse,
} from '@plusplusoneplusplus/coc-native';

// ============================================================================
// Types
// ============================================================================

/**
 * Input parameters for building a discovery prompt.
 */
export interface DiscoveryPromptInput {
    /** Description of the feature to discover related items for */
    featureDescription: string;
    /** Optional keywords to guide the search */
    keywords?: string[];
    /** Optional scope restricting which areas to search */
    scope?: DiscoveryScope;
    /** Workspace root path for context */
    workspaceRoot: string;
}

/**
 * Scope for discovery — which areas of the codebase to search.
 */
export interface DiscoveryScope {
    includeSourceFiles?: boolean;
    includeDocs?: boolean;
    includeConfigFiles?: boolean;
    includeGitHistory?: boolean;
    maxCommits?: number;
}

/**
 * A single discovered related item.
 */
export interface DiscoveredItem {
    name: string;
    path?: string;
    type: 'file' | 'commit';
    category: 'source' | 'test' | 'doc' | 'config' | 'commit';
    relevance: number;
    reason: string;
    hash?: string;
}

// ============================================================================
// Default scope
// ============================================================================

const DEFAULT_SCOPE: Required<DiscoveryScope> = {
    includeSourceFiles: true,
    includeDocs: true,
    includeConfigFiles: false,
    includeGitHistory: false,
    maxCommits: 50,
};

// ============================================================================
// Prompt Builder
// ============================================================================

export function buildDiscoveryPrompt(input: DiscoveryPromptInput): string {
    const scope = { ...DEFAULT_SCOPE, ...input.scope };
    return forgeTasksBuildDiscoveryPrompt(
        input.featureDescription, input.keywords ?? [], scope, input.workspaceRoot,
    );
}

/**
 * Returns an empty array on parse failure.
 */
export function parseDiscoveryResponse(response: string): DiscoveredItem[] {
    if (!response) {
        return [];
    }
    return forgeTasksParseDiscoveryResponse(response) as unknown as DiscoveredItem[];
}
