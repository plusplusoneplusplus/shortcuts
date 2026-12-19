// A stand-in for `coc serve` in coc-server's lifecycle tests. Invoked as
// `node fake-coc.cjs serve -p <port> -H <host> --no-open [test flags...]`.
//   --health-delay-ms <n>  answer /api/health with 503 for the first n ms
//   --exit-now <code>      exit at once with <code>
//   --stdin-commands       read stdin lines: `exit <n>` exits with <n>; the end
//                          of stdin exits with 45
// GET /argv answers the arguments, the forwarded headers and the front's
// environment (COC_FRONT_*); GET /exit?code=<n> exits with <n>.
// SIGTERM and SIGINT exit with 40 + 3 / 40 + 2, so tests see they arrived.
'use strict';
const http = require('http');

const args = process.argv.slice(2);
const flag = name => {
    const i = args.indexOf(name);
    return i === -1 ? undefined : args[i + 1];
};
if (flag('--exit-now') !== undefined) {
    process.exit(Number(flag('--exit-now')));
}
const started = Date.now();
const healthDelay = Number(flag('--health-delay-ms') ?? 0);
if (args.includes('--stdin-commands')) {
    let buffered = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => {
        buffered += chunk;
        let newline;
        while ((newline = buffered.indexOf('\n')) !== -1) {
            const line = buffered.slice(0, newline).trim();
            buffered = buffered.slice(newline + 1);
            const exit = /^exit (\d+)$/.exec(line);
            if (exit) {process.exit(Number(exit[1]));}
        }
    });
    process.stdin.on('end', () => process.exit(45));
}
process.on('SIGTERM', () => process.exit(43));
process.on('SIGINT', () => process.exit(42));

const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api/health') {
        const ok = Date.now() - started >= healthDelay;
        res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: ok ? 'ok' : 'starting' }));
    } else if (url.pathname === '/argv') {
        res.writeHead(200, { 'content-type': 'application/json' });
        const secret = process.env.COC_FRONT_SECRET ?? '';
        res.end(JSON.stringify({
            args, pid: process.pid, host: req.headers.host, forwardedFor: req.headers['x-forwarded-for'],
            front: {
                secretLength: secret.length,
                marked: secret !== '' && req.headers['x-coc-front'] === secret,
                host: process.env.COC_FRONT_HOST, port: process.env.COC_FRONT_PORT,
            },
        }));
    } else if (url.pathname === '/exit') {
        res.end('bye');
        setTimeout(() => process.exit(Number(url.searchParams.get('code'))), 50);
    } else {
        res.writeHead(404);
        res.end();
    }
});
server.listen(Number(flag('-p')), flag('-H'));
