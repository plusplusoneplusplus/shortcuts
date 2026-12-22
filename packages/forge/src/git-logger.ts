import { getLogger } from '@plusplusoneplusplus/coc-core';
import { setGitServiceLogger } from '@plusplusoneplusplus/coc-native';

// The git services live in coc-native; their failures and warnings still
// reach the process logger, looked up per line so a later `setLogger` applies.
setGitServiceLogger((category, message, error, level) => {
    if (level === 'warn') getLogger().warn(category, message);
    else getLogger().error(category, message, error);
});
