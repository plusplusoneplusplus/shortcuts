import type {
  TaskSettings,
  TaskSettingsUpdate,
} from '../contracts';
import type { RequestAdapter } from '../types';
import { encodePathSegment } from '../url';

function workspacePath(workspaceId: string, suffix: string): string {
  return `/workspaces/${encodePathSegment(workspaceId)}${suffix}`;
}

/**
 * Task settings and LLM tool config. Reading and
 * writing the preferences themselves is SettingService (coc-api).
 */
export class PreferencesClient {
  constructor(private readonly transport: RequestAdapter) {}

  getTaskSettings(workspaceId: string): Promise<TaskSettings> {
    return this.transport.request<TaskSettings>(workspacePath(workspaceId, '/tasks/settings'));
  }

  updateTaskSettings(workspaceId: string, settings: TaskSettingsUpdate): Promise<TaskSettings> {
    return this.transport.request<TaskSettings>(workspacePath(workspaceId, '/tasks/settings'), {
      method: 'PATCH',
      body: { folderPaths: [...settings.folderPaths] },
    });
  }

}
