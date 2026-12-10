const path = require('path');
const { getDefaultConfig } = require('expo/metro-config');
const { withNativeWind } = require('nativewind/metro');

// coc-client is consumed from its TypeScript source in the sibling package,
// so the app always matches the dashboard's API layer without a build step.
const cocClientSrc = path.resolve(__dirname, '../coc-client/src');
// Dashboard modules the app imports directly until they move to a shared package.
const sharedDashboardDir = path.resolve(__dirname, '../coc/src/server/spa/client/react/features/chat/conversation');

const config = getDefaultConfig(__dirname);
config.watchFolders = [...(config.watchFolders ?? []), cocClientSrc, sharedDashboardDir];
const defaultResolve = config.resolver.resolveRequest;
config.resolver.resolveRequest = (context, moduleName, platform) => {
  if (moduleName === '@plusplusoneplusplus/coc-client') {
    return { type: 'sourceFile', filePath: path.join(cocClientSrc, 'index.ts') };
  }
  return (defaultResolve ?? context.resolveRequest)(context, moduleName, platform);
};

module.exports = withNativeWind(config, { input: './global.css' });
