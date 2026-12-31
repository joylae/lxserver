'use strict';
const { toSimplified } = require('../utils/zhConvert');
const artist = require('./artist.cjs');
const { recordingSignature, durationSeconds, matchingDuration } = require('./recording');
const local = require('../music/subsonicLocal');

const text = value => toSimplified(String(value || '').normalize('NFKC').trim().toLowerCase()).replaceAll('倫', '伦');
const artistKey = value => artist(text(value));
const titleKey = value => text(value).replace(/\s+/g, ' ');
const unknown = /^(?:unknown(?:artist|album)?|未知歌手|未知专辑|群星|variousartists|lxmusic)$/;
const source = id => /^art_([^_]+)_/.exec(id)?.[1];

function year(value) {
    const raw = parseInt(value, 10);
    const y = raw > 1e9 ? new Date(raw < 1e11 ? raw * 1000 : raw).getUTCFullYear() : raw;
    return y >= 1000 && y < 10000 ? y : undefined;
}

function groups(rows, album) {
    const byKey = new Map();
    const result = [];
    const byId = new Map();
    for (const row of rows) {
        if (row.id && byId.has(row.id)) {
            byId.get(row.id).push(row);
            continue;
        }
        const credit = artistKey(album ? row.artist : row.name);
        const title = album ? titleKey(row.name || row.title) : '';
        const missing = !credit || unknown.test(credit) || row.id?.startsWith('alb_tx_playlist_') ||
            (album && (!title || unknown.test(title.replaceAll(' ', ''))));
        const key = missing ? row.id : JSON.stringify([credit, title]);
        const matches = byKey.get(key) || [];
        const release = album && year(row.year);
        const id = album ? row.artistId : row.id;
        const platform = source(id);
        // 同一平台明确给出不同的歌手 ID 时，不能靠另一条缺少 ID 的记录把两人合并。
        let group = matches.find(g => (!release || !g.year || g.year === release) &&
            (!platform || !g.ids.has(platform) || g.ids.get(platform) === id));
        if (!group) {
            group = { rows: [], ids: new Map() };
            matches.push(group);
            byKey.set(key, matches);
            result.push(group.rows);
        }
        if (release) group.year = release;
        if (platform) group.ids.set(platform, id);
        group.rows.push(row);
        if (row.id) byId.set(row.id, group.rows);
    }
    return result;
}

function representative(rows, redirects) {
    const rank = row => {
        if (/^(art|alb)_/.test(row.id)) return row.starred ? 4 : 3;
        if (/^l(art|alb)_/.test(row.id)) return row.starred ? 1 : 0;
        return 2;
    };
    const best = rows.reduce((a, b) => rank(b) > rank(a) ? b : a);
    if (redirects) for (const row of rows) redirects.set(row.id, best.id);
    const star = rows.find(row => row.starred);
    return star ? { ...best, starred: star.starred } : { ...best };
}

function songGroups(rows) {
    const result = [];
    const byId = new Map();
    const byName = new Map();
    const rank = m => {
        const file = m.meta?.localTrack;
        if (!file) return Infinity;
        return /\.flac$/i.test(file.filename) ? 10000 : Number(file.bitRate) || 0;
    };
    for (const m of rows) {
        const linked = m.meta?.localTrack?.platformId || m.id;
        const duration = durationSeconds(m.meta?.localTrack?.duration || m.interval);
        const key = duration && recordingSignature(m.name, m.singer);
        const matches = key && byName.get(key) || [];
        let group = (linked && byId.get(linked)) || matches.find(g =>
            matchingDuration(g.min, duration) && matchingDuration(g.max, duration));
        if (!group) {
            group = { music: m, members: [], min: duration, max: duration };
            result.push(group);
            if (key) {
                matches.push(group);
                byName.set(key, matches);
            }
        }
        if (rank(m) > rank(group.music)) group.music = m;
        group.members.push(m);
        if (linked) byId.set(linked, group);
        if (duration) {
            group.min = Math.min(group.min || duration, duration);
            group.max = Math.max(group.max, duration);
        }
    }
    return result;
}

function songs(rows) {
    return songGroups(rows).map(g => g.music);
}

function preferredSongs(rows, preferred) {
    if (!preferred.length) return songs(rows);
    return playlistView([...preferred, ...rows])(rows).songs;
}

function additions(existing, incoming) {
    const current = new Set(existing);
    return songGroups([...existing, ...incoming])
        .filter(group => !group.members.some(m => current.has(m))).map(group => group.music);
}

function entries(rows) {
    const original = new Map(rows.map(row => [row.music, row]));
    return songs(rows.map(row => row.music)).map(m => original.get(m));
}

