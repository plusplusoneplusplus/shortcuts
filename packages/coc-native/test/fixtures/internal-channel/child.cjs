// A stand-in for `coc serve` behind coc-server in internal-channel.test.ts:
// `node child.cjs serve -p <port> -H <host> --no-open`. Answers /api/health,
// GET /front with the front's internal-channel settings it was started with
// (test only: the real server keeps the secret to itself), and GET /exit,
// which exits so coc-server exits too.
'use strict';
const http = require('http');

const args = process.argv.slice(2);
const flag = name => args[args.indexOf(name) + 1];
const server = http.createServer((req, res) => {
    if (req.url === '/api/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"status":"ok"}');
    } else if (req.url === '/api/front') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
            pid: process.pid,
            secret: process.env.COC_FRONT_SECRET,
            internalPort: Number(process.env.COC_FRONT_INTERNAL_PORT),
        }));
    } else if (req.url === '/api/exit') {
        res.end('bye');
        setTimeout(() => process.exit(0), 50);
    } else {
        res.writeHead(404);
        res.end();
    }
});
server.listen(Number(flag('-p')), flag('-H'), () => {
    // Tell the front which port this server got, as coc's front.ts does.
    http.request({
        host: '127.0.0.1', port: process.env.COC_FRONT_INTERNAL_PORT, method: 'POST', path: '/__coc_internal/v1/listening',
        headers: { 'x-coc-front': process.env.COC_FRONT_SECRET },
    }).end(JSON.stringify({ port: server.address().port }));
});
