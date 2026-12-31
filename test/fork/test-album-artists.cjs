const assert = require('node:assert/strict');
const fs = require('node:fs');

global.lx = { config: {}, dataPath: '/server/data', userPath: '/server/data/users' };
fs.mkdirSync(global.lx.userPath, { recursive: true });
const { subsonicHandler: api } = require('/server/server/server/integrations/subsonic.js');
const sdk = require('/server/server/modules/utils/musicSdk/index.js').default;
const localTracks = require('/server/server/server/music/subsonicLocal.js');
localTracks.getLocalTracks = async () => [];
localTracks.readLocalState = () => ({ starred: [] });
const rows = [1, 2].map(i => ({
    id: 'wy_' + i, songmid: i, source: 'wy', name: '测试' + i, interval: '02:30',
    singer: '歌手甲', singerId: '42', albumId: '10', albumName: '测试专辑'
}));
const library = { id: '10', source: 'wy', name: '测试专辑', list: rows };
require('/server/server/user/index.js').getUserSpace = () => ({ listManage: { getListData: () => api.getSubsonicListData() } });
sdk.wy.extendDetail.getAlbumSongs = async () => library;
api.getLibraryData = async (_, type) => type === 'albums' ? [library] : [];
api.getSubsonicListData = async () => ({ defaultList: rows, loveList: [], userList: [] });
api.getUserSubsonicMeta = async () => ({ starredAlbums: ['alb_wy_10'], starredArtists: [], starredArtistNames: [] });
api.findMusicById = async (_, id) => ({ music: rows.find(m => m.id === id), listId: 'default' });
api.cacheOnlineSong = () => {};

async function call(method, params, format = 'json') {
    let body;
    const res = { setHeader() {}, end(s) { body = s; } };
    if (method === 'handleGetStarred') await api[method](res, 'test', format);
    else await api[method](res, 'test', new URLSearchParams(params), format, method === 'handleGetAlbumList' || undefined);
    return format === 'json' ? JSON.parse(body)['subsonic-response'] : body;
}

async function check(artist, artistId) {
    const { playlist } = await call('handleGetPlaylist', { id: 'default' });
    const { album } = await call('handleGetAlbum', { id: 'alb_wy_10' });
    const xml = await call('handleGetAlbum', { id: 'alb_wy_10' }, 'xml');
    const tracks = xml.match(/<song [^>]+>/g) || [];
    assert.equal(tracks.length, rows.length);
    assert.equal(album.song.length, rows.length);
    for (const [i, row] of rows.entries()) {
        const { song } = await call('handleGetSong', { id: row.id });
        const track = album.song[i];
        assert.equal(track.id, song.id);
        assert.equal(track.artist, song.artist);
        assert.equal(track.artistId, song.artistId);
        assert.equal(track.artistId, playlist.entry[i].artistId);
        assert.ok(tracks[i].includes('artistId="' + song.artistId + '"'));
        assert.ok(tracks[i].includes('artist="' + song.artist + '"'));
    }
    const { albumList2 } = await call('handleGetAlbumList', { type: 'alphabeticalByName' });
    const { album: saved } = await call('handleGetAlbum', { id: 'lib-alb_10' });
    const { searchResult3 } = await call('handleSearch', {});
    const { starred2 } = await call('handleGetStarred');
    const [local] = await api.buildLocalAlbums('test', false);
    assert.deepEqual(saved.song.map(s => s.artistId), album.song.map(s => s.artistId));
    for (const item of [album, saved, albumList2.album[0], local, searchResult3.album[0], starred2.album[0]]) {
        assert.equal(item.artist, artist);
        assert.equal(item.artistId, artistId);
    }
    assert.ok(xml.match(/<album [^>]+>/)[0].includes('artistId="' + artistId + '"'));
}

async function main() {
    await check('歌手甲', 'art_wy_42');
    rows[1].singer = '歌手乙';
    rows[1].singerId = '43';
    await check('群星', 'artist_群星');
    for (const row of rows) delete row.singerId;
    await check('群星', 'artist_群星');
    rows[1].singer = '歌手甲、歌手乙';
    await check('群星', 'artist_群星');
    rows[1].singer = '歌手甲';
    await check('歌手甲', 'artist_歌手甲');
    rows.pop();
    await check('歌手甲', 'artist_歌手甲');
    rows[0].singer = '';
    await check('Unknown Artist', 'artist_Unknown Artist');
    library.artistName = '专辑歌手';
    const { album } = await call('handleGetAlbum', { id: 'alb_wy_10' });
    assert.equal(album.artist, '专辑歌手');
    assert.equal(album.song[0].artist, 'Unknown Artist');
    console.log('Subsonic XML/JSON album and track artists passed');
}

main().then(() => process.exit(0), error => {
    console.error(error);
    process.exit(1);
});
