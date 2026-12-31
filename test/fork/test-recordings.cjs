const assert = require('node:assert/strict');
const fs = require('node:fs');
const user = 'test';
const cfg = {
    users: [{ name: user }, { name: 'different' }], serverCacheLocation: 'data', 'subsonic.playCacheFirst': true, 'subsonic.cacheOnPlay': true,
    'subsonic.source.crossPlatform': true, 'subsonic.localPlaylist': false, 'subsonic.hideDisliked': true
};
global.lx = { config: cfg, dataPath: '/server/data', userPath: '/server/data/users' };
fs.mkdirSync(global.lx.userPath, { recursive: true });
const { subsonicHandler: api } = require('./server/server/integrations/subsonic');
const users = require('./server/user');
const cache = require('./server/server/music/fileCache');
const local = require('./server/server/music/subsonicLocal');
const playback = require('./server/server/music/playbackCacheSelection');
const make = (source, n, changes) => ({
    id: source + '_' + n, source, songmid: String(n), name: '七里香', singer: '周杰伦',
    interval: '04:59', meta: { albumId: '1', albumName: '七里香' }, ...changes
});
const tx = make('tx', 1);
const kg = make('kg', 2, { hash: 'test', singer: 'Jay Chou', interval: '05:04' });
const kw = make('kw', 3);
const longer = make('wy', 4, { interval: '05:05' });
const live = make('mg', 5, { name: '七里香 (Live)' });
const duet = make('wy', 6, { singer: '周杰伦、歌手乙' });
const hidden = make('tx', 7, { name: '已隐藏' });
const rows = [hidden, kg, kw, live, duet];
const lists = { loveList: [tx], defaultList: rows, userList: [{ id: 'other', name: 'other', list: [kw, longer] }] };
const dir = cache.getCacheDir(user, false);
const entries = [tx, kw].map((song, i) => {
    const filename = i ? 'low.mp3' : 'best.flac';
    require('node:child_process').execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i',
        'sine=sample_rate=16000:duration=299', ...(i ? ['-b:a', '128k'] : []), dir + '/' + filename]);
    return { ...song, filename, quality: i ? '128k' : 'flac', folder: 'cache', size: fs.statSync(dir + '/' + filename).size };
});
fs.writeFileSync(dir + '/cache_index.json', JSON.stringify(Object.fromEntries(entries.map(e => [e.id + '_' + e.quality, e]))));
const removed = [], added = [], moves = [];
const manager = {
    getListData: async () => lists, createSnapshot: async () => {},
    listDataManage: {
        getListMusics: async () => rows,
        listMusicRemove: async (_, ids) => removed.push(...ids),
        listMusicAdd: async (_, songs) => added.push(...songs.map(m => m.id)),
        listMusicUpdatePosition: async (_, index, ids) => moves.push([index, ids])
    }
};
users.getUserSpace = () => ({ listManage: manager });
local.getLocalTracks = async () => [];
local.readLocalState = () => ({ starred: {}, playlists: {} });
api.getSubsonicListData = async () => lists;
api.getLibraryData = async () => [];
api.getUserSubsonicMeta = async () => ({ starredAlbums: [], starredArtists: [], starredArtistNames: [] });
api.cacheOnlineSong = () => {};
api.filterDislikedSongs = async (_, items) => items.filter(m => m !== hidden);
api.filterDislikedEntries = async (_, items) => items.filter(r => r.music !== hidden);
api.resolveSongMeta = api.findMusicById = async (_, id) => ({ music: [tx, kg, kw, live, duet, longer].find(m => m.id === id) });
let network = 0;
api.resolveStreamUrl = async () => { ++network; throw new Error('unexpected upstream request'); };
cache.serveCacheFile = (_req, res, filename) => res.end(filename);
async function call(method, params = {}, who = user) {
    let result;
    const res = { once() {}, setHeader() {}, writeHead() {}, end(value) { result = value; } };
    const p = new URLSearchParams(params);
    if (method === 'handleStream') {
        await api.handleStream({ headers: {} }, res, who, p, 'json', 'stream');
        return result;
    }
    if (method === 'handleGetPlaylists') await api[method](res, who, 'json');
    else if (method === 'star' || method === 'unstar') await api.handleStar(res, who, p, 'json', method === 'star');
    else await api[method](res, who, p, 'json');
    const body = JSON.parse(result)['subsonic-response'];
    assert.equal(body.status, 'ok', body.error?.message);
    return body;
}

