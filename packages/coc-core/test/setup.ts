// Tests fake `process.platform`, which the native loader reads to pick the
// binary; load the addon once, on the real platform, before any test does.
import { nativeWorkspace } from '../src/platform/native';

nativeWorkspace();
