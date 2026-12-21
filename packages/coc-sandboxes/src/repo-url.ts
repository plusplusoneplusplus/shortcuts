import { sandboxParseRepoUrl } from '@plusplusoneplusplus/coc-native';
import type { ParsedRepoUrl, SandboxRepoUrlParseResult } from '@plusplusoneplusplus/coc-native';

export type { ParsedRepoUrl };

export function parseSandboxRepoUrl(input: unknown): SandboxRepoUrlParseResult {
    return sandboxParseRepoUrl(input);
}
