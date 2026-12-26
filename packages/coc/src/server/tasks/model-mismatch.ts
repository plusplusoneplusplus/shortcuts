const AGENTS: Record<string, string> = { claude: 'Claude', codex: 'Codex', copilot: 'Copilot' };

/** The refusal for a model somebody chose that the agent can't run. Same text as coc-server's. */
export function modelMismatchText(provider: string, model: string): string {
    const agent = AGENTS[provider] ?? 'Freehand';
    return `The model ${model.trim()} can't be used with ${agent}. Pick one of ${agent}'s models, or leave the model out.`;
}
