/**
 * COC_E2E_OWNERS=all runs the browser tests against a server whose every store
 * and service is in coc-server: each fixture server gets its own coc-server in
 * front of it, and the page talks to that one. The server itself stays in the
 * test process, where the tests reach its mock AI, so chat turns stay with Node.
 * The switches are the whole process's, so a test that starts a second server
 * in it (`secondary-server.ts`) can't run this way and fails.
 */
import { everythingInRust } from '../../helpers/rust-switches';
import { findCocServerBinary, spawnFrontBesideStandIn, type FrontProcess } from '../../helpers/stand-in-front';

const { prepareChatDatabase } = require('../../../dist/server/front');

export const EVERYTHING_IN_RUST = process.env.COC_E2E_OWNERS === 'all';

/**
 * Start a coc-server for the server this process starts next on `dataDir`.
 * Answers it, or undefined when the tests run without one.
 */
export async function startE2EFront(dataDir: string): Promise<FrontProcess | undefined> {
    if (!EVERYTHING_IN_RUST) {return undefined;}
    const binary = findCocServerBinary();
    if (!binary) {throw new Error('COC_E2E_OWNERS=all needs coc-server: npm run build:native:core -w packages/coc-native');}
    const owners = everythingInRust(false);
    const front = await spawnFrontBesideStandIn(binary, owners);
    const { hostname, port } = new URL(front.url);
    // What coc-server gives its Node child; the server takes them out of the environment again.
    Object.assign(process.env, owners, {
        COC_FRONT_SECRET: front.secret,
        COC_FRONT_INTERNAL_PORT: String(front.port),
        COC_FRONT_HOST: hostname,
        COC_FRONT_PORT: port,
    });
    try {
        await prepareChatDatabase(dataDir);
    } catch (error) {
        await front.close();
        throw new Error(`coc-server could not open the chat database: ${error}\n${front.log()}`);
    }
    return front;
}
