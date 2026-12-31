const assert = require('node:assert/strict');
const fs = require('node:fs');

const higher = ['master', 'atmos_plus', 'atmos', 'hires', 'flac24bit'];
const priority = ['flac', '320k', '192k', '128k'];
const song = {
    source: 'wy', songmid: '42', types: [...higher, '320k', '128k'].map(type => ({ type })),
    _alternates: [{ source: 'tx', meta: { _qualitys: { master: {}, flac: {} } } }]
};

async function main() {
    global.window = {};
    require('/server/public/music/js/player/quality.js');
    const player = window.QualityManager;
    delete global.window;
    assert.deepEqual(player.QUALITY_PRIORITY, priority);
    assert.deepEqual(player.getSelectableQualities(song), ['128k', '320k', 'flac']);
    assert.deepEqual(player.getSelectableQualities({ source: 'tx' }), ['128k', '320k', 'flac']);
    assert.equal(player.getBestQuality(song, '320k'), '320k');
    assert.equal(player.getBestQuality({ types: ['master', '320k'] }, 'flac'), '320k');
    assert.equal(player.getNextLowerQuality('flac', song), '320k');
    const html = fs.readFileSync('/server/public/music/index.html', 'utf8');
    for (const id of ['quality-select', 'lm-remaster-quality', 'sd-quality-select']) {
        const select = html.split('<select id="' + id + '"')[1].split('</select>')[0];
        const values = [...select.matchAll(/<option value="([^"]+)"/g)].map(m => m[1]);
        assert.deepEqual(values.sort(), ['128k', '320k', 'flac'], id);
    }

    global.lx = { config: {}, dataPath: '/server/data', userPath: '/server/data/users' };
    fs.mkdirSync(global.lx.userPath, { recursive: true });
    const { getDownloadQualityCandidates } = require('/server/server/server/music/downloadQuality.js');
    const { selectCandidateMusicUrl } = require('/server/server/server/sources/userApi.js');
    const queue = require('/server/server/server/task/serverDownloadQueue.js');
    const sync = require('/server/server/server/task/syncDownloadTask.js');
    const remaster = require('/server/server/server/task/remasterQueue.js');
    const { subsonicHandler: api } = require('/server/server/server/integrations/subsonic.js');
    remaster.initialize(async () => assert.fail('Unexpected remaster'));
    for (const quality of higher) {
        assert.equal(player.getBestQuality(song, quality), 'flac');
        assert.deepEqual(getDownloadQualityCandidates(quality), priority);
        sync.loadUserData = () => ({ syncDownload: { preferredQuality: quality } });
        assert.equal(sync.getSyncDownloadData('test').preferredQuality, 'flac');
        await assert.rejects(remaster.start('test', quality, []), /不支持该目标音质/);
        const [task] = queue.enqueue('test', [{ id: quality, songInfo: song, quality }]);
        assert.equal(task.requestedQuality, 'flac');
        assert.equal(task.quality, 'flac');
    }
    assert.deepEqual(getDownloadQualityCandidates('320k'), priority.slice(1));
    const source = {
        info: { name: 'test', owner: 'test' },
        callRequest: async (_, platform, request) => {
            assert.equal(request.quality, 'flac');
            assert.equal(request.type, 'flac');
            return 'https://example.invalid/song.flac';
        }
    };
    const result = await selectCandidateMusicUrl([source], 'wy', song, 'hires', null, async () => ({ ok: true }));
    assert.equal(result.type, 'flac');
    assert.equal(api.getBestQualityMeta({ types: [...higher, 'flac'] }).bitRate, 999);
    global.lx.config['subsonic.quality.priority'] = 'master,flac,320k,128k';
    assert.deepEqual(api.getQualityPriorityOrder('wy', 0), ['flac', '320k', '128k']);
    assert.deepEqual(api.getQualityPriorityOrder('wy', 320), ['320k', '128k']);
    assert.deepEqual(api.getCacheProbeOrder('flac', 0, '', true).qualities, ['flac', '320k', '128k']);
    console.log('LX playback and download quality limits passed');
}

main().then(() => process.exit(0), error => {
    console.error(error);
    process.exit(1);
});
