import { chatImageIdsBlock } from '@plusplusoneplusplus/coc-native';

/** The id an agent is told for one of the user's images. */
export const chatImageId = (dataUrl: string): string => /img_[0-9a-f]{10}/.exec(chatImageIdsBlock([dataUrl]))![0];
