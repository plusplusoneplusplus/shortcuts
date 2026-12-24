/**
 * The process of a second CoC server (`secondary-server.ts`), on the data
 * folder it is given. It says where it listens, runs the test's calls to its
 * store, and closes when the test disconnects or ends.
 */
const path = require('path');
const { SqliteProcessStore } = require('@plusplusoneplusplus/forge');
const { createMockSDKService } = require('../../../dist/agents/testing');
const { prepareChatDatabase } = require('../../../dist/server/front');
const { createExecutionServer } = require('../../../dist/server/index');

const dataDir = process.argv[2];

async function main() {
    // With a coc-server in front, that one opens the chat database first.
    if (process.env.COC_FRONT_SECRET) {await prepareChatDatabase(dataDir);}
    const store = new SqliteProcessStore({ dbPath: path.join(dataDir, 'processes.db') });
    const server = await createExecutionServer({
        store,
        port: 0,
        host: '127.0.0.1',
        dataDir,
        aiService: createMockSDKService().service,
        configPath: path.join(dataDir, 'config.yaml'),
    });
    process.on('message', async ({ id, method, args }) => {
        try {
            process.send({ id, value: await store[method](...args) });
        } catch (error) {
            process.send({ id, error: String(error) });
        }
    });
    process.once('disconnect', async () => {
        await server.close();
        process.exit(0);
    });
    process.send({ url: server.url });
}

main().catch(error => {
    console.error(error);
    process.exit(1);
});
