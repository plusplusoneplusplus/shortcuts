/**
 * Built-in prompts as read-only ExtensionService extensions ("prompt:<id>"):
 * the texts from admin/admin-prompt-catalog.ts.
 */

import { create } from '@bufbuild/protobuf';
import { Code, ConnectError } from '@connectrpc/connect';
import { ExtensionKind, ExtensionSchema, PromptSchema, type Extension } from '@plusplusoneplusplus/coc-api';
import { getBuiltInPrompts, type BuiltInPrompt } from '../admin/admin-prompt-catalog';

export const promptExtensionId = (id: string) => `prompt:${id}`;

export function promptExtension(p: BuiltInPrompt): Extension {
    return create(ExtensionSchema, {
        id: promptExtensionId(p.id),
        kind: ExtensionKind.PROMPT,
        name: p.title,
        description: p.description,
        installed: true,
        supported: true,
        enabled: true,
        prompt: create(PromptSchema, { group: p.group, source: p.source, text: p.text }),
    });
}

export function listPromptExtensions(): Extension[] {
    return Object.values(getBuiltInPrompts()).map(promptExtension);
}

export function getPromptExtension(id: string): Extension {
    const prompt = getBuiltInPrompts()[id];
    if (!prompt) {throw new ConnectError(`prompt '${id}' not found`, Code.NotFound);}
    return promptExtension(prompt);
}