function playlistView(visible) {
    const byId = new Map();
    for (const group of songGroups(visible)) {
        for (const m of group.members) byId.set(m.id, group);
    }
    return (rows, playlistId) => {
        const daily = playlistId?.startsWith('daily_');
        const selected = new Map();
        for (const m of rows) {
            const group = byId.get(m.id);
            if (!group) continue;
            const music = daily ? m : group.music;
            if (!selected.has(music.id)) selected.set(music.id, { music, ids: [] });
            selected.get(music.id).ids.push(m.id);
        }
        const groups = [...selected.values()];
        const remove = (indexes, ids) => {
            const targets = new Set([...indexes.map(i => groups[i].music.id), ...ids.map(id => daily ? id : byId.get(id)?.music.id ?? id)]);
            return new Set(groups.filter(g => targets.has(g.music.id)).flatMap(g => g.ids));
        };
        const insertAt = (index, remaining) => {
            const keep = new Set(remaining);
            const next = groups.filter(g => keep.has(g.ids[0]))[index];
            return next ? remaining.indexOf(next.ids[0]) : remaining.length;
        };
        return { songs: groups.map(g => g.music), remove, insertAt };
    };
}

function albumId(m) {
    if (m.meta?.localTrack) return m.meta.localTrack.albumId;
    const mid = m.albumMid || m.album?.mid || m.meta?.albumId || m.albumId || m.album?.id;
    if (mid) return 'alb_' + m.source + '_' + mid;
    const name = m.meta?.albumName || m.albumName || m.album?.name || m.name;
    return 'album_' + Buffer.from(name + '__' + m.singer).toString('base64url').slice(0, 24);
}

function byAlbum(musics) {
    const map = new Map();
    for (const m of musics) {
        const id = albumId(m);
        if (!map.has(id)) map.set(id, []);
        map.get(id).push(m);
    }
    return map;
}

function albumTracks(target, saved, files) {
    const rows = [target];
    const title = titleKey(target.name);
    for (const m of [...saved, ...files.map(local.localMusic)]) {
        const file = m.meta?.localTrack;
        const name = m.meta?.albumName || m.albumName || m.album?.name;
        const id = albumId(m);
        if (id === target.id || titleKey(name) === title) {
            rows.push({
                id, name, artist: file?.albumArtist || m.singer, year: file?.year || m.year, music: m,
                artistId: m.singerId ? 'art_' + m.source + '_' + m.singerId : undefined
            });
        }
    }
    return groups(rows, true)[0].slice(1).map(row => row.music);
}

function albums(rows, parseDuration, tracks, redirects) {
    return groups(rows, true).map(group => {
        const out = representative(group, redirects);
        if (group.length === 1 && !tracks) return out;
        const list = tracks ? songs(group.flatMap(a => tracks.get(a.id) || []), parseDuration) : [];
        const count = Math.max(...group.map(a => a.id?.startsWith('lalb_') && tracks ? 0 : Number(a.songCount) || 0));
        out.songCount = Math.max(count, list.length);
        if (list.length && list.length >= count)
            out.duration = list.reduce((sum, m) => sum + parseDuration(m.interval), 0);
        if (!out.year) out.year = group.find(a => a.year)?.year;
        if (group.some(a => a.playCount)) {
            out.playCount = group.reduce((n, a) => n + (a.playCount || 0), 0);
            out.created = group.map(a => a.created).sort().at(-1);
        }
        return out;
    });
}

function artists(rows, parseDuration, redirects) {
    return groups(rows, false).map(group => {
        const out = representative(group, redirects);
        if (out.songs) {
            out.songs = songs(group.flatMap(a => a.songs), parseDuration);
            out.songCount = out.songs.length;
            out.albumKeys = new Set(group.flatMap(a => [...a.albumKeys]).map(titleKey));
            if (!out.picUrl) out.picUrl = group.find(a => a.picUrl)?.picUrl;
        } else if (group.length > 1) {
            out.albumCount = Math.max(...group.map(a => a.albumCount || 0));
            out.songCount = Math.max(...group.map(a => a.songCount || 0)) || undefined;
            if (!out.artistImageUrl) out.artistImageUrl = group.find(a => a.artistImageUrl)?.artistImageUrl;
        }
        return out;
    });
}

function localGroup(tracks, id) {
    const album = id.startsWith('lalb_');
    const rows = album ? local.localAlbums(tracks) : local.localArtists(tracks);
    const group = groups(rows, album).find(items => items.some(row => row.id === id));
    const ids = new Set(group?.map(row => row.id));
    return tracks.filter(t => ids.has(album ? t.albumId : t.artistId));
}

function localAlbums(files, parseDuration) {
    return albums(local.localAlbums(files), parseDuration, byAlbum(files.map(local.localMusic)));
}

module.exports = { artistKey, year, groups, artists, albums, songs, entries, playlistView, preferredSongs, additions, albumId, byAlbum, albumTracks, localGroup, localAlbums };
