/** Whether a proxy for an agent's requests (`claude.baseUrl`, `codex.baseUrl`) answers at its `/health` address. */

export interface ProxyProblem {
    /** False when nothing answered, true when something else did. */
    answered: boolean;
    /** For the user. */
    message: string;
}

/** What is wrong with the proxy at `baseUrl`, or undefined when it answers. Sends no credential. */
export async function proxyProblem(baseUrl: string): Promise<ProxyProblem | undefined> {
    let response: Response;
    try {
        response = await fetch(`${baseUrl.replace(/\/+$/, '')}/health`, { redirect: 'manual', signal: AbortSignal.timeout(5_000) });
    } catch {
        return { answered: false, message: `Nothing answered at ${baseUrl}. Check that the proxy is running.` };
    }
    await response.body?.cancel();
    if (response.ok) return undefined;
    return { answered: true, message: `${baseUrl} answered with HTTP ${response.status}, so it may not be a proxy.` };
}
