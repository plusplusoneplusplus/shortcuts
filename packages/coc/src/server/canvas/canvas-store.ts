/**
 * Every canvas record, wherever it is stored: coc-native's record store
 * (`CanvasRecordStore`), typed with coc's record shapes and logging the files
 * it skips through {@link logCanvasCorruption}.
 *
 * Static types (see `ARTIFACT_CANVAS_TYPES`) are Artifacts and live under
 * `artifacts/`; Kusto and extension records stay under `canvases/`. Callers
 * address a record by id alone: the store finds its root, and moves a static
 * record it still finds under `canvases/` (written before the split) into
 * `artifacts/` the first time it sees it, keeping its id, versions and
 * comments. Every mutation runs under a per-record lock shared with other
 * processes, and a revision commits as one staged unit.
 */

import { CanvasRecordStore } from '@plusplusoneplusplus/coc-native';
import { logCanvasCorruption } from './canvas-diagnostics';
import type { CanvasComment, CanvasDescriptor, CanvasEditor } from './canvas-types';

export {
    ARTIFACT_CANVAS_TYPES,
    isArtifactCanvasType,
    CANVAS_TYPES,
    IMAGE_ARTIFACT_MIME_TYPES,
    MAX_ARTIFACT_FILE_BYTES,
    MAX_CANVAS_VERSIONS,
    MAX_IMAGE_VERSIONS,
    normalizeCanvasLanguage,
    isValidCanvasId,
    generateCanvasId,
} from './canvas-types';
export type {
    CanvasEditor,
    CanvasType,
    CanvasDescriptor,
    CanvasRecord,
    CanvasEdit,
    CreateCanvasInput,
    UpdateCanvasInput,
    CanvasUpdateResult,
    CanvasVersionMeta,
    CanvasVersion,
    CanvasCommentStatus,
    CanvasComment,
} from './canvas-types';
export { hasEncodedPathEscape, isSafeCanvasFilePath, readVersionMeta } from '@plusplusoneplusplus/coc-native';

export class CanvasStore extends CanvasRecordStore<CanvasDescriptor, CanvasComment, CanvasEditor> {
    constructor(dataDir: string) {
        super(dataDir, { onCorruption: logCanvasCorruption });
    }
}
