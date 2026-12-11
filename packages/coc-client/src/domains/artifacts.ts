import type {
  AddCanvasCommentRequest,
  Artifact,
  ArtifactResponse,
  ArtifactSummary,
  CanvasComment,
  CanvasCommentResponse,
  CanvasCommentStatus,
  CanvasVersion,
  CanvasVersionMeta,
  CanvasVersionResponse,
  ListArtifactsResponse,
  ListCanvasCommentsResponse,
  ListCanvasVersionsResponse,
  SaveCanvasRequest,
} from '../contracts';
import type { RequestAdapter } from '../types';
import { encodePathSegment } from '../url';

function artifactPath(workspaceId: string, artifactId?: string, suffix = ''): string {
  const base = `/workspaces/${encodePathSegment(workspaceId)}/artifacts`;
  return artifactId === undefined ? `${base}${suffix}` : `${base}/${encodePathSegment(artifactId)}${suffix}`;
}

/** Static chat outputs; see `contracts/artifacts.ts`. Saves are revision-checked (409 on a stale revision). */
export class ArtifactsClient {
  constructor(private readonly transport: RequestAdapter) {}

  async list(workspaceId: string, query?: { processId?: string }): Promise<ArtifactSummary[]> {
    const suffix = query?.processId ? `?${new URLSearchParams({ processId: query.processId })}` : '';
    const response = await this.transport.request<ListArtifactsResponse>(artifactPath(workspaceId, undefined, suffix));
    return response.artifacts ?? [];
  }

  async get(workspaceId: string, artifactId: string): Promise<Artifact> {
    return (await this.transport.request<ArtifactResponse>(artifactPath(workspaceId, artifactId))).artifact;
  }

  async save(workspaceId: string, artifactId: string, request: SaveCanvasRequest): Promise<Artifact> {
    const response = await this.transport.request<ArtifactResponse>(
      artifactPath(workspaceId, artifactId),
      { method: 'PUT', body: request },
    );
    return response.artifact;
  }

  async listVersions(workspaceId: string, artifactId: string): Promise<CanvasVersionMeta[]> {
    const response = await this.transport.request<ListCanvasVersionsResponse>(artifactPath(workspaceId, artifactId, '/versions'));
    return response.versions ?? [];
  }

  async getVersion(workspaceId: string, artifactId: string, revision: number): Promise<CanvasVersion> {
    return (await this.transport.request<CanvasVersionResponse>(artifactPath(workspaceId, artifactId, `/versions/${revision}`))).version;
  }

  async listComments(workspaceId: string, artifactId: string, query?: { status?: CanvasCommentStatus }): Promise<CanvasComment[]> {
    const suffix = query?.status ? `?${new URLSearchParams({ status: query.status })}` : '';
    const response = await this.transport.request<ListCanvasCommentsResponse>(artifactPath(workspaceId, artifactId, `/comments${suffix}`));
    return response.comments ?? [];
  }

  async addComment(workspaceId: string, artifactId: string, request: AddCanvasCommentRequest): Promise<CanvasComment> {
    const response = await this.transport.request<CanvasCommentResponse>(
      artifactPath(workspaceId, artifactId, '/comments'),
      { method: 'POST', body: request },
    );
    return response.comment;
  }

  async setCommentStatus(workspaceId: string, artifactId: string, commentId: string, status: CanvasCommentStatus): Promise<CanvasComment> {
    const response = await this.transport.request<CanvasCommentResponse>(
      artifactPath(workspaceId, artifactId, `/comments/${encodePathSegment(commentId)}`),
      { method: 'PATCH', body: { status } },
    );
    return response.comment;
  }

  async deleteComment(workspaceId: string, artifactId: string, commentId: string): Promise<void> {
    await this.transport.request(
      artifactPath(workspaceId, artifactId, `/comments/${encodePathSegment(commentId)}`),
      { method: 'DELETE' },
    );
  }
}
