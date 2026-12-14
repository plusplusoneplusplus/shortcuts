/**
 * The REST-era tasks client, kept for tests only. The server serves task files
 * over FileService (TASKS root) and SettingService now, but component tests
 * still fake task reads and writes as fetches to the old
 * `/api/workspaces/:id/tasks*` and `/summary` routes; the tasks shim
 * (test/shims/tasks-files.ts) routes `tasksFiles(client)` here when the client
 * a test hands in has no `tasks` fake for the call.
 */

import type {
  ArchiveTaskRequest,
  ArchiveTaskResponse,
  CreateTaskRequest,
  CreateTaskResponse,
  DeleteTaskRequest,
  MoveTaskRequest,
  MoveTaskResponse,
  TaskContentResponse,
  TaskFolder,
  TaskSettings,
  TaskSettingsUpdate,
  TaskTreeOptions,
  UndoArchiveResponse,
  UndoArchiveStatusResponse,
  UpdateTaskRequest,
  UpdateTaskResponse,
  WriteTaskContentRequest,
  WriteTaskContentResponse,
} from '@plusplusoneplusplus/coc-client';
import { encodePathSegment, HttpTransport, type CocClient, type CocRequestOptions, type RequestAdapter } from '@plusplusoneplusplus/coc-client';

function workspacePath(workspaceId: string, suffix: string): string {
  return `/workspaces/${encodePathSegment(workspaceId)}${suffix}`;
}

function tasksPath(workspaceId: string, suffix = ''): string {
  return workspacePath(workspaceId, `/tasks${suffix}`);
}


function serializeTaskTreeOptions(options?: TaskTreeOptions): CocRequestOptions['query'] {
  return { showArchived: options?.showArchived };
}


export class RestTasksClient {
  constructor(private readonly transport: RequestAdapter) {}

  async getTree(workspaceId: string, options?: TaskTreeOptions): Promise<TaskFolder | null> {
    const summary = await this.transport.request<{ tasks?: TaskFolder | null } | null>(workspacePath(workspaceId, '/summary'), {
      query: serializeTaskTreeOptions(options),
    });
    return summary?.tasks ?? null;
  }


  getSettings(workspaceId: string): Promise<TaskSettings> {
    return this.transport.request<TaskSettings>(tasksPath(workspaceId, '/settings'));
  }

  updateSettings(workspaceId: string, settings: TaskSettingsUpdate): Promise<TaskSettings> {
    return this.transport.request<TaskSettings>(tasksPath(workspaceId, '/settings'), {
      method: 'PATCH',
      body: { folderPaths: [...settings.folderPaths] },
    });
  }

  create(workspaceId: string, request: CreateTaskRequest): Promise<CreateTaskResponse> {
    return this.transport.request<CreateTaskResponse>(tasksPath(workspaceId), {
      method: 'POST',
      body: { ...request },
    });
  }

  update(workspaceId: string, request: UpdateTaskRequest): Promise<UpdateTaskResponse> {
    return this.transport.request<UpdateTaskResponse>(tasksPath(workspaceId), {
      method: 'PATCH',
      body: { ...request },
    });
  }

  rename(workspaceId: string, path: string, newName: string): Promise<UpdateTaskResponse> {
    return this.update(workspaceId, { path, newName });
  }

  updateStatus(workspaceId: string, path: string, status: string): Promise<UpdateTaskResponse> {
    return this.update(workspaceId, { path, status });
  }

  delete(workspaceId: string, request: DeleteTaskRequest): Promise<void> {
    return this.transport.request<void>(tasksPath(workspaceId), {
      method: 'DELETE',
      body: { ...request },
    });
  }

  move(workspaceId: string, request: MoveTaskRequest): Promise<MoveTaskResponse> {
    return this.transport.request<MoveTaskResponse>(tasksPath(workspaceId, '/move'), {
      method: 'POST',
      body: { ...request },
    });
  }

  archive(workspaceId: string, request: ArchiveTaskRequest): Promise<ArchiveTaskResponse> {
    return this.transport.request<ArchiveTaskResponse>(tasksPath(workspaceId, '/archive'), {
      method: 'POST',
      body: { ...request },
    });
  }

  getUndoArchiveStatus(workspaceId: string): Promise<UndoArchiveStatusResponse> {
    return this.transport.request<UndoArchiveStatusResponse>(tasksPath(workspaceId, '/undo-archive'));
  }

  undoArchive(workspaceId: string): Promise<UndoArchiveResponse> {
    return this.transport.request<UndoArchiveResponse>(tasksPath(workspaceId, '/undo-archive'), { method: 'POST' });
  }

  getContent(workspaceId: string, path: string, options?: { folder?: string }): Promise<TaskContentResponse> {
    return this.transport.request<TaskContentResponse>(tasksPath(workspaceId, '/content'), {
      query: { path, folder: options?.folder },
    });
  }

  writeContent(workspaceId: string, request: WriteTaskContentRequest): Promise<WriteTaskContentResponse> {
    return this.transport.request<WriteTaskContentResponse>(tasksPath(workspaceId, '/content'), {
      method: 'PATCH',
      body: { ...request },
    });
  }

}

export function restTasksFor(client: Pick<CocClient, 'options'>): RestTasksClient {
  return new RestTasksClient(new HttpTransport(client.options));
}
