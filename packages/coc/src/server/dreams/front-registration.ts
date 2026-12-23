/** What coc-server's dream cards (`rust/server/src/services/dream_cards.rs`) ask this process. */
import type { ResolvedCLIConfig } from '@plusplusoneplusplus/coc-shared/coc';
import type { FrontRegistration } from '../front-events';

export function dreamsFrontRegistration({ config }: { config: () => ResolvedCLIConfig }): FrontRegistration {
    return { queries: { 'dreams-enabled': async () => config().dreams?.enabled === true } };
}
