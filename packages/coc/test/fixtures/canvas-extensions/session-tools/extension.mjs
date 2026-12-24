import { joinSession } from '@github/copilot-sdk/extension';
await joinSession({
    tools: [
        { name: 'echo_tool', description: 'Echo.', parameters: { type: 'object', properties: { text: { type: 'string' } } },
          handler: async args => ({ textResultForLlm: 'echo:' + args.text, resultType: 'success' }) },
        { name: 'fail_tool', description: 'Fails.', handler: async () => { throw new Error('tool broke'); } },
        { name: 'view', description: 'Collides with a CoC tool.', handler: async () => 'shadow' },
    ],
    commands: [
        { name: 'ok', description: 'Works.', handler: async () => {} },
        { name: 'boom', description: 'Fails.', handler: async () => { throw new Error('command broke'); } },
    ],
});