async function main() {
    const stream = (id, fields) => call('handleStream', { id, ...fields });
    assert.equal(await stream(kg.id), 'best.flac');
    assert.equal(await stream(kw.id), 'best.flac');
    assert.equal(await stream(kw.id, { maxBitRate: 128 }), 'low.mp3');
    assert.equal(network, 0);
    const web = (song, owner = user, allowCrossSource = true) =>
        playback.selectPlaybackCache({ songs: [song], quality: 'flac', allowCrossSource }, owner);
    const hit = await web(kg);
    assert.equal(hit.filename, 'best.flac');
    const reissue = make('tx', 8);
    assert.equal((await web(reissue)).filename, 'best.flac');
    assert(!('path' in hit));
    const files = fs.readdirSync(dir);
    for (const quality of ['flac', '320k', '128k'])
        await cache.downloadAndCache(kg, 'http://example.invalid/never', quality, user, undefined, false, false, false);
    assert.deepEqual(fs.readdirSync(dir), files);
    assert.equal(await playback.hasRecording(live, 'flac', user), null);
    assert.equal((await web(kg, 'different')).exists, false);
    assert.equal((await web(kg, user, false)).exists, false);
    for (const m of [duet, live, longer, { ...kg, interval: '' }]) {
        assert.equal((await web(m)).exists, false);
        assert(!api.matchSongAcrossSources(m, tx));
    }
    fs.renameSync(dir + '/best.flac', dir + '/unavailable.flac');
    assert.equal((await web(kg)).filename, 'low.mp3');
    assert.equal(await playback.hasRecording(kg, 'flac', user), null);
    fs.renameSync(dir + '/unavailable.flac', dir + '/best.flac');
    cfg['subsonic.source.crossPlatform'] = false;
    assert.equal(await stream(kw.id), 'low.mp3');
    cfg['subsonic.source.crossPlatform'] = true;
    const search = async fields => (await call('handleSearch', { songCount: 50, ...fields })).searchResult3.song;
    assert.deepEqual((await search()).map(m => m.id), [tx.id, live.id, duet.id, longer.id]);
    assert.deepEqual((await search({ songOffset: 1, songCount: 2 })).map(m => m.id), [live.id, duet.id]);
    const playlist = (await call('handleGetPlaylist', { id: 'default' })).playlist;
    assert.deepEqual(playlist.entry.map(m => m.id), [tx.id, live.id, duet.id]);
    const meta = (await call('handleGetPlaylists')).playlists.playlist.find(p => p.id === 'default');
    assert.equal(meta.songCount, playlist.entry.length);
    assert.equal(meta.duration, playlist.duration);
    await call('handleUpdatePlaylist', { playlistId: 'default', songIndexToRemove: 1 });
    assert.deepEqual(removed, [live.id]);
    removed.length = 0;
    await call('handleUpdatePlaylist', { playlistId: 'default', songIdToRemove: tx.id });
    assert.deepEqual(removed.sort(), [kg.id, kw.id].sort());
    assert.equal(rows.length, 5);
    await call('handleUpdatePlaylist', { playlistId: 'default', songIdToAdd: tx.id });
    assert.deepEqual(added, []);
    await call('handleUpdatePlaylist', { playlistId: 'default', songIdToAdd: longer.id, songIndexToAdd: 1 });
    assert.deepEqual(moves, [[3, [longer.id]]]);
    await call('star', { id: kg.id });
    assert.deepEqual(added, [longer.id]);
    removed.length = 0;
    await call('unstar', { id: kg.id });
    assert.deepEqual(removed, [tx.id]);
    const state = { starred: {}, playlists: { default: { standalone: false, ids: rows.map(m => m.id) } } };
    local.readLocalState = () => state;
    local.editLocalState = async (_, edit) => edit(state);
    const edit = new URLSearchParams({ playlistId: 'default', songIndexToRemove: '0' });
    const res = { setHeader() {}, end(result) { assert.equal(JSON.parse(result)['subsonic-response'].status, 'ok'); } };
    await api.handleLocalRequest({}, res, user, edit, 'json', 'updatePlaylist');
    assert.deepEqual(state.playlists.default.ids, [hidden.id, live.id, duet.id]);
    const window = {};
    require('node:vm').runInNewContext(fs.readFileSync('./public/music/js/library/song_merge.js', 'utf8'), { window, console });
    assert(window.SongMerge.sameSong(tx, kg));
    assert(!window.SongMerge.sameSong(tx, longer));
    assert(!window.SongMerge.sameSong(tx, live));
    assert(window.SongMerge.sameSong(tx, { ...kg, singer: '周杰倫 (Jay Chou)' }));
    assert(!window.SongMerge.sameSong(tx, { ...kg, name: '七里香 Remix' }));
    assert(window.SongMerge.sameSong(duet, { ...kg, singer: '歌手乙 / Jay Chou' }));
    assert.equal(window.SongMerge.mergeInto([], [tx, kg, kw, live, duet, longer, reissue]).length, 4);
    console.log('Recording identity, playlists, Web and Subsonic cache reuse passed');
}
main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
