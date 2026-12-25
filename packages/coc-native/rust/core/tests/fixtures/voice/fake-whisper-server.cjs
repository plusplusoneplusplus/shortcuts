// A whisper-server that logs its arguments and answers with what it was sent.
const http = require('http');
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_WHISPER_LOG || `${args[args.indexOf('-m') + 1]}.log`, JSON.stringify(args) + '\n');
const port = Number(args[args.indexOf('--port') + 1]);
http.createServer((req, res) => {
    if (req.method !== 'POST') { res.end('ok'); return; }
    let body = '';
    req.on('data', d => { body += d.toString('latin1'); });
    req.on('end', () => {
        const prompt = /name="prompt"\r\n\r\n([^\r]*)/.exec(body);
        const wav = body.includes('filename="clip.wav"') && body.includes('Content-Type: audio/wav');
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ text: ` heard ${prompt ? prompt[1] : 'nothing'} wav=${wav}\n (upbeat music)` }));
    });
}).listen(port, '127.0.0.1');
