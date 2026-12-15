/**
 * Advisory check for "the provider ran out of quota" failures. Used only to
 * highlight the restart action and pre-select another provider — never to
 * gate it — so a missed pattern just falls back to the same-provider default.
 * The patterns live in coc-client so the server's usage-limit auto-retry
 * agrees with this highlight.
 */
export { isUsageLimitError as isQuotaFailure } from '@plusplusoneplusplus/coc-shared/coc';
