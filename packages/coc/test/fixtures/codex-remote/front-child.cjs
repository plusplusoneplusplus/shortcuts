// A stand-in for `coc serve` behind coc-server in the Codex turn parity test.
// Invoked as `node front-child.cjs serve -p <port> -H <host> --no-open`: it
// answers /api/health, names its port to the front, and writes the front's
// internal channel (port and secret) to FRONT_INFO_FILE, so the test process
// can call the channel as the Node server does. With FRONT_NODE_PORT the front
// is told that port instead, where the test process itself answers as Node.
'use strict';
const fs = require('fs');
const http = require('http');

const args = process.argv.slice(2);
const flag = name => {
    const i = args.indexOf(name);
    return i === -1 ? undefined : args[i + 1];
};
process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));

const server = http.createServer((req, res) => {
    res.writeHead(req.url === '/api/health' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'ok' }));
});
server.listen(Number(flag('-p')), flag('-H'), () => {
    const port = process.env.COC_FRONT_INTERNAL_PORT;
    const secret = process.env.COC_FRONT_SECRET;
    http.request({
        host: '127.0.0.1', port, method: 'POST', path: '/__coc_internal/v1/listening',
        headers: { 'x-coc-front': secret },
    }, res => {
        res.resume();
        fs.writeFileSync(process.env.FRONT_INFO_FILE, JSON.stringify({ port: Number(port), secret }));
    }).end(JSON.stringify({ port: Number(process.env.FRONT_NODE_PORT) || server.address().port }));
});
