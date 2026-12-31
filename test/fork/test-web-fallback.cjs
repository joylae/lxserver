const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const js = fs.readFileSync('public/music/app.js', 'utf8');
const window = {};
for (const file of ['player/quality.js', 'library/song_merge.js'])
    vm.runInNewContext(fs.readFileSync('public/music/js/' + file, 'utf8'), { window, console });
const song = { source: 'wy', songmid: '1', id: 'wy_1', name: '小兔买鱼', singer: '贝瓦儿歌', interval: '01:18', types: ['128k'] };
const qq = { ...song, source: 'tx', id: 'tx_2', songmid: '2', singer: '贝瓦儿歌官方', interval: '01:17' };
const wrong = { ...qq, id: 'tx_3', name: '小兔买鱼 (Remix)' };
const attempts = [];
let cache, winner;
const settings = { preferServerCache: true, preferredQuality: 'flac', playbackErrorPriority: 'platform,quality,next' };
const scope = {
    window, settings, getMergeSourcePriority: () => ['kw', 'tx', 'wy'], API_BASE: '', getUserAuthHeaders: () => ({}),
    fetchCustomSources: async () => [{ enabled: true, status: 'success', supportedSources: ['wy', 'tx'] }],
    fetch: async url => ({ json: async () => ({ list: !url.includes('source=tx') || url.includes('%20') ? [wrong] : [wrong, qq] }) }),
    console: { log() {}, warn() {} }, resolvePlaybackCache: async () => cache,
    checkPlaybackStillCurrent() {}, getSourceName: s => s,
    fetchSongUrl: async (track, quality) => {
        assert.equal(track.name, song.name);
        assert.equal(track.interval, song.interval);
        const key = track.source + '/' + quality;
        attempts.push(key);
        if ([winner].flat().includes(key)) return { url: key, quality };
        if (quality === 'flac' && track.source === 'wy') return { url: 'lossy', quality: 'lossy' };
        throw new Error('unavailable');
    }
};
const [play, download] = vm.runInNewContext(js.slice(js.indexOf('async function resolveSongUrl('),
    js.indexOf('function getSourceName(')) + '\n[resolveSongUrl,resolveDownloadSongUrl]', scope);
