/**
 * Where the built dashboard (packages/coc-dashboard) assets live.
 *
 * In the monorepo the assets come straight from the dashboard package's dist/
 * (for both src/ and dist/ runs). The published coc package has no sibling
 * dashboard package and uses the copy at `spa/client/dist` next to this file
 * (`npm run build:copy-client`).
 */

import * as fs from 'fs';
import * as path from 'path';

const bundledDir = path.join(__dirname, 'client', 'dist');
const workspaceDir = path.resolve(__dirname, '..', '..', '..', '..', 'coc-dashboard', 'dist');

export const DASHBOARD_DIST_DIR = fs.existsSync(path.join(workspaceDir, 'bundle.js')) ? workspaceDir : bundledDir;
