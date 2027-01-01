const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const { mock } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const user = 'tester';
const customMusicDir = '/server/data/custom';
global.lx = { config: { users: [{ name: user, enableCustomMusicDir: true, customMusicDir }],
    'user.enableCustomMusicDir': true, serverCacheLocation: 'data' },
    dataPath: '/server/data', userPath: '/server/data/users' };
fs.mkdirSync(global.lx.userPath, { recursive: true });
const cache = require('./server/server/music/fileCache');
const sync = require('./server/server/task/syncDownloadTask');

async function main() {
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=10', '/tmp/retry.flac']);
    const audio = fs.readFileSync('/tmp/retry.flac');
    let mode, requests = 0;
    const server = http.createServer((req, res) => {
        requests++;
        res.writeHead(200, { 'Content-Length': audio.length, 'Content-Type': 'audio/flac', Connection: 'close' });
        if (mode === 'stall') res.write(audio.subarray(0, 1024));
        else res.end(mode === 'disconnect' ? audio.subarray(0, 1024) : audio);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port + '/track';
    sync.setSongResolver(async () => ({ url, quality: 'flac' }));
    for (const storageLocation of ['data', 'custom']) {
        sync.saveSyncDownloadData(user, { storageLocation, downloadLyric: false, embedLyric: false });
        const song = { source: 'wy', id: 'wy_' + storageLocation, songmid: storageLocation,
            name: storageLocation, singer: 'Test', interval: '00:10', track: 1, year: 2026 };
        const parent = new AbortController();
        const download = () => sync.downloadSongToSubPath(song, 'flac', user, 'list', parent.signal);
        requests = 0;
        mode = 'disconnect';
        const interrupted = await download();
        assert.match(interrupted.message, /下载中断|incomplete/);
        assert.equal(cache.getDownloadConcurrencyStats().active, 0);

        mode = 'stall';
        mock.timers.enable({ apis: ['setTimeout'] });
        const pending = download();
        const key = cache.getProgressKey(song.id + '_flac', user);
        while (cache.cacheProgress.get(key)?.received !== 1024) await delay(5);
        mock.timers.tick(120000);
        assert.match((await pending).message, /下载歌曲超时 \(120s\)/);
        mock.timers.tick(100);
        mock.timers.reset();
        assert.equal(parent.signal.aborted, false);
        assert.equal(cache.getDownloadConcurrencyStats().active, 0);

        const root = storageLocation === 'custom' ? customMusicDir + '/list' : cache.getCacheDir(user, true);
        const audioFiles = () => fs.readdirSync(root, { recursive: true }).filter(name => /\.(tmp|flac)$/.test(name));
        for (let i = 0; i < 100 && audioFiles().length; i++) await delay(10);
        assert.deepEqual(audioFiles(), []);

        mode = 'complete';
        assert.equal(await download(), 'ok');
        assert.equal(requests, 3);
        assert.equal(audioFiles().length, 1);
        assert.match(audioFiles()[0], /\.flac$/);
    }
    console.log('Interrupted and timed out downloads release their slot and retry on both storage paths');
}
setTimeout(() => { throw new Error('Download stuck: ' + JSON.stringify(cache.getDownloadConcurrencyStats())); }, 15000);
main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
