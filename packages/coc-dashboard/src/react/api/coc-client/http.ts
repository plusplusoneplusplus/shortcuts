import { trackWrite } from '../rpcReadDedupe';
import { createApiError, CocNetworkError } from './errors';
import type { CocClientOptions, CocRequestOptions, CocRequestPriority, NormalizedCocClientOptions } from './types';
import { buildApiUrl, normalizeApiBasePath, normalizeBaseUrl } from './url';

export function normalizeOptions(options: CocClientOptions = {}): NormalizedCocClientOptions {
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (!fetchImpl) {
    throw new CocNetworkError('No fetch implementation is available', {
      url: options.baseUrl ?? '',
      code: 'NETWORK_ERROR',
    });
  }
  return {
    baseUrl: normalizeBaseUrl(options.baseUrl),
    apiBasePath: normalizeApiBasePath(options.apiBasePath),
    fetch: fetchImpl.bind(globalThis),
    defaultHeaders: options.defaultHeaders,
    timeoutMs: options.timeoutMs,
    defaultReadPriority: options.defaultReadPriority,
    shareSameTaskReads: options.shareSameTaskReads,
    WebSocket: options.WebSocket ?? (globalThis as { WebSocket?: typeof WebSocket }).WebSocket,
    EventSource: options.EventSource ?? (globalThis as { EventSource?: typeof EventSource }).EventSource,
    wsPath: options.wsPath ?? '/ws',
  };
}

function mergeHeaders(defaultHeaders?: HeadersInit, requestHeaders?: HeadersInit): Headers {
  const headers = new Headers(defaultHeaders);
  if (requestHeaders) {
    new Headers(requestHeaders).forEach((value, key) => headers.set(key, value));
  }
  return headers;
}

