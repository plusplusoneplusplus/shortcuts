/**
 * Excalidraw scene validation + normalization for the canvas write path, in
 * coc-native: skeleton elements the AI emits get Excalidraw's bookkeeping and
 * default style fields, without overwriting any field the author set. The
 * browser viewer still runs the full Excalidraw normalization at render time.
 */

export { normaliseExcalidrawScene, normaliseSceneElements, type ExcalidrawScene, type NormaliseSceneResult } from '@plusplusoneplusplus/coc-native';
