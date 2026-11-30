import { joinSession, createCanvas } from '@github/copilot-sdk/extension';

const session = await joinSession({
    canvases: [createCanvas({
        id: 'native-tools', displayName: 'Native tools', description: 'Standard SDK tool calls',
        open: async () => ({ title: 'Native tools' }),
        actions: [
            { name: 'metadata', handler: () => session.rpc.tools.getCurrentMetadata() },
            { name: 'initialize', handler: () => session.rpc.tools.initializeAndValidate() },
            { name: 'servers', handler: () => session.rpc.mcp.list() },
            { name: 'execute', handler: ctx => session.rpc.tools.execute(ctx.input) },
            { name: 'wrong-session', handler: () => session.connection.sendRequest('session.tools.execute', {
                sessionId: 'another-owner', name: 'alpha-echo', arguments: {},
            }) },
        ],
    })],
});
