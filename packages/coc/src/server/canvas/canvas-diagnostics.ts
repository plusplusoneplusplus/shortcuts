/**
 * A corrupt descriptor, artifact, snapshot, or comments file used to be
 * swallowed by a bare `catch {}`, so a canvas simply vanished or lost its
 * history with nothing to look at afterwards. The store (coc-native) reports
 * every such skip, and this logs it.
 *
 * What is logged is deliberately narrow: workspace id, canvas id, the ROLE of
 * the file, its bare name, and the error's class/`errno` code. Never the file
 * contents (canvas text is user data) and never an absolute path (it leaks the
 * local filesystem layout into logs that get shipped around). An ordinary
 * "file is not there" never reaches here.
 */

import type { CanvasCorruptionReport } from '@plusplusoneplusplus/coc-native';
import { getServerLogger } from '../logging/server-logger';

/** Log one skipped canvas file. Best-effort and never throws. */
export function logCanvasCorruption(report: CanvasCorruptionReport): void {
    try {
        getServerLogger().warn(
            {
                component: 'canvas-store',
                workspaceId: report.workspaceId,
                ...(report.canvasId ? { canvasId: report.canvasId } : {}),
                role: report.role,
                ...(report.file ? { file: report.file } : {}),
                errorClass: report.errorClass,
                ...(report.errorCode ? { errorCode: report.errorCode } : {}),
            },
            'Skipped unreadable canvas file',
        );
    } catch {
        // Logging must never break persistence
    }
}
