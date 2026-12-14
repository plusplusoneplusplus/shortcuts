import type {
  AdminImportMode,
  AdminImportPreviewResponse,
  AdminImportResponse,
  AdminTokenResponse,
  AgentProvidersQuotaOptions,
  AgentProvidersQuotaResponse,
} from '../contracts';
import type { CocRequestOptions, NormalizedCocClientOptions, QueryPrimitive, RequestAdapter } from '../types';
import { buildApiUrl } from '../url';

export class AdminClient {
  constructor(
    private readonly transport: RequestAdapter,
    private readonly options: NormalizedCocClientOptions,
  ) {
  }

  exportData(options?: Pick<CocRequestOptions, 'signal'>): Promise<Response> {
    return this.fetchRaw('/admin/export', { method: 'GET', signal: options?.signal });
  }

  previewImport(payload: unknown): Promise<AdminImportPreviewResponse> {
    return this.transport.request<AdminImportPreviewResponse>('/admin/import/preview', {
      method: 'POST',
      body: payload,
    });
  }

  getImportToken(): Promise<AdminTokenResponse> {
    return this.transport.request<AdminTokenResponse>('/admin/import-token');
  }

  importData(payload: unknown, options: { token: string; mode: AdminImportMode }): Promise<AdminImportResponse> {
    return this.transport.request<AdminImportResponse>('/admin/import', {
      method: 'POST',
      query: { confirm: options.token, mode: options.mode },
      body: payload,
    });
  }

  getAgentProvidersQuota(options: AgentProvidersQuotaOptions = {}): Promise<AgentProvidersQuotaResponse> {
    const requestOptions: CocRequestOptions | undefined = options.force
      ? { query: { force: '1' } }
      : undefined;
    return this.transport.request<AgentProvidersQuotaResponse>('/agent-providers/quota', requestOptions);
  }

  private fetchRaw(path: string, options: {
    method: string;
    query?: Record<string, QueryPrimitive | QueryPrimitive[]>;
    body?: unknown;
    signal?: AbortSignal;
  }): Promise<Response> {
    const headers = new Headers(this.options.defaultHeaders);
    let body: BodyInit | undefined;
    if (options.body !== undefined) {
      headers.set('Content-Type', 'application/json');
      body = JSON.stringify(options.body);
    }
    return this.options.fetch(buildApiUrl(this.options.baseUrl, this.options.apiBasePath, path, options.query), {
      method: options.method,
      headers,
      body,
      signal: options.signal,
    });
  }
}
