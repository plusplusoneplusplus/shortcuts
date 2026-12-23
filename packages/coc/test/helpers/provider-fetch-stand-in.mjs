/**
 * For `NODE_OPTIONS=--import=<this file>`: sends the Node server's requests to
 * GitHub and Azure DevOps to the fakes that COC_TEST_GITHUB_API and
 * COC_TEST_ADO_API name, as coc-server does by itself.
 */
const fakes = {
    'api.github.com': process.env.COC_TEST_GITHUB_API,
    'dev.azure.com': process.env.COC_TEST_ADO_API,
    'app.vssps.visualstudio.com': process.env.COC_TEST_ADO_API,
};
const real = globalThis.fetch;
globalThis.fetch = (input, init) => {
    const url = new URL(String(input?.url ?? input));
    const fake = fakes[url.host];
    return fake ? real(fake + url.pathname + url.search, init) : real(input, init);
};
