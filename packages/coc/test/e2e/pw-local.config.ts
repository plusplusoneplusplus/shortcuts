import base from './playwright.config';
export default { ...base, webServer: undefined, globalSetup: undefined, use: { ...(base as any).use, launchOptions: { executablePath: '/opt/pw-browsers/chromium' } } };
