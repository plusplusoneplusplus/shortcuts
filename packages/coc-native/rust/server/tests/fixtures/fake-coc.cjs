// A stand-in for `coc serve` in coc-server's lifecycle tests. Invoked as
// `node fake-coc.cjs serve -p <port> -H <host> --no-open [test flags...]`.
//   --health-delay-ms <n>  answer /api/health with 503 for the first n ms
//   --secret <s>           name its port to the front with another secret
//   --open-chats <dir>     ask the front to open the chat database there; exits
//                          with 1 when it refuses
//   --exit-now <code>      exit at once with <code>
//   --stdin-commands       read stdin lines: `exit <n>` exits with <n>; the end
//                          of stdin exits with 45
// GET /api/argv answers the arguments, the forwarded headers and the front's
// environment (COC_FRONT_*); GET /api/exit?code=<n> exits with <n>.
// GET /api/internal?path=<p>&auth=good|bad|none POSTs `{"from":"child"}` to the
// front's internal channel (COC_FRONT_INTERNAL_PORT) with the right, a wrong
// or no X-Coc-Front secret and answers the channel's status and body.
// SIGTERM and SIGINT exit with 40 + 3 / 40 + 2, so tests see they arrived.
'use strict';
// First thing, so a signal sent while Node is still loading this file
// still exits with these codes.
process.on('SIGTERM', () => process.exit(43));
process.on('SIGINT', () => process.exit(42));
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

const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/api/health') {
        const ok = Date.now() - started >= healthDelay;
        res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ status: ok ? 'ok' : 'starting' }));
    } else if (url.pathname === '/api/argv') {
        res.writeHead(200, { 'content-type': 'application/json' });
        const secret = process.env.COC_FRONT_SECRET ?? '';
        res.end(JSON.stringify({
            args, pid: process.pid, host: req.headers.host, forwardedFor: req.headers['x-forwarded-for'],
            front: {
                secretLength: secret.length,
                marked: secret !== '' && req.headers['x-coc-front'] === secret,
                host: process.env.COC_FRONT_HOST, port: process.env.COC_FRONT_PORT,
                internalPort: process.env.COC_FRONT_INTERNAL_PORT,
                serveLoop: process.env.COC_SERVE_LOOP_PID_VIA_FRONT,
            },
        }));
    } else if (url.pathname === '/api/internal') {
        const secret = process.env.COC_FRONT_SECRET ?? '';
        const auth = url.searchParams.get('auth');
        const headers = { 'content-type': 'application/json' };
        if (auth === 'good') {headers['x-coc-front'] = secret;}
        if (auth === 'bad') {headers['x-coc-front'] = 'f'.repeat(secret.length);}
        const call = http.request({
            host: '127.0.0.1', port: Number(process.env.COC_FRONT_INTERNAL_PORT), method: 'POST',
            path: url.searchParams.get('path'), headers,
        }, answer => {
            let body = '';
            answer.setEncoding('utf8');
            answer.on('data', chunk => { body += chunk; });
            answer.on('end', () => {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ status: answer.statusCode, version: answer.headers['x-coc-internal-version'], body }));
            });
        });
        call.on('error', error => {
            res.writeHead(502);
            res.end(String(error));
        });
        call.end(JSON.stringify({ from: 'child' }));
    } else if (url.pathname === '/api/exit') {
        res.end('bye');
        setTimeout(() => process.exit(Number(url.searchParams.get('code'))), 50);
    } else {
        res.writeHead(404);
        res.end();
    }
});
if (flag('--open-chats') !== undefined) {
    http.request({
        host: '127.0.0.1', port: process.env.COC_FRONT_INTERNAL_PORT, method: 'POST', path: '/__coc_internal/v1/store/sqlite/open',
        headers: { 'x-coc-front': process.env.COC_FRONT_SECRET },
    }, answer => {
        if (answer.statusCode !== 200) {process.exit(1);}
        answer.resume();
    }).end(JSON.stringify({ dataDir: flag('--open-chats') }));
}
server.listen(Number(flag('-p')), flag('-H'), () => {
    // Tell the front which port this server got, as coc's front.ts does.
    http.request({
        host: '127.0.0.1', port: process.env.COC_FRONT_INTERNAL_PORT, method: 'POST', path: '/__coc_internal/v1/listening',
        headers: { 'x-coc-front': flag('--secret') ?? process.env.COC_FRONT_SECRET },
    }).end(JSON.stringify({ port: server.address().port }));
});