async function recoverOrder(steps) {
    const state = { originalSong: song, currentSong: song, originalQuality: 'flac', currentQuality: 'flac',
        triedQualities: ['flac'], triedPlatforms: [song.source], currentStepIndex: 0, steps };
    const retries = [];
    const recover = vm.runInNewContext(js.slice(js.indexOf('async function runRecoveryFlow('),
        js.indexOf('async function playSong(')) + '\nrunRecoveryFlow', {
        ...scope, currentRecoveryState: state, settings: { preferServerCache: false, enableAutoSwitchApiSource: false },
        restorePlaybackSession: async () => false, RecoveryToast: { show() {}, markStepFailed() {}, error() {} },
        updatePlayButton() {}, setPlayerStatus() {},
        findOtherSourceMatches: async () => [qq],
        playSong: (track, index, quality) => {
            retries.push(track.source + '/' + quality);
            if (!state.triedPlatforms.includes(track.source)) state.triedPlatforms.push(track.source);
        }
    });
    for (let i = 0; i < 8; i++) await recover(new Error('unavailable'));
    return retries;
}
async function main() {
    const prefetch = vm.runInNewContext(js.slice(js.indexOf('const prefetchManager = {'),
        js.indexOf('prefetchManager.init();')) + '\nprefetchManager', {
        ...scope, cleanSongData: s => s, Audio: class { load() {} }
    });
    prefetch.set(song, 'flac', { url: 'tx/flac', quality: 'flac' });
    assert.equal(prefetch.get(song, 'flac').url, 'tx/flac');
    settings.playbackErrorPriority = 'quality,platform,next';
    assert.equal(prefetch.get(song, 'flac'), null);
    settings.playbackErrorPriority = 'platform,quality,next';
    assert.deepEqual(await recoverOrder(['degrade', 'switch_platform']),
        ['wy/320k', 'wy/192k', 'wy/128k', 'tx/flac', 'tx/320k', 'tx/192k', 'tx/128k']);
    assert.deepEqual(await recoverOrder(['switch_platform', 'degrade']),
        ['tx/flac', 'wy/320k', 'tx/320k', 'wy/192k', 'tx/192k', 'wy/128k', 'tx/128k']);
    winner = 'tx/flac';
    assert.equal((await download(song, 'flac')).url, winner);
    assert.deepEqual(attempts.splice(0), ['wy/flac', 'tx/flac']);
    winner = 'tx/320k';
    assert.equal((await play(song, 'flac', true)).url, winner);
    assert.deepEqual(attempts.splice(0), ['wy/flac', 'tx/flac', 'wy/320k', 'tx/320k']);
    cache = { url: 'cache', quality: '128k' };
    assert.equal((await play(song, 'flac', true, false, true)).url, winner);
    assert.deepEqual(attempts.splice(0), ['wy/flac', 'tx/flac', 'wy/320k', 'tx/320k']);
    winner = 'wy/flac';
    assert.equal((await download({ ...song, _alternates: [wrong, qq] }, 'flac')).url, winner);
    assert.deepEqual(attempts.splice(0), ['wy/flac']);
    const merged = { ...song, _alternates: [wrong, qq] };
    winner = ['wy/320k', 'tx/flac'];
    settings.playbackErrorPriority = 'quality,platform,next';
    assert.equal((await play(merged, 'flac', true, false, true)).url, 'wy/320k');
    assert.deepEqual(attempts.splice(0), ['wy/flac', 'wy/320k']);
    cache = null;
    assert.equal((await play(song, 'flac', true)).url, 'wy/320k');
    assert.equal((await download(merged, 'flac')).url, 'wy/320k');
    assert.deepEqual(attempts.splice(0), ['wy/flac', 'wy/320k', 'wy/flac', 'wy/320k']);
    await assert.rejects(play(merged, 'flac', false, false, true));
    assert.deepEqual(attempts.splice(0), ['wy/flac']);
    winner = 'tx/flac';
    assert.equal((await download(song, 'flac')).url, winner);
    assert.deepEqual(attempts.splice(0), ['wy/flac', 'wy/320k', 'wy/192k', 'wy/128k', 'tx/flac']);
    settings.enableAutoDegradeQuality = false;
    assert.equal((await play(merged, 'flac', true)).url, winner);
    assert.deepEqual(attempts.splice(0), ['wy/flac', 'tx/flac']);
    settings.enableAutoDegradeQuality = true;
    settings.playbackErrorPriority = 'platform,quality,next';
    const kw = { ...qq, id: 'kw_4', source: 'kw', songmid: '4' };
    winner = ['wy/320k', 'kw/flac', 'tx/flac'];
    assert.equal((await download({ ...song, _alternates: [kw, qq] }, 'flac')).url, 'kw/flac');
    assert.equal((await download({ ...song, _alternates: [qq, kw] }, 'flac')).url, 'tx/flac');
    assert.deepEqual(attempts.splice(0), ['wy/flac', 'kw/flac', 'wy/flac', 'tx/flac']);
    scope.fetchCustomSources = async () => [{ enabled: true, status: 'success', supportedSources: ['wy', 'tx', 'kw'] }];
    scope.fetch = async url => ({ json: async () => ({ list: [url.includes('source=tx') ? qq : kw] }) });
    assert.equal((await play(song, 'flac', true)).url, 'kw/flac');
    scope.getMergeSourcePriority = () => ['tx', 'kw', 'wy'];
    assert.equal((await play(song, 'flac', true)).url, 'tx/flac');
    assert.deepEqual(attempts.splice(0), ['wy/flac', 'kw/flac', 'wy/flac', 'tx/flac']);
    settings.enableAutoSwitchSource = false;
    winner = 'tx/flac';
    await assert.rejects(download({ ...song, _alternates: [qq] }, 'flac'));
    assert(attempts.every(key => key.startsWith('wy/')));
    const payloads = [];
    window.settings = { ...settings, enableAutoDegradeQuality: false, enableAutoSwitchApiSource: false };
    vm.runInNewContext(fs.readFileSync('public/music/js/download/download_manager.js', 'utf8'), {
        ...scope, document: { getElementById: () => null }, setInterval() {}, setTimeout() {},
        sessionStorage: { getItem() {}, setItem() {} }, checkServerCache: async () => ({ exists: false }),
        fetch: async (url, options) => {
            if (options.body) payloads.push(JSON.parse(options.body).tasks[0]);
            return { ok: true, json: async () => ({ data: [] }) };
        }
    });
    await window.SystemDownloadManager.addTasks([{ ...song, isServer: true }]);
    assert.equal(payloads[0].quality, 'flac');
    assert.equal(payloads[0].resolvePolicy.sourceFallbackMode, 'original_only');
    assert.equal(payloads[0].resolvePolicy.allowQualityFallback, false);
    assert.equal(payloads[0].resolvePolicy.autoSwitchCustom, false);
    window.settings = { ...settings, enableAutoSwitchSource: true, playbackErrorPriority: 'quality,platform,next' };
    await window.SystemDownloadManager.addTasks([{ ...qq, isServer: true }]);
    assert.deepEqual([...payloads[1].resolvePolicy.preferredFallbackSources], ['tx', 'kw', 'wy']);
    assert.equal(payloads[1].resolvePolicy.fallbackPriority, 'source_first');
    assert.equal(payloads[1].resolvePolicy.allowQualityFallback, true);
    assert.equal(payloads[1].resolvePolicy.autoSwitchCustom, true);
    console.log('Web recording selection, prefetch, quality order and lower cache passed');
}
main().catch(e => { console.error(e); process.exit(1); });
