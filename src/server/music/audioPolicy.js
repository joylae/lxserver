'use strict';

const http = require('node:http');
const https = require('node:https');
const { getProxyAgent } = require('../../modules/utils/proxy');
const fs = require('node:fs');
const { MusicTagger } = require('music-tag-native');
const { durationSeconds, matchingDuration, recordingSignature, sameVersion } = require('../integrations/recording');

const shortAudio = () => new Error('音源返回了过短的试听片段');
const expectedSeconds = song => durationSeconds(song?.interval) || durationSeconds(song?.meta?.interval);

function validateDuration(seconds, expected, song) {
    if (!(seconds > 0 && expected > 0)) return;
    if (seconds < Math.min(60, expected / 2)) throw shortAudio();
    if (!matchingDuration(seconds, expected, song?.strictMatch)) throw new Error('音频时长与原曲不符');
}

function matchesTags(song, info) {
    const name = song.name || song.meta?.name;
    const singer = song.singer || song.meta?.singer;
    const key = recordingSignature(name, singer);
    if (key && key !== recordingSignature(info.title || name, info.artist || singer)) return false;
    return !info.album || sameVersion(song, { ...song, albumName: info.album });
}

function matchesAudio(song, info) {
    const seconds = expectedSeconds(song);
    return (!seconds || matchingDuration(seconds, info.duration / 1000, song.strictMatch)) && matchesTags(song, info);
}

const measurements = new Map();
function validFile(path, song, stat, requireTags = false) {
    try {
        stat ||= fs.statSync(path);
        let info = measurements.get(path);
        if (!info || info.size !== stat.size || info.mtime !== stat.mtimeMs || info.ino !== stat.ino) {
            const tag = new MusicTagger();
            try {
                tag.loadPath(path);
                info = { size: stat.size, mtime: stat.mtimeMs, ino: stat.ino,
                    duration: tag.duration, title: tag.title, artist: tag.artist, album: tag.album };
            } finally { tag.dispose(); }
            if (measurements.size >= 2048) measurements.delete(measurements.keys().next().value);
            measurements.set(path, info);
        }
        if (requireTags && !recordingSignature(info.title, info.artist)) return false;
        return matchesAudio(song, info);
    } catch { return false; }
}

function inspectTags(prefix, song, expected) {
    const tag = new MusicTagger();
    try {
        try { tag.loadBuffer(prefix); } catch { return; }
        if (song && !matchesTags(song, tag)) throw new Error('音频标签与原曲不符');
        // MP3 duration may be extrapolated from the short range itself.
        if (prefix.toString('ascii', 4, 8) === 'ftyp') validateDuration(tag.duration / 1000, expected, song);
    } finally { tag.dispose(); }
}

async function inspect(response, expected, minimum, song) {
    const headers = response.headers;
    const range = /^bytes 0-(\d+)\/(\d+)$/i.exec(headers['content-range']);
    const size = Number(range?.[2] || (response.statusCode === 200 && headers['content-length']));
    const reported = Number(headers['content-duration'] || headers['x-content-duration']);
    if (Number.isFinite(reported)) validateDuration(reported, expected, song);

    const limit = Math.min(range ? Number(range[1]) + 1 : size || Infinity, minimum, 32768);
    let prefix = Buffer.alloc(0);
    let bytes = 0;
    for await (const chunk of response) {
        bytes += chunk.length;
        if (prefix.length < limit) {
            prefix = Buffer.concat([prefix, chunk.subarray(0, limit - prefix.length)]);
            if (prefix.length < limit || prefix.length < 42) continue;
            inspectTags(prefix, song, expected);
        }
        if (prefix.length < 42) throw shortAudio();
        const head = prefix.toString('ascii', 0, 4);
        if (head === 'fLaC') {
            const rate = prefix.readUIntBE(18, 3) >>> 4;
            const samples = (prefix[21] & 15) * 2 ** 32 + prefix.readUInt32BE(22);
            if (rate && samples) {
                validateDuration(samples / rate, expected, song);
                return 'flac';
            }
        }
        const id3 = head.startsWith('ID3');
        const tags = id3 ? 10 + prefix.subarray(6, 10).reduce((n, b) => n * 128 + (b & 127), 0) : 0;
        if (size && size - tags < minimum) throw shortAudio();
        if (size || bytes >= minimum) {
            if (head === 'fLaC') return 'flac';
            return id3 || (prefix[0] === 255 && (prefix[1] & 224) === 224) ? 'lossy' : '';
        }
    }
    if (prefix.length < 42 || (size || bytes) < minimum) throw shortAudio();
    return '';
}

