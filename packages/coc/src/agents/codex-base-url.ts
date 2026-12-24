/**
 * The `codex.baseUrl` setting: the CoC Proxy that Codex sends its requests
 * through. Empty starts Codex as it is.
 */
import { proxyProblem } from './proxy-check';

let codexBaseUrl = '';

export function setCodexBaseUrl(url: string | undefined): void {
    codexBaseUrl = url?.trim() ?? '';
}

export function getCodexBaseUrl(): string {
    return codexBaseUrl;
}

/** What goes before Codex's own arguments: the proxy's address for Codex is `/codex`. */
export function codexProxyArgs(): string[] {
    return codexBaseUrl ? ['-c', `openai_base_url="${codexBaseUrl.replace(/\/+$/, '')}/codex"`] : [];
}

/**
 * Why the configured proxy can't take a request. Asked before every request,
 * because Codex waits for an address that doesn't answer without an end.
 */
export async function codexProxyError(): Promise<string | undefined> {
    return codexBaseUrl ? (await proxyProblem(codexBaseUrl))?.message : undefined;
}
