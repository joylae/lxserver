'use strict';
const { toSimplified } = require('../utils/zhConvert');
const artist = require('./artist.cjs');
const MAX_DURATION_DELTA = 5;
const STRICT_DURATION_DELTA = 4;
const MAX_DURATION_SECONDS = 7 * 24 * 60 * 60;
const fold = value => toSimplified(value.normalize('NFKC').toLowerCase()).replaceAll('倫', '伦');
const compact = text => text.replace(/[\s·・,，.。!！?？:：;；'"‘’“”《》<>【】[\]()（）\-_/\\]/g, '');

function normalizedArtists(singer) {
    if (typeof singer !== 'string' || singer.length > 512) return [];
    return fold(singer).split(/[、,，/&／|;；]+| feat\.? | ft\.? /).map(part => {
        const plain = part.replace(/[(\[【](.*?)[)\]】]/g, (all, alias, offset) =>
            offset && artist(part.slice(0, offset)) === artist(alias) ? '' : all);
        const key = artist(compact(plain));
        return key === '贝瓦儿歌官方' ? '贝瓦儿歌' : key;
    }).filter(Boolean);
}

function primaryArtistKey(singer) {
    const names = normalizedArtists(singer);
    if (!names.length || names.some(s => /^(unknown(artist)?|未知歌手|群星|variousartists|lxmusic)$/.test(s)))
        return '';
    return names[0];
}

function recordingSignature(name, singer) {
    if (typeof name !== 'string' || typeof singer !== 'string' || name.length > 512 || singer.length > 512)
        return null;
    const title = compact(fold(name));
    const names = normalizedArtists(singer);
    if (!title || !names.length || names.some(s => /^(unknown(artist)?|未知歌手|群星|variousartists|lxmusic)$/.test(s)))
        return null;
    return JSON.stringify([title, [...new Set(names)].sort()]);
}

const durationSeconds = (interval) => {
    const bounded = (seconds) => seconds > 0 && seconds <= MAX_DURATION_SECONDS ? seconds : 0;
    if (typeof interval === 'number')
        return bounded(interval);
    if (typeof interval !== 'string' || interval.length > 40)
        return 0;
    const text = interval.trim();
    if (/^\d+(?:\.\d+)?$/.test(text))
        return bounded(Number(text));
    const parts = text.split(':');
    if (parts.length < 2 || parts.length > 3 || !/^\d+$/.test(parts[0]) ||
        !parts.slice(1).every((part, i) => (i === parts.length - 2 ? /^\d{1,2}(?:\.\d+)?$/ : /^\d{1,2}$/).test(part) && Number(part) < 60))
        return 0;
    return bounded(parts.reduce((total, part) => total * 60 + Number(part), 0));
};
const matchingDuration = (a, b, strictMatch = false) => a > 0 && b > 0 &&
    Math.abs(a - b) <= (strictMatch === true ? STRICT_DURATION_DELTA : MAX_DURATION_DELTA);

const albumOf = song => song?.albumName || song?.meta?.albumName || song?.album?.name || song?.album || '';
const variants = [
    /舞曲版|混音版|電音版|电音版|\b(?:dj|remix|mix|dance (?:mix|ver(?:sion)?))\b/i,
    /现场版|演唱会|\b(?:live|concert|unplugged)\b/i,
    /伴奏|纯音乐|卡拉ok|\b(?:instrumental|karaoke|off vocal)\b/i,
    /翻唱|\b(?:cover|tribute)\b/i,
    /加速版|降调版|变速版|\b(?:sped up|nightcore|slowed)\b/i
];

function sameVersion(a, b) {
    const info = song => fold([song?.name, song?.subtitle, song?.meta?.subtitle, albumOf(song)].join(' '));
    const left = info(a), right = info(b);
    return variants.every(pattern => pattern.test(left) === pattern.test(right));
}

function sameSong(a, b, strictMatch = false) {
    const key = recordingSignature(a?.name, a?.singer);
    return !!key && key === recordingSignature(b?.name, b?.singer) &&
        matchingDuration(durationSeconds(a.interval), durationSeconds(b.interval), strictMatch) && sameVersion(a, b);
}

function matchScore(candidate, song) {
    if (!sameSong(candidate, song)) return -1;
    const album = compact(fold(String(albumOf(song))));
    const sameAlbum = album && album === compact(fold(String(albumOf(candidate))));
    return MAX_DURATION_DELTA - Math.abs(durationSeconds(candidate.interval) - durationSeconds(song.interval)) +
        (sameAlbum ? MAX_DURATION_DELTA + 1 : 0);
}

module.exports = { MAX_DURATION_DELTA, recordingSignature, primaryArtistKey, durationSeconds, matchingDuration, sameVersion, sameSong, matchScore };
