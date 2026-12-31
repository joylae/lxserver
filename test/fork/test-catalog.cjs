const assert = require('node:assert/strict');
const fs = require('node:fs');
global.lx = {
    config: { 'singer.sourcePriority': ['tx'], 'subsonic.onlineSearchMode': 'merge' },
    dataPath: '/server/data', userPath: '/server/data/users'
};
fs.mkdirSync(global.lx.userPath, { recursive: true });
const { subsonicHandler: api } = require('./server/server/integrations/subsonic');
const local = require('./server/server/music/subsonicLocal');
const sdk = require('./server/modules/utils/musicSdk').default;
const artist = '周杰伦';
const album = '七里香';
const favorite = { id: '42', source: 'tx', name: artist, picUrl: 'https://example.invalid/pic' };
const song = {
    id: 'kw_1', songmid: '1', source: 'kw', name: '搁浅', interval: '04:00',
    singer: artist, meta: { albumName: album, albumId: '4533' }
};
const files = ['搁浅', '乱舞春秋', '乱舞春秋', '搁浅 (Live)'].map((title, i) => ({
    title, artist, album, albumArtist: i === 1 ? 'Jay Chou' : '周杰倫', id: 'local_' + i,
    artistId: i === 1 ? 'lart_alias' : 'lart_jay', albumId: i === 1 ? 'lalb_cache' : 'lalb_music',
    duration: i === 0 ? 240 : 279, platformId: i === 0 ? song.id : undefined,
    year: 2004, track: i, discNumber: 1, filename: i + '.flac', mtime: 1
}));
const lists = { defaultList: [song], loveList: [song], userList: [] };
require('./server/user').getUserSpace = () => ({ listManage: { getListData: async () => lists } });
local.getLocalTracks = async () => files;
local.readLocalState = () => ({ starred: { lart_jay: '2026-01-01T00:00:00Z' }, playlists: {} });
api.getSubsonicListData = async () => lists;
api.getLibraryData = async (_, type) => type === 'artists' ? [favorite] : [];
api.getUserSubsonicMeta = async () => ({ starredAlbums: [], starredArtists: ['art_tx_42'], starredArtistNames: [artist] });
api.cacheOnlineSong = () => {};
api.findMusicById = async () => null;
api.fetchOnlineSearchSongs = async () => [];
api.fetchOnlineSearchArtists = async () => [{ id: 'art_wy_9', name: 'Jay Chou', albumCount: 7 }];
const online = { id: 'alb_tx_full', name: album, artist, artistId: 'art_tx_42', songCount: 10, year: 2004 };
api.fetchOnlineSearchAlbums = async () => [
    online, { ...online, id: 'alb_kg_full', artist: '周杰倫' },
    { ...online, id: 'alb_tx_other', artist: '歌手乙', artistId: 'art_tx_77' },
    { ...online, id: 'alb_tx_new', year: 2024 },
    { ...online, id: 'alb_tx_live', name: '七里香 (Live)' }
];
sdk.tx.extendDetail.getArtistAlbums = async () => ({ list: [{ id: 'full', name: album, singerName: artist, total: 10, publishTime: '2004-08-03' }] });
const extra = { ...song, source: 'tx', id: 'tx_2', songmid: '2', name: '园游会' };
sdk.tx.extendDetail.getArtistSongs = async () => ({ list: [extra] });
sdk.kw.extendDetail.getAlbumSongs = async () => ({ name: album, artistName: artist, list: [song, extra] });

async function call(method, args = {}, format = 'json') {
    let body;
    const res = { setHeader() {}, end(value) { body = value; } };
    const p = new URLSearchParams({ albumCount: 20, artistCount: 20, songCount: 0, ...args });
    if (['handleGetArtists', 'handleGetIndexes', 'handleGetStarred'].includes(method))
        await api[method](res, 'test', format);
    else if (method.startsWith('get'))
        assert(await api.handleLocalRequest({}, res, 'test', p, format, method));
    else
        await api[method](res, 'test', p, format, method === 'handleGetAlbumList' || undefined);
    return format === 'json' ? JSON.parse(body)['subsonic-response'] : body;
}

