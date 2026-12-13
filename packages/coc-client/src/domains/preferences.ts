import type {
  EnDevEligibilityStatus,
  LlmToolsConfig,
  LlmToolsConfigUpdate,
  SkillUsageListResponse,
  SkillUsageQuery,
  SkillUsageResponse,
  TaskSettings,
  TaskSettingsUpdate,
} from '../contracts';
import type { CocRequestOptions, RequestAdapter } from '../types';
import { encodePathSegment } from '../url';

function repoPreferencesPath(workspaceId: string, suffix = ''): string {
  return `/workspaces/${encodePathSegment(workspaceId)}/preferences${suffix}`;
}

function workspacePath(workspaceId: string, suffix: string): string {
  return `/workspaces/${encodePathSegment(workspaceId)}${suffix}`;
}

function serializeSkillUsageQuery(query?: SkillUsageQuery): CocRequestOptions['query'] {
  if (!query) return undefined;
  return {
    skillName: query.skillName,
    since: query.since,
  };
}

/**
 * Skill usage, task settings, LLM tool config and EnDev status. Reading and
 * writing the preferences themselves is SettingService (coc-api).
 */
export class PreferencesClient {
  constructor(private readonly transport: RequestAdapter) {}

  recordSkillUsage(workspaceId: string, skillName: string): Promise<SkillUsageResponse> {
    return this.transport.request<SkillUsageResponse>(repoPreferencesPath(workspaceId, '/skill-usage'), {
      method: 'PATCH',
      body: { skillName },
    });
  }

  recordCommitSkillUsage(workspaceId: string, skillName: string): Promise<SkillUsageResponse> {
    return this.transport.request<SkillUsageResponse>(repoPreferencesPath(workspaceId, '/commit-skill-usage'), {
      method: 'PATCH',
      body: { skillName },
    });
  }

  getSkillUsage(workspaceId: string, query?: SkillUsageQuery): Promise<SkillUsageListResponse> {
    return this.transport.request<SkillUsageListResponse>(repoPreferencesPath(workspaceId, '/skill-usage'), {
      query: serializeSkillUsageQuery(query),
    });
  }

  getCommitSkillUsage(workspaceId: string, query?: SkillUsageQuery): Promise<SkillUsageListResponse> {
    return this.transport.request<SkillUsageListResponse>(repoPreferencesPath(workspaceId, '/commit-skill-usage'), {
      query: serializeSkillUsageQuery(query),
    });
  }

  getTaskSettings(workspaceId: string): Promise<TaskSettings> {
    return this.transport.request<TaskSettings>(workspacePath(workspaceId, '/tasks/settings'));
  }

  updateTaskSettings(workspaceId: string, settings: TaskSettingsUpdate): Promise<TaskSettings> {
    return this.transport.request<TaskSettings>(workspacePath(workspaceId, '/tasks/settings'), {
      method: 'PATCH',
      body: { folderPaths: [...settings.folderPaths] },
    });
  }

  getLlmToolsConfig(workspaceId: string): Promise<LlmToolsConfig> {
    return this.transport.request<LlmToolsConfig>(workspacePath(workspaceId, '/llm-tools-config'));
  }

  updateLlmToolsConfig(workspaceId: string, config: LlmToolsConfigUpdate): Promise<LlmToolsConfig> {
    return this.transport.request<LlmToolsConfig>(workspacePath(workspaceId, '/llm-tools-config'), {
      method: 'PUT',
      body: {
        ...(config.disabledLlmTools ? { disabledLlmTools: [...config.disabledLlmTools] } : {}),
        ...(config.approvalRequiredLlmTools ? { approvalRequiredLlmTools: [...config.approvalRequiredLlmTools] } : {}),
      },
    });
  }

  getEnDevStatus(workspaceId: string, options?: { refresh?: boolean }): Promise<EnDevEligibilityStatus> {
    return this.transport.request<EnDevEligibilityStatus>(workspacePath(workspaceId, '/endev/status'), {
      query: options?.refresh ? { refresh: 'true' } : undefined,
    });
  }

  revalidateEnDev(workspaceId: string): Promise<EnDevEligibilityStatus> {
    return this.transport.request<EnDevEligibilityStatus>(workspacePath(workspaceId, '/endev/revalidate'), {
      method: 'POST',
    });
  }
}
