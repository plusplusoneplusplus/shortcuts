/**
 * The browser tests with a Node server (COC_E2E_WITHOUT_NODE=0): each fixture server gets its own
 * coc-server in front of it, which owns what it owns by default, and the page
 * talks to that one. COC_E2E_OWNERS=all gives it every store and service. The server itself stays in the
 * test process, where the tests reach its mock AI, so chat turns stay with Node.
 * The switches are the whole process's, so a second server gets a process of
 * its own (`secondary-server.ts`).
 */
import { defaultsInRust, everythingInRust, turnsInNode } from '../../helpers/rust-switches';
import { findCocServerBinary, spawnFrontBesideStandIn, type FrontProcess } from '../../helpers/stand-in-front';

const { prepareChatDatabase } = require('../../../dist/server/front');

/**
 * Start a coc-server, for a server whose process gets `env`: the switches, and
 * what coc-server gives its Node child. `extra` is for coc-server alone.
 */
export async function spawnE2EFront(extra: Record<string, string> = {}): Promise<{ front: FrontProcess; env: Record<string, string> }> {
    const binary = findCocServerBinary();
    if (!binary) {throw new Error('The browser tests need coc-server: npm run build:native:core -w packages/coc-native');}
    const owners = { ...(process.env.COC_E2E_OWNERS === 'all' ? everythingInRust(false) : defaultsInRust()), ...turnsInNode() };
    const front = await spawnFrontBesideStandIn(binary, { ...owners, ...extra });
    const { hostname, port } = new URL(front.url);
    return { front, env: {
        ...owners,
        COC_FRONT_SECRET: front.secret,
        COC_FRONT_INTERNAL_PORT: String(front.port),
        COC_FRONT_HOST: hostname,
        COC_FRONT_PORT: port,
    } };
}

/** Start a coc-server for the server this process starts next on `dataDir`. */
export async function startE2EFront(dataDir: string, extra: Record<string, string> = {}): Promise<FrontProcess> {
    const { front, env } = await spawnE2EFront(extra);
    // The server takes them out of the environment again.
    Object.assign(process.env, env);
    try {
        await prepareChatDatabase(dataDir);
    } catch (error) {
        await front.close();
        throw new Error(`coc-server could not open the chat database: ${error}\n${front.log()}`);
    }
    return front;
}
