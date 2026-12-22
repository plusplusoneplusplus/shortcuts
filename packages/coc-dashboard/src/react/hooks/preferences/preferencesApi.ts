import { CocApiError, type CocClient } from '../../api/coc-client';
import { type PerRepoPreferences } from '@plusplusoneplusplus/coc-shared/coc';
import type { NotesGitConfig } from '@plusplusoneplusplus/coc-shared/coc';
import { translateSpaCocClientError } from '../../api/cocClient';
import { getCocClientForWorkspace } from '../../repos/cloneRegistry';
import { getRepoPreferences, patchRepoPreferences } from '../../api/repoPreferences';
import { tr } from '../../../i18n';

/**
 * Client-side subset of PerRepoPreferences (server: preferences-handler.ts). Only the fields consumed by the
 * preferences context are listed here; expand as needed.
 */
export interface PerRepoPrefsClient extends PerRepoPreferences {
  /** Preferred file-list display mode across all git views. */
  filesViewMode?: 'flat' | 'tree';
  /** Notes directory git tracking settings. */
  notesGit?: NotesGitConfig;
  /** Per-repo activity filter selections (status and type filters). */
  activityFilters?: {
    statusFilter?: string;
    typeFilter?: string;
  };
  /** Per-mode last-used AI model names. */
  lastModels?: {
    task?: string;
    ask?: string;
    plan?: string;
    note?: string;
  };
}

/** GET /api/workspaces/:wsId/preferences Throws an Error if the response is not ok (non-2xx). */
export async function getWorkspacePreferences(wsId: string, client = getCocClientForWorkspace(wsId)): Promise<PerRepoPrefsClient> {
  try {
    return await getRepoPreferences(client, wsId) as PerRepoPrefsClient;
  } catch (error) {
    if (error instanceof CocApiError) {
      throw new Error(tr('servers.failedToLoadPreferencesStatusStatusText', { status: error.status, statusText: error.statusText }));
    }
    translateSpaCocClientError(error);
  }
}

/**
 * PATCH /api/workspaces/:wsId/preferences Merges `partial` into the stored preferences on the server. Fire-and-forget
 * callers should handle (or ignore) the returned Promise.
 */
export async function patchWorkspacePreferences(
  wsId: string,
  partial: Partial<PerRepoPrefsClient>,
  client: CocClient = getCocClientForWorkspace(wsId),
): Promise<void> {
  try {
    await patchRepoPreferences(client, wsId, partial);
  } catch (error) {
    if (error instanceof CocApiError) {
      throw new Error(tr('servers.failedToPatchPreferencesStatusStatusText', { status: error.status, statusText: error.statusText }));
    }
    translateSpaCocClientError(error);
  }
}
