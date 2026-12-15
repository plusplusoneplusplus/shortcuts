import type {
  AdminImportMode,
  AdminImportResponse,
} from '@plusplusoneplusplus/coc-shared/coc';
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

  importData(payload: unknown, options: { mode: AdminImportMode }): Promise<AdminImportResponse> {
    return this.transport.request<AdminImportResponse>('/admin/import', {
      method: 'POST',
      query: { mode: options.mode },
      body: payload,
    });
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
