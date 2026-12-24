/**
 * COC_E2E_OWNERS=all runs the browser tests against a server whose every store
 * and service is in coc-server: each fixture server gets its own coc-server in
 * front of it, and the page talks to that one. The server itself stays in the
 * test process, where the tests reach its mock AI, so chat turns stay with Node.
 * The switches are the whole process's, so a second server gets a process of
 * its own (`secondary-server.ts`).
 */
import { everythingInRust } from '../../helpers/rust-switches';
import { findCocServerBinary, spawnFrontBesideStandIn, type FrontProcess } from '../../helpers/stand-in-front';

const { prepareChatDatabase } = require('../../../dist/server/front');

export const EVERYTHING_IN_RUST = process.env.COC_E2E_OWNERS === 'all';

/**
 * Start a coc-server, for a server whose process gets `env`: the switches, and
 * what coc-server gives its Node child. Undefined when the tests run without one.
 */
export async function spawnE2EFront(): Promise<{ front: FrontProcess; env: Record<string, string> } | undefined> {
    if (!EVERYTHING_IN_RUST) {return undefined;}
    const binary = findCocServerBinary();
    if (!binary) {throw new Error('COC_E2E_OWNERS=all needs coc-server: npm run build:native:core -w packages/coc-native');}
    const owners = everythingInRust(false);
    const front = await spawnFrontBesideStandIn(binary, owners);
    const { hostname, port } = new URL(front.url);
    return { front, env: {
        ...owners,
        COC_FRONT_SECRET: front.secret,
        COC_FRONT_INTERNAL_PORT: String(front.port),
        COC_FRONT_HOST: hostname,
        COC_FRONT_PORT: port,
    } };
}

/**
 * Start a coc-server for the server this process starts next on `dataDir`.
 * Answers it, or undefined when the tests run without one.
 */
export async function startE2EFront(dataDir: string): Promise<FrontProcess | undefined> {
    const started = await spawnE2EFront();
    if (!started) {return undefined;}
    const { front, env } = started;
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
