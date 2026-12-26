/** The canvas and artifact records of a data folder, for suites that seed or read them beside coc-server. */
import { CanvasRecordStore } from '@plusplusoneplusplus/coc-native';
import type { CanvasComment, CanvasDescriptor, CanvasEditor } from './canvas-types';

export type { CreateCanvasInput } from './canvas-types';

export class CanvasStore extends CanvasRecordStore<CanvasDescriptor, CanvasComment, CanvasEditor> {
    constructor(dataDir: string) {
        super(dataDir);
    }
}
