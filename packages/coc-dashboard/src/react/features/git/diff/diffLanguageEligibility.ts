/**
 * diffLanguageEligibility — which side of a working-tree diff may talk to a language server.
 *
 * Only a real modified working-copy model qualifies: an unstaged diff, a staged index matching disk, or a
 * server-confirmed disk-matching commit/branch head.
 */

import { browserDocumentUri } from '../../language-servers/documentStore';
import { normalizeLanguageDocumentPath as normalizePath } from '../../language-servers/documentPath';
import { isDiffRefUri, type DiffModelsInput, type MonacoDiffStage } from './monacoDiffOptions';

/** Independent character limit for language features on working-tree diffs. */
export const DIFF_LANGUAGE_MAX_CHARS = 512 * 1024;

export type DiffLanguageIneligibleReason =
    | 'no-workspace'
    | 'staged'
    | 'not-working-copy'
    | 'synthetic-uri'
    | 'foreign-uri'
    | 'oversized';

export type DiffLanguageTarget =
    | { eligible: true; path: string; uri: string }
    | { eligible: false; reason: DiffLanguageIneligibleReason };

export interface DiffLanguageTargetInput {
    workspaceId: string;
    /** Repo-relative, `/`-separated path. */
    relativePath: string;
    stage: MonacoDiffStage;
    models: DiffModelsInput;
}

/** The document a diff may open with the language server, or why it may not. */
export function resolveDiffLanguageTarget(input: DiffLanguageTargetInput): DiffLanguageTarget {
    const { workspaceId, stage, models } = input;
    const path = normalizePath(input.relativePath);
    if (!workspaceId || !path) return { eligible: false, reason: 'no-workspace' };
    if (stage === 'staged' && !models.modified.isWorkingCopy) return { eligible: false, reason: 'staged' };
    const modified = models.modified;
    if (!modified.isWorkingCopy) return { eligible: false, reason: 'not-working-copy' };
    if (isDiffRefUri(modified.uri)) return { eligible: false, reason: 'synthetic-uri' };
    const uri = browserDocumentUri(workspaceId, path);
    if (modified.uri !== uri) return { eligible: false, reason: 'foreign-uri' };
    if (modified.text.length > DIFF_LANGUAGE_MAX_CHARS) return { eligible: false, reason: 'oversized' };
    return { eligible: true, path, uri };
}
