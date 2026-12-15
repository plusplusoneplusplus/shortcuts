import type { RequestAdapter } from '../types';

/** Raw HTML embeds (`/api/raw`). Everything else about task files is FileService. */
export class TasksClient {
  constructor(private readonly transport: RequestAdapter) {}

  previewWorkspaceHtml(workspaceId: string, path: string): Promise<string> {
    return this.transport.request<string>('/raw', {
      query: { root: 'repo', id: workspaceId, as: 'html', path },
    });
  }
}
