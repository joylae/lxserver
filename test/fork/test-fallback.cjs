const assert = require('node:assert/strict');
const fs = require('node:fs');
const user = 'tester';
const cfg = {
    users: [{ name: user }], 'subsonic.source.crossPlatform': true,
    'subsonic.source.priority': 'kw,tx', 'subsonic.quality.priority': 'flac,320k,128k'
};
global.lx = { config: cfg, dataPath: '/server/data', userPath: '/server/data/users' };
fs.mkdirSync(global.lx.userPath, { recursive: true });
const api = require('./server/server/sources/userApi');
const { subsonicHandler: sub } = require('./server/server/integrations/subsonic');
const sdk = require('./server/modules/utils/musicSdk/index.js').default;
const original = { source: 'wy', id: 'wy_11', songmid: '11', name: '我的身体最神气', singer: '贝乐虎儿歌',
    interval: '02:35', albumName: '贝乐虎儿歌之宝贝健康自护歌' };
const other = { ...original, id: 'tx_21', songmid: '21', source: 'tx', interval: '02:32' };
const third = { ...original, id: 'kw_30', songmid: '30', source: 'kw' };
const calls = [];
let success;
api.isSourceSupported = platform => ['wy', 'kw', 'tx'].includes(platform);
sdk.tx.musicSearch.search = async () => ({ list: [
    { ...other, songmid: '15', name: original.name + ' (Remix)' },
    { ...other, songmid: '16', singer: '贝乐虎儿歌、乙' },
    { ...other, songmid: '17', interval: '02:29' },
    { ...other, songmid: '18', interval: '' },
    { ...other, songmid: '19', interval: '02:35', albumName: '舞曲版' },
    { ...other, songmid: '20', albumName: '其他专辑' }, other
] });
sdk.kw.musicSearch.search = async () => ({ list: [third] });
api.callUserApiGetMusicUrl = async (source, song, quality) => {
    const key = source + '/' + song.songmid + '/' + quality;
    calls.push(key);
    if (success.includes(key)) return { url: 'https://example.invalid/' + key, type: quality };
    if (source === 'wy' && quality === 'flac')
        return { url: 'https://example.invalid/lossy', type: 'lossy', isLossyDowngrade: true };
    throw new Error('unavailable');
};
async function main() {
    const stream = (cap = 0) => sub.resolveStreamUrl('wy', '11', original.id, original, 'flac', cap, user);
    success = ['wy/11/320k', 'tx/21/flac', 'kw/30/flac'];
    assert.equal((await stream()).url, 'https://example.invalid/kw/30/flac');
    assert.deepEqual(calls.splice(0), ['wy/11/flac', 'kw/30/flac']);
    cfg['subsonic.source.priority'] = 'tx,kw';
    assert.equal((await stream()).url, 'https://example.invalid/tx/21/flac');
    assert.deepEqual(calls.splice(0), ['wy/11/flac', 'tx/21/flac']);
    cfg['subsonic.source.priority'] = 'kw';
    success = ['tx/21/flac', 'wy/11/320k'];
    assert.equal((await stream()).quality, '320k');
    assert.deepEqual(calls.splice(0), ['wy/11/flac', 'kw/30/flac', 'wy/11/320k']);
    cfg['subsonic.source.priority'] = 'tx,kw';
    success = ['wy/11/320k', 'tx/21/320k'];
    assert.equal((await stream()).quality, '320k');
    assert.deepEqual(calls.splice(0), ['wy/11/flac', 'tx/21/flac', 'tx/20/flac', 'kw/30/flac', 'wy/11/320k']);
    success = ['tx/21/320k', 'wy/11/128k'];
    assert.equal((await stream(320)).quality, '320k');
    assert.deepEqual(calls.splice(0), ['wy/11/320k', 'tx/21/320k']);
    cfg['subsonic.source.crossPlatform'] = false;
    assert.equal((await stream()).quality, '128k');
    assert.deepEqual(calls.splice(0), ['wy/11/flac', 'wy/11/320k', 'wy/11/128k']);
    cfg['subsonic.quality.priority'] = '320k,flac,128k';
    success = ['wy/11/320k', 'wy/11/flac'];
    assert.equal((await stream()).quality, '320k');
    assert.deepEqual(calls.splice(0), ['wy/11/320k']);
    cfg['subsonic.quality.sources'] = { wy: ['128k', '320k'] };
    success = ['wy/11/320k', 'wy/11/128k'];
    assert.equal((await stream()).quality, '128k');
    assert.deepEqual(calls.splice(0), ['wy/11/128k']);
    const { resolveTrack } = require('./server/server/music/resolveTrack');
    const policy = { sourceFallbackMode: 'preferred_order', preferredFallbackSources: ['kw', 'tx'] };
    const resolveSync = options => resolveTrack(original, 'flac', user, { ...policy, ...options });
    success = ['wy/11/320k', 'kw/30/flac', 'tx/21/flac'];
    assert.equal((await resolveSync({ fallbackPriority: 'quality_first' })).songInfo.source, 'kw');
    assert.equal((await resolveSync({ fallbackPriority: 'source_first' })).songInfo.source, 'wy');
    assert.equal((await resolveSync({ preferredFallbackSources: ['tx', 'kw'] })).songInfo.source, 'tx');
    assert.equal((await resolveSync({ fallbackPriority: 'source_first', allowQualityFallback: false })).songInfo.source, 'kw');
    assert.equal((await resolveSync({ sourceFallbackMode: 'original_only' })).quality, '320k');
    await assert.rejects(resolveSync({ sourceFallbackMode: 'original_only', allowQualityFallback: false }));
    await assert.rejects(resolveSync({ preferredFallbackSources: [], allowQualityFallback: false }));
    calls.length = 0;
    success = ['tx/21/flac'];
    assert.equal((await resolveSync({ fallbackPriority: 'source_first' })).quality, 'flac');
    assert.deepEqual(calls.splice(0), ['wy/11/flac', 'wy/11/320k', 'wy/11/192k', 'wy/11/128k', 'kw/30/flac', 'tx/21/flac']);
    const boundary = { ...original, name: '时长边界' };
    sdk.tx.musicSearch.search = async () => ({ list: [
        { ...other, name: boundary.name, interval: '02:30' },
        { ...other, name: boundary.name, interval: '02:31', songmid: '22' },
        { ...other, name: boundary.name, interval: '02:29', songmid: '23' },
        { ...other, name: boundary.name, albumName: '舞曲版', songmid: '24' }
    ] });
    const match = strictMatch => resolveTrack(boundary, 'flac', user, { ...policy, strictMatch, allowQualityFallback: false });
    assert.equal((await match(false)).songInfo.songmid, '21');
    await assert.rejects(match(true), /Could not resolve/);
    success = ['tx/22/flac'];
    assert.equal((await match(true)).songInfo.songmid, '22');
    success = ['tx/23/flac', 'tx/24/flac'];
    await assert.rejects(match(false), /Could not resolve/);
    calls.length = 0;
    const rabbit = { ...original, name: '小兔买鱼', singer: '贝瓦儿歌', interval: '01:18' };
    sdk.tx.musicSearch.search = async query => ({ list: query === '小兔买鱼' ?
        [{ ...other, name: '小兔买鱼', singer: '贝瓦儿歌官方', interval: '01:18' }] : [] });
    success = ['tx/21/flac'];
    const hit = await resolveTrack(rabbit, 'flac', user);
    assert.equal(hit.songInfo.source, 'tx');
    assert.deepEqual(calls.splice(0), ['wy/11/flac', 'tx/21/flac']);
    let online = false;
    const retry = { ...original, name: '重试' };
    sdk.tx.musicSearch.search = async () => {
        if (!online) throw new Error('timeout');
        return { list: [{ ...other, name: retry.name }] };
    };
    const resolve = () => resolveTrack(retry, 'flac', user, { allowQualityFallback: false });
    await assert.rejects(resolve(), /Could not resolve/);
    online = true;
    assert.equal((await resolve()).songInfo.source, 'tx');
    const server = fs.readFileSync('server/server/server.js', 'utf8');
    const initialize = queue => require('node:vm').runInNewContext(server.slice(
        server.indexOf('    serverDownloadQueue.initialize('), server.indexOf('    (0, syncDownloadTask_1.setSongResolver)')), {
        serverDownloadQueue: queue, normalizeSongInfo: song => song,
        resolveServerSong: (track, q, username, policy) => resolveTrack(track, q, username, policy)
    });
    const queuePath = require.resolve('./server/server/task/serverDownloadQueue');
    let queue = require(queuePath);
    initialize(queue);
    const input = { id: 'manual', songInfo: original, quality: 'flac', resolvePolicy: {
        allowQualityFallback: false, sourceFallbackMode: 'original_only', autoSwitchCustom: false
    } };
    const requested = [];
    api.callUserApiGetMusicUrl = async (source, song, quality, username, progress, switchApi) => {
        requested.push([source, quality, switchApi]);
        throw new Error('unavailable');
    };
    cfg['subsonic.source.autoSwitchCustom'] = false;
    cfg['subsonic.quality.enabled'] = false;
    await assert.rejects(stream());
    assert.deepEqual(requested.splice(0), [['wy', 'flac', false]]);
    cfg['subsonic.quality.enabled'] = true;
    await assert.rejects(stream());
    assert.deepEqual(requested.splice(0), [['wy', '128k', false], ['wy', '320k', false]]);
    const finish = async () => {
        for (let i = 0; i < 100; i++) {
            if (queue.list(user, { id: input.id })[0]?.status === 'error') return;
            await new Promise(resolve => setTimeout(resolve, 10));
        }
        assert.fail('queue did not finish');
    };
    queue.enqueue(user, [input]);
    await finish();
    assert.deepEqual(requested.splice(0), [['wy', 'flac', false]]);
    delete require.cache[queuePath];
    queue = require(queuePath);
    initialize(queue);
    queue.resume(user, input.id);
    await finish();
    assert.deepEqual(requested.splice(0), [['wy', 'flac', false]]);
    input.resolvePolicy = { ...policy, preferredFallbackSources: ['kw'], fallbackPriority: 'source_first' };
    queue.enqueue(user, [input]);
    await finish();
    assert.deepEqual(requested.slice(0, 5), [['wy', 'flac', true], ['wy', '320k', true], ['wy', '192k', true],
        ['wy', '128k', true], ['kw', 'flac', true]]);
    assert(!requested.some(([src]) => src === 'tx'));
    console.log('Subsonic, sync and persisted queue policy switching passed');
}
main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
