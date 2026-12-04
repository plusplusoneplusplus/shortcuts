/**
 * Recovers an answer left only in thinking before suggest_follow_ups.
 * Callers feed main-agent activity and normalize tool names before onToolUse.
 * Every tool boundary clears the candidate and visible-text state.
 */
export function createAnswerFallback() {
    let textSinceTool = false;
    let lastThinking = '';
    return {
        onText(): void {
            textSinceTool = true;
        },
        onThinking(thinking: string): void {
            if (thinking.trim()) lastThinking = thinking;
        },
        onToolUse(name: string): string | undefined {
            const recovered = !textSinceTool && name === 'suggest_follow_ups'
                ? lastThinking.trim() || undefined
                : undefined;
            textSinceTool = false;
            lastThinking = '';
            return recovered;
        },
    };
}
