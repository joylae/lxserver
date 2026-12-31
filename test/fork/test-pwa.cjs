const assert = require('node:assert/strict');
const fs = require('node:fs');

const config = { 'player.path': '', 'player.name': "测试's Music", 'player.enableAuth': true };
global.lx = { config, staticPath: '/server/public', dataPath: '/server/data', userPath: '/server/data/users' };
fs.mkdirSync(global.lx.userPath, { recursive: true });
const { startServer } = require('./server/server');

async function get(path) {
    const response = await fetch('http://127.0.0.1:9527' + path, { redirect: 'manual' });
    assert.equal(response.status, 200, path);
    return response;
}

async function checkManifest(base) {
    const response = await get(base + 'manifest.json');
    const manifest = await response.json();
    assert.equal(manifest.name, config['player.name']);
    assert.equal(manifest.short_name, manifest.name);
    assert.equal(manifest.start_url, base);
    assert.equal(manifest.scope, base);
    assert.match(response.headers.get('content-type'), /^application\/manifest\+json/);
    assert.match(response.headers.get('cache-control'), /no-store/);
    for (const [size, purpose] of [[192, 'any'], [512, 'any'], [512, 'maskable']]) {
        const icon = manifest.icons.find(icon => icon.sizes === size + 'x' + size && (icon.purpose || 'any') === purpose);
        assert.ok(icon?.src.startsWith(base + 'assets/'), size + ' ' + purpose);
        await checkPng(icon.src, size);
    }
}

async function checkPng(path, size) {
    const png = await get(path);
    assert.equal(png.headers.get('content-type'), 'image/png');
    const bytes = Buffer.from(await png.arrayBuffer());
    assert.equal(bytes.toString('ascii', 1, 4), 'PNG');
    assert.equal(bytes.readUInt32BE(16), size);
    assert.equal(bytes.readUInt32BE(20), size);
}

async function main() {
    await startServer(9527, '127.0.0.1');
    await checkManifest('/');
    config['player.path'] = '/';
    config['player.name'] = '改名后的播放器';
    await checkManifest('/');
    const admin = await get('/admin/manifest.json');
    assert.deepEqual(await admin.json(), require('./public/manifest.json'));
    const login = await (await get('/login')).text();
    config['player.enableAuth'] = false;
    const player = await (await get('/')).text();
    await checkPng('/assets/player-180.png', 180);
    for (const page of [login, player]) {
        assert.match(page, /rel="manifest" href="manifest.json"/);
        assert.match(page, /rel="apple-touch-icon" href="assets\/player-180.png"/);
        assert.match(page, /name="apple-mobile-web-app-title"/);
    }
    config['player.path'] = '/listen';
    await checkManifest('/listen/');
    console.log('播放器安装清单、名称更新、图标和后台隔离测试通过');
}

main().then(() => process.exit(0), error => {
    console.error(error);
    process.exit(1);
});