function composeSignal(signal: AbortSignal | undefined, timeoutMs: number | undefined): {
  signal?: AbortSignal;
  dispose: () => void;
  timedOut: () => boolean;
} {
  if (!signal && !timeoutMs) return { signal: undefined, dispose: () => {}, timedOut: () => false };
  const controller = new AbortController();
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  let timeoutFired = false;

  const abortFromCaller = () => {
    controller.abort(signal?.reason ?? new Error('Request aborted'));
  };
  if (signal) {
    if (signal.aborted) abortFromCaller();
    else signal.addEventListener('abort', abortFromCaller, { once: true });
  }

  if (timeoutMs && timeoutMs > 0) {
    timeoutId = setTimeout(() => {
      timeoutFired = true;
      controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  }

  return {
    signal: controller.signal,
    dispose: () => {
      if (timeoutId) clearTimeout(timeoutId);
      signal?.removeEventListener('abort', abortFromCaller);
    },
    timedOut: () => timeoutFired,
  };
}

const NULL_BODY_STATUSES = new Set([101, 204, 205, 304]);

type SharedRead =
  | { status: number; statusText: string; headers: [string, string][]; body: string }
  | { passthrough: Response };

export class HttpTransport {
  /**
   * Identical plain GETs issued in the same task (for example, by several
   * components mounting in one render) share one network read. Entries are
   * dropped once that synchronous run ends (a microtask), so a read issued later — after a
   * mutation or a change notification — always goes to the server.
   */
  private readonly sameTaskReads = new Map<string, Promise<SharedRead>>();

  constructor(private readonly options: NormalizedCocClientOptions) {}

  async request<T = unknown>(path: string, requestOptions: CocRequestOptions = {}): Promise<T> {
    const response = await this.fetch(path, requestOptions);

    if (response.status === 204) return undefined as T;

    const contentType = response.headers?.get?.('content-type') ?? '';
    if (contentType.includes('application/json') || typeof response.text !== 'function') {
      return await response.json() as T;
    }
    const text = await response.text();
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }

  async requestText(path: string, requestOptions: CocRequestOptions = {}): Promise<string> {
    const response = await this.fetch(path, requestOptions);

    if (response.status === 204) return '';
    return await response.text();
  }

  private async fetch(path: string, requestOptions: CocRequestOptions): Promise<Response> {
    const method = requestOptions.method ?? (requestOptions.body !== undefined || requestOptions.rawBody !== undefined ? 'POST' : 'GET');
    if (!this.options.shareSameTaskReads || method !== 'GET' || requestOptions.signal || requestOptions.body !== undefined || requestOptions.rawBody !== undefined) {
      return this.send(path, requestOptions);
    }
    const url = buildApiUrl(this.options.baseUrl, this.options.apiBasePath, path, requestOptions.query);
    const headers = mergeHeaders(this.options.defaultHeaders, requestOptions.headers);
    const key = JSON.stringify([url, [...headers], requestOptions.timeoutMs ?? null, requestOptions.priority ?? null]);
    let shared = this.sameTaskReads.get(key);
    const joined = !!shared;
    if (!shared) {
      shared = this.send(path, requestOptions).then(async (response): Promise<SharedRead> => {
        // Non-standard fetch implementations (test doubles) are passed through as-is.
        if (typeof Response === 'undefined' || !(response instanceof Response)) return { passthrough: response };
        return {
          status: response.status,
          statusText: response.statusText,
          headers: [...response.headers],
          body: NULL_BODY_STATUSES.has(response.status) ? '' : await response.text(),
        };
      });
      this.sameTaskReads.set(key, shared);
      queueMicrotask(() => this.sameTaskReads.delete(key));
    }
    const read = await shared;
    if ('passthrough' in read) return joined ? this.send(path, requestOptions) : read.passthrough;
    // Each caller parses its own copy, so no caller can mutate another's data.
    return new Response(NULL_BODY_STATUSES.has(read.status) ? null : read.body, { status: read.status, statusText: read.statusText, headers: read.headers });
  }

  private send(path: string, requestOptions: CocRequestOptions): Promise<Response> {
    const method = (requestOptions.method ?? (requestOptions.body !== undefined || requestOptions.rawBody !== undefined ? 'POST' : 'GET')).toUpperCase();
    const sent = this.sendNow(path, requestOptions);
    // A REST write may change what a just-answered read returned.
    return method === 'GET' || method === 'HEAD' ? sent : trackWrite(sent);
  }

  private async sendNow(path: string, requestOptions: CocRequestOptions): Promise<Response> {
    const url = buildApiUrl(this.options.baseUrl, this.options.apiBasePath, path, requestOptions.query);
    const headers = mergeHeaders(this.options.defaultHeaders, requestOptions.headers);
    const method = requestOptions.method ?? (requestOptions.body !== undefined || requestOptions.rawBody !== undefined ? 'POST' : 'GET');

    let body: BodyInit | null | undefined;
    if (requestOptions.rawBody !== undefined) {
      body = requestOptions.rawBody;
    } else if (requestOptions.body !== undefined) {
      body = JSON.stringify(requestOptions.body);
      if (!headers.has('content-type')) headers.set('content-type', 'application/json');
    }

    const timeoutMs = requestOptions.timeoutMs ?? this.options.timeoutMs;
    const signalState = composeSignal(requestOptions.signal, timeoutMs);
    let response: Response;
    try {
      const priority = requestOptions.priority ?? (method === 'GET' ? this.options.defaultReadPriority : undefined);
      const init: RequestInit & { priority?: CocRequestPriority } = { method, headers, body, signal: signalState.signal };
      if (priority) init.priority = priority;
      response = await this.options.fetch(url, init);
    } catch (cause) {
      if (signalState.timedOut()) {
        throw new CocNetworkError(`CoC API request timed out after ${timeoutMs}ms`, { url, code: 'TIMEOUT', cause });
      }
      if (requestOptions.signal?.aborted) {
        throw new CocNetworkError('CoC API request was aborted', { url, code: 'ABORTED', cause: requestOptions.signal.reason ?? cause });
      }
      throw new CocNetworkError('CoC API request failed before receiving a response', { url, cause });
    } finally {
      signalState.dispose();
    }

    if (!response || typeof response.ok !== 'boolean') {
      throw new CocNetworkError('CoC API request did not return a valid Response', { url, code: 'NETWORK_ERROR' });
    }

    if (!response.ok) {
      throw await createApiError(response, url);
    }
    return response;
  }
}
