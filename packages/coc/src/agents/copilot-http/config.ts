import { CopilotDirectError } from './errors';

// The built-in model bindings live in coc-native (`copilotHttpDefaultBindings`).
export function validateTransport(value: unknown): asserts value is 'sdk' | 'direct' {
    if (value !== 'sdk' && value !== 'direct') throw new CopilotDirectError('DIRECT_CONFIG_INVALID', 'Copilot transform transport must be sdk or direct.');
}
