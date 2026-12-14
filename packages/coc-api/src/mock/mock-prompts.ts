/**
 * Mock built-in prompts for the mock server's ExtensionService
 * (EXTENSION_KIND_PROMPT): read-only, like the real server.
 */
import { clone, create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { ExtensionKind, ExtensionSchema, PromptSchema, type Extension } from '../gen/coc/v1/extension_pb';

export const isPromptId = (id: string) => id.startsWith('prompt:');

export function defaultMockPrompts(): Extension[] {
    const prompt = (id: string, name: string, group: string, text: string) => create(ExtensionSchema, {
        id: `prompt:${id}`, kind: ExtensionKind.PROMPT, name, description: `${name} (mock)`, installed: true, supported: true, enabled: true,
        prompt: create(PromptSchema, { group, source: 'mock', text }),
    });
    return [
        prompt('read-only-mode', 'Read-only Mode', 'Pipeline', 'Do not edit files in this turn.'),
        prompt('task-creation', 'Task Creation', 'Pipeline', "Can you draft a plan given user's ask: ${description}"),
        prompt('follow-up-suggestions', 'Follow-up Suggestions', 'UI', 'Suggest up to three follow-ups.'),
    ];
}

export interface MockPromptExtensions {
    list(): Extension[];
    get(id: string): Extension;
}

export function createMockPrompts(prompts: Extension[] = defaultMockPrompts()): MockPromptExtensions {
    return {
        list: () => prompts.map(x => clone(ExtensionSchema, x)),
        get(id) {
            const found = prompts.find(x => x.id === id);
            if (!found) {throw new ConnectError(`prompt '${id.slice('prompt:'.length)}' not found`, Code.NotFound);}
            return clone(ExtensionSchema, found);
        },
    };
}
