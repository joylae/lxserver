const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const user = 'tester';
const cfg = {
    users: [{ name: user }], serverCacheLocation: 'data', 'subsonic.playCacheFirst': true,
    'subsonic.quality.priority': 'flac,320k,128k', 'subsonic.source.crossPlatform': true,
    'subsonic.cacheOnPlay': false
};
global.lx = { config: cfg, dataPath: '/server/data', userPath: '/server/data/users' };
fs.mkdirSync(global.lx.userPath, { recursive: true });
const api = require('./server/server/sources/userApi');
const { subsonicHandler: sub } = require('./server/server/integrations/subsonic');
const song = { id: 'kw_1', source: 'kw', songmid: '1', name: '测试歌曲', singer: '测试歌手', interval: '03:24' };
const clip = execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=5',
    '-b:a', '128k', '-f', 'mp3', 'pipe:1']);
const teaser = '/server/data/teaser.flac';
execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'anoisesrc=d=5:r=48000', '-sample_fmt', 's16', teaser]);
const noise = fs.readFileSync(teaser);
assert(noise.length > 240000);
const server = http.createServer((req, res) => {
    if (req.url === '/chunked') {
        res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Transfer-Encoding': 'chunked' });
        return res.end(clip);
    }
    const fixture = req.url === '/short.mp3' ? clip : req.url === '/short.flac' ? noise : null;
    const size = fixture?.length || 3264000;
    const range = req.headers.range;
    const n = range ? Math.min(size, Number(range.split('-')[1]) + 1) : size;
    res.writeHead(range ? 206 : 200, {
        'Content-Length': n, 'Content-Type': fixture === noise ? 'audio/flac' : 'audio/mpeg',
        ...(range ? { 'Content-Range': 'bytes 0-' + (n-1) + '/' + size } : {})
    });
    res.end(req.method === 'HEAD' ? undefined : fixture?.subarray(0, n) || Buffer.alloc(n));
});
async function main() {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const root = 'http://127.0.0.1:' + server.address().port;
    const source = name => ({ info: { name, owner: user }, callRequest: async () => root + '/' + name + '.mp3' });
    const resolve = track => api.selectCandidateMusicUrl([source('short'), source('full')], 'kw', track, '128k');
    const result = await resolve(song);
    assert.equal(result.url, root + '/full.mp3', 'five-second audio was offered for a 204-second song');
    assert.equal((await resolve({ ...song, interval: '00:05' })).url, root + '/short.mp3');
    for (const path of ['/short.mp3', '/short.flac', '/chunked']) {
        const probe = await api.probeReturnedMusicUrl(root + path, 'flac', 'test', { seconds: 204 });
        assert.equal(probe.ok, false);
        assert.match(probe.reason, /试听片段/);
    }
    const originalApi = api.callUserApiGetMusicUrl;
    api.callUserApiGetMusicUrl = (_, track) => resolve(track);
    const direct = await sub.resolveStreamUrl('kw', '1', song.id, song, '128k', 128, user);
    assert.equal(direct.url, root + '/full.mp3');
    api.callUserApiGetMusicUrl = originalApi;
    const loaded = await api.loadUserApi({
        id: 'test.js', name: 'quality-test', owner: user, enabled: true,
        script: `lx.on('request', ({ info }) => {
            if (info.type === '128k') return Promise.resolve('${root}/full.mp3');
            if (info.type === '320k') return Promise.resolve('${root}/short.mp3');
            return Promise.reject(new Error('未找到可播放链接：上游请求超时'));
        });
        lx.send('inited', { status: true, sources: { tx: { type: 'music', actions: ['musicUrl'], qualitys: ['flac', '320k', '128k'] } } });`
    });
    assert(loaded.success, loaded.error);
    const calls = [];
    const request = loaded.apiInstance.callRequest.bind(loaded.apiInstance);
    loaded.apiInstance.callRequest = (action, src, info) => {
        calls.push(info.type);
        return request(action, src, info);
    };
    cfg['subsonic.source.crossPlatform'] = false;
    const online = { ...song, source: 'tx', id: 'tx_2', songmid: '2' };
    const stream = (track, cachedQuality) => sub.resolveStreamUrl('tx', '2', 'tx_2', track, 'flac', 0, user, cachedQuality);
    const fallback = await stream(online);
    assert.equal(fallback.url, root + '/full.mp3');
    assert.equal(fallback.quality, '128k');
    assert.deepEqual(calls.splice(0), ['flac', '320k', '128k']);
    const basic = { ...online, meta: { qualitys: [{ type: '128k' }, { type: 'atmos' }, { type: 'master' }] } };
    assert.equal((await stream(basic)).quality, '128k');
    assert.deepEqual(calls.splice(0), ['128k']);
    await assert.rejects(stream(online, '320k'), /Could not resolve/);
    assert.deepEqual(calls.splice(0), ['flac']);
    cfg['subsonic.source.crossPlatform'] = true;
    song.interval = '00:30';
    const cache = require('./server/server/music/fileCache');
    const dir = cache.getCacheDir(user, false);
    const filename = 'fallback.mp3';
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=30', '-b:a', '128k', dir + '/' + filename]);
    const fallbackSize = fs.statSync(dir + '/' + filename).size;
    const item = { ...song, filename, quality: '128k', folder: 'cache', size: fallbackSize };
    fs.writeFileSync(dir + '/cache_index.json', JSON.stringify({ kw_1_128k: item }));
    sub.findMusicById = async () => ({ music: song });
    let upstream = { url: root + '/full.flac', quality: 'flac' };
    let attempts = 0;
    sub.resolveStreamUrl = async () => {
        ++attempts;
        if (!upstream) throw new Error('all sources failed');
        return upstream;
    };
    const original = cache.serveCacheFile;
    cache.serveCacheFile = (req, res, name) => res.end(name);
    const play = async params => {
        let url;
        const res = { setHeader() {}, writeHead(code, headers) { url = headers?.Location; }, end(value) { url ||= value; } };
        await sub.handleStream({ headers: {} }, res, user, new URLSearchParams({ id: song.id, ...params }), 'json', 'stream');
        return url;
    };
    assert.equal(await play({ maxBitRate: '128' }), filename);
    assert.equal(attempts, 0);
    cfg['subsonic.quality.priority'] = '128k,320k,flac';
    assert.equal(await play({}), filename);
    assert.equal(attempts, 0, 'already cached at the selected quality');
    cfg['subsonic.quality.priority'] = 'flac,320k,128k';
    assert.equal(await play({}), upstream.url);
    assert.equal(await play({ format: 'flac' }), upstream.url);
    upstream = { url: root + '/full.mp3', quality: 'lossy' };
    assert.equal(await play({}), filename);
    upstream = null;
    assert.equal(await play({}), filename);
    cache.serveCacheFile = original;
    const js = fs.readFileSync('public/music/app.js', 'utf8');
    const scope = {
        window: {}, settings: { preferServerCache: true, enableAutoSwitchSource: false },
        resolvePlaybackCache: async () => ({ url: 'cached', sourceType: 'server_cache', quality: '128k' }),
        fetchSongUrl: async () => {
            if (!upstream) throw new Error('no lossless');
            return upstream;
        },
        checkPlaybackStillCurrent() {}
    };
    const resolveWeb = require('node:vm').runInNewContext(js.slice(js.indexOf('async function resolveSongUrl('),
        js.indexOf('async function resolveDownloadSongUrl(')) + '\nresolveSongUrl', scope);
    const web = () => resolveWeb(song, 'flac', true, false, true, { foregroundCache: true });
    upstream = { quality: 'flac', url: 'lossless' };
    assert.equal((await web()).url, 'lossless');
    upstream = null;
    assert.equal((await web()).url, 'cached');
    upstream = { quality: 'lossy', url: 'online-lossy' };
    assert.equal((await web()).url, 'cached');
    const state = {
        currentSong: song, currentApiSourceName: 'quality-test', currentQuality: 'flac',
        triedQualities: ['flac'], samePlatformExhausted: true, currentStepIndex: 0, steps: ['degrade']
    };
    let retry;
    const recover = require('node:vm').runInNewContext(js.slice(js.indexOf('async function runRecoveryFlow('),
        js.indexOf('async function playSong(')) + '\nrunRecoveryFlow', {
        currentRecoveryState: state, settings: { preferServerCache: false },
        restorePlaybackSession: async () => false,
        RecoveryToast: { show() {}, markStepFailed() {} },
        window: { QualityManager: { getNextLowerQuality: () => '128k', getQualityDisplayName: q => q } },
        playSong: (_, index, quality) => { retry = quality; }
    });
    await recover(new Error('failed lossless stream'));
    assert.equal(retry, '128k');
    assert.equal(state.triedApiSourcesByPlatform.kw.length, 0);
    assert.equal(state.currentApiSourceName, '');
    const { selectWebCache } = require('./server/server/music/playbackCacheSelection');
    const queue = require('./server/server/task/serverDownloadQueue');
    const upgrade = require('./server/server/music/cacheUpgrade');
    const route = http.createServer(async (req, res) => {
        const p = new URL(req.url, root);
        if (p.pathname === '/stream') {
            return sub.handleStream(req, res, user, new URLSearchParams({ id: song.id, ...Object.fromEntries(p.searchParams) }), 'json', 'stream');
        }
        cache.serveCacheFile(req, res, p.searchParams.get('filename'), user, 'cache');
    });
    route.listen(0, '127.0.0.1');
    await once(route, 'listening');
    const base = 'http://127.0.0.1:' + route.address().port;
    const flac = dir + '/source.flac';
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=30', '-ac', '2', '-c:a', 'flac', flac]);
    const read = async path => {
        const response = await fetch(base + path, { redirect: 'error' });
        assert.equal(response.status, 200);
        return Buffer.from(await response.arrayBuffer());
    };
    const download = upgrade.downloadCacheUpgrade;
    upgrade.downloadCacheUpgrade = (...args) => download(...args, async () =>
        Object.assign(fs.createReadStream(flac), {
            headers: { 'content-length': fs.statSync(flac).size }, complete: true
        }));
    const tasks = [];
    queue.initialize(async task => {
        tasks.push(task);
        return { url: 'fixture', quality: 'flac' };
    });
    upstream = null;
    cfg['subsonic.transcode.enabled'] = cfg['subsonic.cacheOnPlay'] = true;
    assert.equal((await read('/stream')).length, fallbackSize);
    assert.equal(tasks.length, 1, 'Subsonic did not schedule an upgrade after playing the lossy fallback');
    const [task] = tasks;
    assert.equal(task.username, user);
    assert.equal(task.requestedQuality, 'flac');
    assert.equal(task.cacheUpgrade, true);
    const deadline = Date.now() + 10000;
    while (task.status === 'downloading' && Date.now() < deadline)
        await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(task.status, 'finished', task.errorMsg);
    assert.equal(queue.list(user).length, 1);
    const expected = fs.readFileSync(flac);
    const files = fs.readdirSync(dir).filter(name => /[.](mp3|flac)$/.test(name));
    assert((await read('/stream')).equals(expected));
    assert((await read('/stream?format=flac')).equals(expected));
    const select = quality => selectWebCache({ songs: [song], quality, exactQuality: true }, user);
    const webHigh = await select('flac');
    assert(!webHigh.path);
    assert((await read(webHigh.url)).equals(expected));
    fs.renameSync(dir + '/fallback.mp3', dir + '/disabled');
    for (const limit of [128, 320]) {
        const hit = await select(limit + 'k');
        assert.equal(hit.quality, limit + 'k');
        for (const path of [hit.url, '/stream?maxBitRate=' + limit]) {
            const data = await read(path);
            assert(data.length > 29 * limit * 125);
            const bitrate = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=bit_rate',
                '-of', 'default=nw=1:nk=1', '-i', 'pipe:0'], { input: data.subarray(0, 64000) }).toString());
            assert.equal(bitrate, limit * 1000);
        }
    }
    fs.renameSync(dir + '/disabled', dir + '/fallback.mp3');
    assert.deepEqual(fs.readdirSync(dir).filter(name => /[.](mp3|flac)$/.test(name)), files);
    assert.equal(tasks.length, 1);
    route.close();
    console.log('App upgrade, lossless reuse and Web/App live transcoding passed');
    console.log('Short audio rejection, Web and Subsonic lossless fallback passed');
}
main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
