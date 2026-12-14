import { create } from '@bufbuild/protobuf';
import { CommandKind, CommandSchema, type Command } from './gen/coc/v1/chat_pb';
import type { Extension } from './gen/coc/v1/extension_pb';

/** CoC's own slash commands; skills follow them in ListCommands. */
export function builtinCommands(): Command[] {
    return [
        create(CommandSchema, { name: 'compact', description: 'Compact the conversation to free context', argsHint: '[instructions]', kind: CommandKind.COMPACT, builtin: true }),
        create(CommandSchema, { name: 'model', description: 'Switch AI model', kind: CommandKind.MODEL, builtin: true }),
    ];
}

/** Built-in commands, then the enabled skills by name (a skill can't shadow a built-in). */
export function commandsFor(skills: Pick<Extension, 'name' | 'description' | 'enabled'>[]): Command[] {
    const builtins = builtinCommands();
    const taken = new Set(builtins.map(c => c.name));
    const fromSkills = skills
        .filter(s => s.enabled && !taken.has(s.name))
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(s => create(CommandSchema, { name: s.name, description: s.description, kind: CommandKind.SKILL }));
    return [...builtins, ...fromSkills];
}
