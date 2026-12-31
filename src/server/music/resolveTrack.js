'use strict';
const { sameSong, matchScore, recordingSignature, durationSeconds } = require('../integrations/recording');
const musicSdk = require('../../modules/utils/musicSdk/index.js').default;
const api = require('../sources/userApi');
const { getDownloadQualityCandidates, capQuality } = require('./downloadQuality');

const platforms = ['tx', 'wy', 'kw', 'kg', 'mg'];
const searches = new Map();

async function search(source, query, username) {
    if (!api.isSourceSupported(source, username) || !musicSdk[source]?.musicSearch?.search) return [];
    const key = JSON.stringify([username, source, query]);
    const now = Date.now();
    const cached = searches.get(key);
    if (cached?.expires > now) return cached.result;
    for (const [k, entry] of searches) if (entry.expires <= now) searches.delete(k);
    let timer;
    const result = Promise.race([
        Promise.resolve().then(() => musicSdk[source].musicSearch.search(query, 1, 20)),
        new Promise(resolve => { timer = setTimeout(resolve, 5000); })
    ]).then(data => Array.isArray(data?.list) ? data.list : [], () => []).finally(() => clearTimeout(timer));
    searches.set(key, { result, expires: now + 60000 });
    const rows = await result;
    if (!rows.length && searches.get(key)?.result === result) searches.delete(key);
    return rows;
}

async function alternatives(song, username, policy) {
    if (!durationSeconds(song.interval) || !recordingSignature(song.name, song.singer)) return [];
    const order = policy.sourceFallbackMode === 'preferred_order' ? policy.preferredFallbackSources || [] : platforms;
    const sources = [...new Set(order)].filter(s => s !== song.source && platforms.includes(s));
    const groups = await Promise.all(sources.map(async source => {
        const lookup = async query => (await search(source, query, username)).filter(row => sameSong(row, song, policy.strictMatch));
        let rows = await lookup(song.name + ' ' + song.singer);
        if (!rows.length && source === 'tx') rows = await lookup(song.name);
        const seen = new Set();
        return rows
            .sort((a, b) => matchScore(b, song) - matchScore(a, song))
            .flatMap(row => {
                const mid = String(row.songmid || row.meta?.songId || row.id || '').replace(new RegExp('^' + source + '_'), '');
                if (!mid || seen.has(mid)) return [];
                seen.add(mid);
                return [{ ...row, source, songmid: mid, id: source + '_' + mid, strictMatch: policy.strictMatch === true,
                    interval: song.interval, meta: { ...row.meta, interval: song.interval, songId: row.meta?.songId || mid } }];
            });
    }));
    return groups.flat();
}

async function* candidates(song, qualities, username, policy) {
    const sourceFirst = policy.fallbackPriority === 'source_first';
    if (sourceFirst) {
        for (const quality of qualities) yield { track: song, quality };
    }
    let matches;
    for (const quality of qualities) {
        if (!sourceFirst) yield { track: song, quality };
        if (policy.sourceFallbackMode === 'original_only') continue;
        matches ??= await alternatives(song, username, policy);
        for (const track of matches) yield { track, quality };
    }
}

async function resolveTrack(song, requested, username, policy = {}) {
    const qualities = policy.qualities || (policy.allowQualityFallback === false ?
        [capQuality(requested)] : getDownloadQualityCandidates(requested));
    const sequence = candidates(song, qualities, username, policy);
    const next = async () => {
        let lastError;
        while (true) {
            policy.signal?.throwIfAborted();
            const { value, done } = await sequence.next();
            policy.signal?.throwIfAborted();
            if (done) break;
            const { track, quality } = value;
            if (policy.accept && !policy.accept(track, quality)) continue;
            try {
                const result = await api.callUserApiGetMusicUrl(track.source, track, quality, username, undefined,
                    policy.autoSwitchCustom !== false);
                if (!result?.url || result.isLossyDowngrade || (result.type && result.type !== quality)) continue;
                if (policy.verify && !await policy.verify(result.url, track)) continue;
                return { url: result.url, quality, songInfo: track, requestedSource: song.source,
                    downloadSource: require('./fileCache').detectDownloadSource(result.url, track.source),
                    sourceName: result.sourceName, retry: next };
            } catch (err) {
                if (err.name === 'AbortError') throw err;
                lastError = err;
            }
        }
        throw new Error('Could not resolve music URL: ' + (lastError?.message || '没有符合原曲与音质要求的音源'));
    };
    return next();
}

async function saveRecording(resolved, signal, save) {
    while (true) {
        signal?.throwIfAborted();
        try {
            return await save(resolved);
        } catch (error) {
            if (error.code !== 'RECORDING_MISMATCH' || !resolved.retry || signal?.aborted) throw error;
            resolved = await resolved.retry();
        }
    }
}

module.exports = { resolveTrack, saveRecording };
