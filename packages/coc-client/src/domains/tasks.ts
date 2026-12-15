import type { OpenTaskFileRequest } from '@plusplusoneplusplus/coc-shared/coc';
import type { RequestAdapter } from '../types';
import { encodePathSegment } from '../url';

function workspacePath(workspaceId: string, suffix: string): string {
  return `/workspaces/${encodePathSegment(workspaceId)}${suffix}`;
}

/** Raw HTML embeds and open-file. Previews and path resolution are FileService RPCs. */
export class TasksClient {
  constructor(private readonly transport: RequestAdapter) {}

  previewWorkspaceHtml(workspaceId: string, path: string): Promise<string> {
    return this.transport.request<string>(workspacePath(workspaceId, '/files/html'), {
      query: { path },
    });
  }

  openFile(workspaceId: string, request: OpenTaskFileRequest): Promise<void> {
    return this.transport.request<void>(workspacePath(workspaceId, '/open-file'), {
      method: 'POST',
      body: { ...request },
    });
  }
}
