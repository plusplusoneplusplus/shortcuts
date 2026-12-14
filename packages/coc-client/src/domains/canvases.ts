import type {
  OpenCopilotExtensionResponse,
  CopilotExtensionSummary,
  ListCopilotExtensionsResponse,
} from '../contracts';
import type { RequestAdapter } from '../types';
import { encodePathSegment } from '../url';

function canvasesPath(workspaceId: string, suffix = ''): string {
  return `/workspaces/${encodePathSegment(workspaceId)}/canvases${suffix}`;
}

/**
 * Copilot extension canvases. Records themselves (list, read, save, versions,
 * Kusto run) go over DocumentService (coc-api `createCanvasesFacade`).
 */
export class CanvasesClient {
  constructor(private readonly transport: RequestAdapter) {}

  /** Reopens the persisted extension instance using its saved input and identity. */
  async openCopilotExtension(workspaceId: string, canvasId: string): Promise<OpenCopilotExtensionResponse> {
    return this.transport.request<OpenCopilotExtensionResponse>(
      canvasesPath(workspaceId, `/${encodePathSegment(canvasId)}/copilot-extension/open`),
      { method: 'POST', body: {} },
    );
  }

  /** Discovered extensions for the workspace; empty while canvas extensions are disabled. */
  async listCopilotExtensions(workspaceId: string): Promise<CopilotExtensionSummary[]> {
    const response = await this.transport.request<ListCopilotExtensionsResponse>(
      `/workspaces/${encodePathSegment(workspaceId)}/canvas-extensions`,
    );
    return response.extensions;
  }

  /** Opens an extension's first canvas in the chat, reusing that chat's saved instance. */
  async openCopilotExtensionByKey(
    workspaceId: string,
    request: { processId: string; extensionKey: string },
  ): Promise<OpenCopilotExtensionResponse> {
    return this.transport.request<OpenCopilotExtensionResponse>(
      `/workspaces/${encodePathSegment(workspaceId)}/canvas-extensions/open`,
      { method: 'POST', body: request },
    );
  }

  /**
   * Runs a Copilot extension's `/name args` slash command in the chat, as the Copilot app does.
   * `handled` is false when no extension of the chat registers the command; send it as a message then.
   */
  async runCopilotExtensionCommand(
    workspaceId: string,
    request: { processId: string; name: string; args?: string },
  ): Promise<{ handled: boolean }> {
    return this.transport.request<{ handled: boolean }>(
      `/workspaces/${encodePathSegment(workspaceId)}/canvas-extensions/commands/run`,
      { method: 'POST', body: request },
    );
  }
}
