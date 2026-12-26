/** A coc-server for tests of code that hands it work, such as tool scripts. */
import { afterAll, beforeAll } from 'vitest';
import { startFrontBesideStandIn, type StandInFront } from '../conformance/targets';

/** This process runs behind a coc-server during the tests of the current file or `describe`. */
export function behindCocServer(): void {
    let front: StandInFront;
    beforeAll(async () => {
        front = await startFrontBesideStandIn({});
        front.connect();
    }, 30_000);
    afterAll(() => front.close());
}