async function probeTrack(url, expected, timeoutMs, song) {
    const signal = AbortSignal.timeout(timeoutMs);
    // A 206 Content-Length describes just the range. With no known total, read at most
    // 240 KB for a regular song, reducing the threshold for short tracks.
    const minimum = Math.ceil((expected > 60 ? 60 : expected / 2) * 4000);
    for (let redirects = 0; redirects <= 5; redirects++) {
        const parsed = new URL(url);
        if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error('Unsupported audio URL');
        const agent = await getProxyAgent(url, 'music');
        const client = parsed.protocol === 'https:' ? https : http;
        const response = await new Promise((resolve, reject) => {
            client.get(parsed, {
                signal, agent, headers: {
                    Range: 'bytes=0-' + (minimum - 1), 'Accept-Encoding': 'identity',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                    Referer: parsed.origin
                }
            }, resolve).once('error', reject);
        });
        try {
            const status = response.statusCode;
            if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
                url = new URL(response.headers.location, url).href;
                continue;
            }
            const headers = { get: name => response.headers[name.toLowerCase()] || '' };
            const codec = (status === 200 || status === 206) && await inspect(response, expected, minimum, song);
            return { status, url, headers, codec };
        } finally {
            response.destroy();
        }
    }
    throw new Error('Too many music URL redirects');
}

async function usableCloudTrack(url, seconds, quality, song) {
    if (!seconds) return false;
    const { probeReturnedMusicUrl } = require('../sources/userApi');
    // 网盘代理直链冷启动 Range 探测常需 2-3 秒，放宽至 6 秒避免误判回源在线接口。
    const hit = await probeReturnedMusicUrl(url, quality, 'OpenList', { seconds, song, timeoutMs: 6000 });
    return hit.ok && !hit.isLossyDowngrade;
}

function serveAtBitrate(req, res, file) {
    if (!req.url?.startsWith('/api/music/') || !req.url.includes('playKbps=')) return false;
    const bitrate = new URL(req.url, 'http://localhost').searchParams.get('playKbps');
    if (!['128', '192', '320'].includes(bitrate) || !/\.(flac|wav|mp3|m4a|aac|ogg|opus)$/i.test(file)) return false;
    if (req.method === 'HEAD') {
        res.writeHead(200, { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-store' });
        res.end();
        return true;
    }
    const { subsonicHandler } = require('../integrations/subsonic');
    subsonicHandler.transcodeStream(req, res, file, Number(bitrate), 'json', 0, 'mp3')
        .catch(() => {
            if (!res.headersSent) res.writeHead(503);
            res.end();
        });
    return true;
}

function upgradeOnPlay(req, res, username, song, quality, actual) {
    const cfg = global.lx.config;
    const tiers = require('./downloadQuality').DOWNLOAD_QUALITY_PRIORITY;
    const wanted = tiers.indexOf(quality);
    if (!cfg['subsonic.cacheOnPlay'] || req.method === 'HEAD' || wanted < 0 || tiers.indexOf(actual) <= wanted) return;
    const { canUpgradeForAccount, sanitizeCacheUpgradeSong } = require('./cacheUpgrade');
    const songInfo = sanitizeCacheUpgradeSong(song);
    if (!songInfo || !canUpgradeForAccount(username)) return;
    res.once('pipe', input => {
        if (Number(res.getHeader('Content-Length')) < 1024) return;
        input.once('data', () => {
            if (res.destroyed) return;
            try {
                require('../task/serverDownloadQueue').enqueue(username, [{
                    cacheUpgrade: true, quality, songInfo,
                    enableAutoSwitchApiSource: cfg['subsonic.source.autoSwitchCustom'] !== false
                }]);
            } catch {
                console.warn('[Subsonic] 无法提交缓存音质升级任务');
            }
        });
    });
}

module.exports = { matchesAudio, validFile, upgradeOnPlay, expectedSeconds, probeTrack, usableCloudTrack, serveAtBitrate };
