const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');
const user = 'tester';
global.lx = { config: { users: [{ name: user }], serverCacheLocation: 'data' },
    dataPath: '/server/data', userPath: '/server/data/users' };
fs.mkdirSync(global.lx.userPath, { recursive: true });
const api = require('./server/server/sources/userApi');
const audio = require('./server/server/music/audioPolicy');
const cache = require('./server/server/music/fileCache');
const playback = require('./server/server/music/playbackCacheSelection');
const song = { source: 'tx', id: 'tx_7', songmid: '7', name: "Rockin' robot", singer: 'Mother Goose Club', interval: '01:40' };
function flac(seconds, title = '', artist = '') {
    const file = '/tmp/audio.flac';
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=sample_rate=8000:duration=' + seconds,
        '-metadata', 'title=' + title, '-metadata', 'artist=' + artist, '-c:a', 'flac', file]);
    return fs.readFileSync(file);
}
const files = new Map();
const server = http.createServer((req, res) => {
    const data = files.get(req.url);
    if (!data) return res.writeHead(404).end();
    const range = req.headers.range;
    const end = range ? Math.min(data.length, Number(range.split('-')[1]) + 1,
        req.url === '/partial' ? 4096 : Infinity) : data.length;
    res.writeHead(range ? 206 : 200, { 'Content-Length': end, 'Content-Type': 'audio/flac',
        ...(range && { 'Content-Range': 'bytes 0-' + (end - 1) + '/' + data.length }) });
    res.end(data.subarray(0, end));
});
async function main() {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const base = 'http://127.0.0.1:' + server.address().port;
    const probe = async (name, expected, actual, ok) => {
        files.set('/' + name, flac(actual));
        const url = base + '/' + name;
        assert.equal((await api.probeReturnedMusicUrl(url, 'flac', 'fixture', { seconds: expected })).ok, ok, name);
        assert.equal(await audio.usableCloudTrack(url, expected, 'flac'), ok, 'OpenList ' + name);
    };
    const wrong = flac(128, song.name, song.singer);
    const dir = cache.getCacheDir(user, false);
    const filename = 'wrong.flac';
    const local = dir + '/' + filename;
    const item = { ...song, filename, folder: 'cache', quality: 'flac', size: wrong.length };
    fs.writeFileSync(local, wrong);
    fs.writeFileSync(dir + '/cache_index.json', JSON.stringify({ tx_7_flac: item }));
    const web = () => playback.selectWebCache({ songs: [song], quality: 'flac' }, user);
    assert.equal((await web()).exists, false, 'Web reused wrong recording');
    assert.equal(await playback.selectRecording(song, ['flac'], user), null);
    assert.equal(cache.checkCache({ ...song, quality: 'flac' }, user).exists, false);
    assert.equal(cache.checkCache({ ...song, quality: '320k' }, user).exists, false);
    assert(fs.existsSync(local), 'must preserve existing files');
    const download = suffix => cache.downloadAndCache(song, base + suffix, 'flac', user, undefined, true, false, false);
    files.set('/wrong', wrong);
    await assert.rejects(download('/wrong'), /原曲/);
    files.set('/dance', flac(100, song.name + ' (Dance Remix)', song.singer));
    await assert.rejects(download('/dance'), /原曲/);
    const candidate = url => ({ info: { name: 'test' }, callRequest: async () => base + url });
    files.set('/correct', flac(100, song.name, song.singer));
    const selected = await api.selectCandidateMusicUrl([candidate('/dance'), candidate('/correct')], 'tx', song, 'flac');
    assert.equal(selected.url, base + '/correct', 'wrong original tags passed the stream probe');
    assert(!await audio.usableCloudTrack(base + '/dance', 100, 'flac', song));
    files.set('/cover', flac(100, song.name, 'Different Artist'));
    await assert.rejects(download('/cover'), /原曲/);
    const music = cache.getCacheDir(user, true);
    assert(!fs.readdirSync(music).some(f => f.endsWith('.flac')));
    const good = flac(100, song.name, song.singer);
    const { OpenListClient } = require('./server/server/openlist/openlistClient');
    const db = require('./server/server/openlist/openlistBackupDb');
    const cloud = require('./server/server/openlist/openlistBackup');
    const target = dir + '/restored.flac';
    fs.writeFileSync(target, good);
    assert(audio.validFile(target, song));
    let attemptsToRestore = 0;
    Object.assign(global.lx.config, { 'openlist.enable': true, 'openlist.playback.enable': true,
        'openlist.userBackups': [{ user, enabled: true }], 'openlist.endpoint': base, 'openlist.token': 'fixture' });
    const lookup = db.listBackupsByUserFolder, getInfo = OpenListClient.prototype.getFileInfo;
    try {
        db.listBackupsByUserFolder = () => [{ status: 'verified', local_path: target, remote_path: '/wrong',
            quality: 'flac', local_hash: require('node:crypto').createHash('sha256').update(wrong).digest('hex') }];
        OpenListClient.prototype.getFileInfo = async () => {
            attemptsToRestore++;
            return { rawUrl: base + '/wrong', size: wrong.length };
        };
        assert.equal(await cloud.tryRestoreFromOpenlist(user, 'cache', dir, 'restored', 'flac', undefined, song), null);
        assert.equal(attemptsToRestore, 1);
        assert(fs.readFileSync(target).equals(good));
        assert(!fs.readdirSync(dir).some(f => f.endsWith('.oltmp')));
    } finally {
        db.listBackupsByUserFolder = lookup;
        OpenListClient.prototype.getFileInfo = getInfo;
        global.lx.config['openlist.enable'] = false;
    }
    fs.writeFileSync(target, wrong);
    assert(!audio.validFile(target, song), 'replaced file reused a stale measurement');
    files.set('/partial', wrong);
    assert(!await audio.usableCloudTrack(base + '/partial', 100, 'flac', song), 'short HTTP range bypassed duration check');
    files.set('/good', good);
    await download('/good');
    assert.equal((await web()).folder, 'music');
    assert.equal((await web()).quality, 'flac');
    assert(fs.readFileSync(local).equals(wrong));
    const sdk = require('./server/modules/utils/musicSdk/index.js').default;
    const { resolveTrack } = require('./server/server/music/resolveTrack');
    const queue = require('./server/server/task/serverDownloadQueue');
    const sync = require('./server/server/task/syncDownloadTask');
    const attempts = [];
    api.isSourceSupported = src => ['tx', 'wy'].includes(src);
    sdk.tx.musicSearch.search = async name => ({ list: [{ ...song, name: name.split(' ')[0], source: 'tx',
        songmid: name.startsWith('同步') ? '98' : '99', interval: '01:37' }] });
    api.callUserApiGetMusicUrl = async (src, track, quality) => {
        attempts.push([src, quality, track.interval]);
        return { url: base + (src === 'wy' ? '/wrong' : '/valid'), type: quality };
    };
    files.set('/valid', flac(100));
    const track = { ...song, name: '同步', id: 'wy_55', source: 'wy', songmid: '55' };
    sync.setSongResolver((song, quality, username, policy) => resolveTrack(song, quality, username, policy));
    const meta = {};
    const status = await sync.downloadSongToSubPath(track, 'flac', user, 'test', undefined, meta);
    assert.equal(status, 'ok', status?.message);
    assert.equal(meta.resolvedSongId, 'tx_98');
    const order = [['wy', 'flac', '01:40'], ['tx', 'flac', '01:40']];
    assert.deepEqual(attempts.splice(0), order);
    queue.initialize(task => resolveTrack(task.songInfo, task.requestedQuality, user));
    let [task] = queue.enqueue(user, [{ songInfo: { ...track, name: '手动', id: 'wy_66', songmid: '66' },
        quality: 'flac', enableOnlyDownloadMode: true, cacheLyric: false, embedLyric: false }]);
    const deadline = Date.now() + 15000;
    while (['waiting', 'downloading', 'tagging'].includes(task.status) && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 20));
        [task] = queue.list(user, { id: task.id });
    }
    assert.equal(task.status, 'finished', task.errorMsg);
    assert.deepEqual(attempts, order);
    const found = cache.checkCache({ ...track, source: 'tx', id: 'tx_99', songmid: '99', name: '手动', quality: 'flac' }, user);
    assert.equal(found.exists, true);
    const saved = { allowQualityFallback: false, sourceFallbackMode: 'preferred_order',
        preferredFallbackSources: ['tx'], downloadLyric: false, embedLyric: false };
    const boundary = { ...track, name: '边界', id: 'wy_77', songmid: '77' };
    sdk.tx.musicSearch.search = async () => ({ list: [{ ...boundary, source: 'tx', id: 'tx_77', interval: '01:36' }] });
    files.set('/valid', flac(95));
    const saveBoundary = () => sync.downloadSongToSubPath(boundary, 'flac', user, 'test');
    sync.saveSyncDownloadData(user, { ...saved, strictMatch: true });
    assert(await saveBoundary() instanceof Error, 'strict mode published an audio file five seconds short');
    sync.saveSyncDownloadData(user, { ...saved, strictMatch: false });
    assert.equal(await saveBoundary(), 'ok');
    console.log('Sync and manual download both retried after full-file verification failure');
    await probe('robot', 100, 128, false);
    await probe('outside', 245, 149, false);
    await probe('school', 178, 123, false);
    await probe('school-original', 178, 179, true);
    await probe('body', 155, 152, true);
    await probe('sing', 46, 46, true);
    await probe('rabbit', 78, 78, true);
    await probe('plus-five', 100, 105, true);
    await probe('minus-five', 100, 95, true);
    await probe('plus-six', 100, 106, false);
    await probe('minus-six', 100, 94, false);
    const strict = { ...song, strictMatch: true };
    assert(!await audio.usableCloudTrack(base + '/plus-five', 100, 'flac', strict));
    assert(!audio.matchesAudio(strict, { duration: 95000 }));
    assert(audio.matchesAudio(strict, { duration: 96000 }));
    console.log('Track and OpenList probes passed');
}
main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
