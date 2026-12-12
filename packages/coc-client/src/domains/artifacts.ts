import type {
  Artifact,
  ArtifactResponse,
  ArtifactSummary,
  CanvasVersion,
  CanvasVersionMeta,
  CanvasVersionResponse,
  ListArtifactsResponse,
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

}