async function main() {
    const search = async args => (await call('handleSearch', args)).searchResult3;
    const library = await search({});
    assert.deepEqual(library.album.map(a => a.id), ['alb_kw_4533']);
    assert.equal(library.album[0].songCount, 3);
    assert.deepEqual(library.artist.map(a => a.id), ['art_tx_42']);
    const found = await search({ query: artist });
    assert.deepEqual(found.artist.map(a => a.id), ['art_tx_42']);
    assert.equal(found.artist[0].artistImageUrl, favorite.picUrl);
    assert(found.artist[0].starred);
    const linked = await search({ query: album, songCount: 10 });
    assert.equal(linked.song.length, 3);
    assert(linked.song.every(s => s.albumId === 'alb_kw_4533' && s.artistId === 'art_tx_42'));
    const sync = await search({ songCount: 10 });
    assert.equal(sync.song.length, 3);
    assert(sync.song.every(s => s.albumId === 'alb_kw_4533' && s.artistId === 'art_tx_42'));
    assert.equal(found.album.length, 4);
    assert.equal(found.album[0].songCount, 10);
    assert.equal(found.album[0].artistId, 'art_tx_42');
    assert.equal((await search({ query: 'Jay Chou' })).artist[0].id, 'art_tx_42');
    const second = await search({ query: album, albumOffset: 1, albumCount: 1 });
    assert.equal(second.album[0].artist, '歌手乙');
    assert.equal(((await call('handleSearch', {}, 'xml')).match(/<album /g) || []).length, 1);
    const artists = (await call('handleGetArtists')).artists.index.flatMap(i => i.artist);
    assert.equal(artists.length, 1);
    assert(artists[0].starred);
    assert.equal(artists[0].songCount, 3);
    assert.equal(artists[0].albumCount, 1);
    assert.equal((await call('handleGetIndexes')).indexes.child.flatMap(i => i.artist).length, 1);
    assert.equal((await call('handleGetStarred')).starred2.artist.length, 1);
    assert.equal((await call('handleGetAlbumList', { type: 'alphabeticalByName' })).albumList2.album.length, 1);
    for (const id of ['artist_周杰伦', 'art_tx_42']) {
        const page = (await call('handleGetArtist', { id })).artist;
        assert.equal(page.album.length, 1);
        assert(page.starred);
        assert.deepEqual(page.song.map(s => s.title).sort(), ['园游会', '搁浅', '搁浅 (Live)', '乱舞春秋'].sort());
    }
    const detail = async () => (await call('handleGetAlbum', { id: 'alb_kw_4533' })).album;
    const complete = await detail();
    assert.equal(complete.song.length, 4);
    assert(complete.song.every(s => s.albumId === complete.id));
    sdk.kw.extendDetail.getAlbumSongs = async () => ({ list: [] });
    assert.equal((await detail()).song.length, 3);
    for (const id of ['lalb_cache', 'lalb_music']) {
        const localAlbum = (await call('getAlbum', { id })).album;
        assert.equal(localAlbum.song.length, 3);
        assert(localAlbum.song.every(s => s.id.startsWith('local_')));
    }
    const nas = await search({ query: 'local:七里香' });
    assert.equal(nas.album.length, 1);
    assert(nas.album[0].id.startsWith('lalb_'));
    assert.equal((await call('getArtist', { id: 'lart_alias' })).artist.album.length, 1);
    api.fetchOnlineSearchArtists = async () => [{ id: 'art_tx_99', name: artist }];
    assert.equal((await search({ query: artist })).artist.length, 2);
    sdk.tx.extendDetail.getArtistDetail = async () => ({ name: '周杰倫' });
    sdk.tx.extendDetail.getArtistSongs = async () => ({ list: [] });
    sdk.tx.extendDetail.getArtistAlbums = async () => ({ list: [] });
    const other = (await call('handleGetArtist', { id: 'art_tx_99' })).artist;
    assert.equal(other.songCount, 0);
    assert(!other.starred);
    const catalog = require('./server/server/integrations/catalog');
    assert.equal(catalog.year(Date.UTC(2004, 7, 3)), 2004);
    const duplicates = [0, 5, 6].map((offset, i) => ({ ...song, id: 'wy_' + i, interval: 240 + offset }));
    assert.deepEqual(catalog.songs(duplicates, api.parseDuration).map(s => s.id), ['wy_0', 'wy_2']);
    for (const fields of [{ artist: '群星' }, { name: '未知专辑' }, { artist: '' }]) {
        const items = ['alb_tx_a', 'alb_kw_b'].map(id => ({ ...online, ...fields, id }));
        assert.equal(catalog.albums(items, api.parseDuration).length, 2);
    }
    console.log('Subsonic artist and album merging passed');
}
main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
