/**
 * The `claude.baseUrl` setting: where Claude Code sends its API requests.
 * Empty leaves the CLI's environment untouched.
 */

let claudeBaseUrl = '';

export function setClaudeBaseUrl(url: string | undefined): void {
    claudeBaseUrl = url?.trim() ?? '';
}

export function getClaudeBaseUrl(): string {
    return claudeBaseUrl;
}

/**
 * This process's environment pointed at the configured proxy, with the chat's
 * own variables on top. A chat that names its own ANTHROPIC_BASE_URL keeps it.
 *
 * Claude Code sends the user's claude.ai sign-in to whatever ANTHROPIC_BASE_URL
 * names. That is right for a proxy on this machine, but the sign-in must not
 * reach another one, so a remote proxy gets a placeholder token instead.
 */
export function claudeProcessEnv(chatEnv: Record<string, string | undefined> = {}): Record<string, string | undefined> {
    const env = { ...process.env, ...chatEnv };
    if (!claudeBaseUrl || chatEnv.ANTHROPIC_BASE_URL) return env;
    env.ANTHROPIC_BASE_URL = claudeBaseUrl;
    if (!isThisMachine(claudeBaseUrl) && !env.ANTHROPIC_AUTH_TOKEN && !env.ANTHROPIC_API_KEY) {
        env.ANTHROPIC_AUTH_TOKEN = 'coc';
    }
    return env;
}

function isThisMachine(url: string): boolean {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);
}
