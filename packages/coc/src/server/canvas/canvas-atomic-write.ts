/**
 * Single-file atomic writes (temp file + rename), in coc-native. The canvas
 * store's own staged commits live there too.
 */

export { writeCanvasFileAtomic as writeFileAtomic } from '@plusplusoneplusplus/coc-native';
