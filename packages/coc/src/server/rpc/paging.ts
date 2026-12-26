/**
 * Page tokens, page windows and update masks for the Connect services. The
 * rules come from coc-native's `coc-api-core` crate, which Verus proves:
 * a page token is empty or 1 to 15 digits (anything else is a bad token,
 * never read as 0), a window stays in the list and its next token always
 * moves forward, and a mask is accepted only when it names fields and every
 * one of them is updatable.
 */
export { continuePage, pageSize } from '@plusplusoneplusplus/coc-native';
