import type { PrAutoFixSource, TurnSource } from '@plusplusoneplusplus/forge';
import { readAutomationSource, readPrAutoFix } from '@plusplusoneplusplus/coc-native';

/** A well-formed PR auto-fix marker, or undefined. Unknown fields are dropped. */
export const readPrAutoFixSource = (value: unknown) => readPrAutoFix<PrAutoFixSource>(value);

/** Project only trusted automation attribution from queued or buffered context. */
export const readAutomationTurnSource = (context?: Record<string, unknown>) => readAutomationSource<TurnSource>(context);
