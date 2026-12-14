import type {
  FilePreviewResponse,
  OpenTaskFileRequest,
  ResolveWorkspaceHtmlResponse,
} from '../contracts';
import type { RequestAdapter } from '../types';
import { encodePathSegment } from '../url';

function workspacePath(workspaceId: string, suffix: string): string {
  return `/workspaces/${encodePathSegment(workspaceId)}${suffix}`;
}

export class TasksClient {
  constructor(private readonly transport: RequestAdapter) {}

  previewWorkspaceFile(workspaceId: string, path: string, options?: { lines?: number }): Promise<FilePreviewResponse> {
    return this.transport.request<FilePreviewResponse>(workspacePath(workspaceId, '/files/preview'), {
      query: { path, lines: options?.lines },
    });
  }

  previewWorkspaceHtml(workspaceId: string, path: string): Promise<string> {
    return this.transport.request<string>(workspacePath(workspaceId, '/files/html'), {
      query: { path },
    });
  }

  resolveWorkspaceHtml(workspaceId: string, path: string): Promise<ResolveWorkspaceHtmlResponse> {
    return this.transport.request<ResolveWorkspaceHtmlResponse>(workspacePath(workspaceId, '/files/html/resolve'), {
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
