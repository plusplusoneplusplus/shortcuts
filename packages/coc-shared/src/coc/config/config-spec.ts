/** Browser validators for the Rust-generated config registry. */
import { validateChatStylePromptOverrides } from '../chat-style-prompts';
export { CONFIG_SPEC, DEFAULT_BUNDLED_SKILLS } from './generated-config-spec';
const VALID_CONCRETE_PROVIDER_VALUES = ['copilot', 'codex', 'claude', 'freehand'] as const;
function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isConcreteProvider(value: unknown): boolean {
    return typeof value === 'string' && (VALID_CONCRETE_PROVIDER_VALUES as readonly string[]).includes(value);
}

function validatePercent(value: unknown, key: string): string | undefined {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100
        ? undefined
        : `${key} must be an integer between 0 and 100`;
}

function validateAutoProviderRouting(value: unknown): string | undefined {
    if (!isObject(value)) {
        return 'agentProviderRouting.auto must be an object';
    }
    const rules = value.rules;
    if (rules !== undefined) {
        if (!Array.isArray(rules)) {
            return 'agentProviderRouting.auto.rules must be an array';
        }
        for (const [index, rule] of rules.entries()) {
            if (!isObject(rule)) {
                return `agentProviderRouting.auto.rules[${index}] must be an object`;
            }
            if (!isConcreteProvider(rule.provider)) {
                return `agentProviderRouting.auto.rules[${index}].provider must be one of: ${VALID_CONCRETE_PROVIDER_VALUES.join(', ')}`;
            }
            if (rule.enabled !== undefined && typeof rule.enabled !== 'boolean') {
                return `agentProviderRouting.auto.rules[${index}].enabled must be a boolean`;
            }
            if (rule.minimumRemainingPercent !== undefined) {
                const err = validatePercent(rule.minimumRemainingPercent, `agentProviderRouting.auto.rules[${index}].minimumRemainingPercent`);
                if (err) { return err; }
            }
            if (rule.weeklyGuard !== undefined) {
                if (!isObject(rule.weeklyGuard)) {
                    return `agentProviderRouting.auto.rules[${index}].weeklyGuard must be an object`;
                }
                if (rule.weeklyGuard.enabled !== undefined && typeof rule.weeklyGuard.enabled !== 'boolean') {
                    return `agentProviderRouting.auto.rules[${index}].weeklyGuard.enabled must be a boolean`;
                }
                if (rule.weeklyGuard.minimumRemainingPercent !== undefined) {
                    const err = validatePercent(rule.weeklyGuard.minimumRemainingPercent, `agentProviderRouting.auto.rules[${index}].weeklyGuard.minimumRemainingPercent`);
                    if (err) { return err; }
                }
            }
        }
    }
    if (value.fallbackProvider !== undefined && !isConcreteProvider(value.fallbackProvider)) {
        return `agentProviderRouting.auto.fallbackProvider must be one of: ${VALID_CONCRETE_PROVIDER_VALUES.join(', ')}`;
    }
    return undefined;
}

/** Empty, https anywhere, or http on this machine: requests carry a credential. */
const CLAUDE_BASE_URL = /^(?:https:\/\/[A-Za-z0-9.-]+(?::[0-9]{1,5})?(?:\/[A-Za-z0-9._~/-]*)?|http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]{1,5})?(?:\/[A-Za-z0-9._~/-]*)?)?$/;

export function customValidator(key: string): (value: unknown) => string | undefined {
    if (key === 'agentProviderRouting.auto') return validateAutoProviderRouting;
    if (key === 'serve.webSocketOrigins') return value => {
        const validOrigin = (origin: unknown) => {
            if (typeof origin !== 'string' || origin.includes('*') || origin.trim() !== origin) return false;
            const separator = origin.indexOf('://');
            const authority = separator < 0 ? '' : origin.slice(separator + 3);
            if (!authority || /[/?#@]/.test(authority)) return false;
            try {
                const url = new URL(origin);
                return (url.protocol === 'http:' || url.protocol === 'https:')
                    && Boolean(url.hostname) && !url.username && !url.password
                    && !url.search && !url.hash && url.pathname === '/';
            } catch { return false; }
        };
        return Array.isArray(value) && value.every(validOrigin)
            ? undefined
            : 'serve.webSocketOrigins must be a list of exact http(s) origins without paths, user info, or wildcards';
    };
    if (key === 'features.chatStylePrompts') return validateChatStylePromptOverrides;
    if (key === 'teamsReactionDelegation.dispatcherSkill') return value => typeof value === 'string' && value.length <= 256
        && (value === '' || /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(value)) ? undefined : 'Select one dispatcher skill by name, not a file path.';
    if (['teamsIc3OwnCommands.workspaceId','teamsRouting.workspaceId','teamsReactionDelegation.workspaceId'].includes(key))
        return value => typeof value === 'string' && value.length <= 256 && /^[a-zA-Z0-9_-]*$/.test(value)
            ? undefined : 'Select a local workspace ID registered on this server.';
    if (key === 'claude.baseUrl') return value => typeof value === 'string' && CLAUDE_BASE_URL.test(value)
        ? undefined : 'Enter an https:// address, or http:// for this computer (localhost or 127.0.0.1).';
    // Codex sends its OpenAI sign-in with every request, so only to this computer.
    if (key === 'codex.baseUrl') return value => typeof value === 'string' && CLAUDE_BASE_URL.test(value) && !value.startsWith('https:')
        ? undefined : 'Enter an http:// address on this computer (localhost or 127.0.0.1).';
    throw new Error(`Unknown custom config validator: ${key}`);
}
