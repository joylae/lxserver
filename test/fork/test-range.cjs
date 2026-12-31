const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');

global.lx = { config: {}, dataPath: '/server/data', userPath: '/server/data/users' };
const { loadUserApi } = require('/server/server/server/sources/userApi.js');

const script = `
lx.on('request', ({info}) => new Promise((resolve, reject) => {
    lx.request(info.url, info.options, (err, res, body) => {
        if (err) return reject(new Error(err.message));
        JSON.stringify(body);
        resolve({
            status: res.statusCode, range: res.headers['content-range'],
            bytes: body.length, first: body[0], last: body[body.length - 1], ok: body.ok
        });
    });
}));
lx.send('inited', { sources: {} });`;

const size = 48 * 1024 * 1024;
const chunk = Buffer.alloc(16384, 127);
let completed = 0;
const server = http.createServer((req, res) => {
    if (req.url === '/json') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end('{"ok":true}');
    }
    if (req.url.startsWith('/redirect/')) {
        res.writeHead(302, { Location: req.url.slice('/redirect'.length) });
        return res.end();
    }
    res.setHeader('Content-Type', 'audio/flac');
    if (req.method === 'HEAD') {
        res.setHeader('Content-Length', size);
        return res.end();
    }
    if (req.url === '/partial') {
        res.writeHead(206, { 'Content-Range': 'bytes 0-2047/' + size });
        return res.end(chunk.subarray(0, 2048));
    }
    if (req.url === '/small') return res.end(chunk);
    if (req.url === '/full') res.setHeader('Content-Length', size);
    let sent = 0;
    function write() {
        while (!res.destroyed && sent < size) {
            sent += chunk.length;
            if (!res.write(chunk)) return res.once('drain', write);
        }
        if (sent === size) completed++;
        res.end();
    }
    write();
});

async function main() {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { apiInstance: api, error } = await loadUserApi({ script, ephemeral: true, id: 'test', owner: 'test' });
    assert.ok(api, error);
    const request = (path, options = {}) => api.callRequest('musicUrl', 'kw', {
        url: 'http://127.0.0.1:' + server.address().port + path, options
    });
    const probe = { method: 'GET', headers: { Range: 'bytes=0-2047' } };
    assert.equal((await request('/json')).ok, true);
    assert.equal((await request('/small')).bytes, chunk.length);
    const partial = await request('/partial', probe);
    assert.equal(partial.status, 206);
    assert.equal(partial.range, 'bytes 0-2047/' + size);
    assert.equal(partial.bytes, 2048);
    assert.equal((await request('/small', probe)).bytes, 2048, 'ignored Range');
    assert.equal((await request('/redirect/small', { method: 'HEAD' })).bytes, 0, 'HEAD redirect');
    assert.equal((await request('/small', { headers: { range: 'bytes=0-0' } })).bytes, 1);
    for (let i = 0; i < 12; i++) {
        const result = await request(i % 2 ? '/redirect/full' : '/chunked', probe);
        assert.equal(result.status, 200);
        assert.equal(result.bytes, 2048);
        assert.equal(result.first, 127);
        assert.equal(result.last, 127);
    }
    assert.equal(completed, 0, 'server sent the entire file');
    const peak = Math.ceil(process.resourceUsage().maxRSS / 1024);
    assert.ok(peak < 256, 'peak RSS ' + peak + ' MiB');
    console.log('12 × 48 MiB probes passed, peak RSS ' + peak + ' MiB');
    api.dispose();
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => {
    server.close();
    server.closeAllConnections();
});
