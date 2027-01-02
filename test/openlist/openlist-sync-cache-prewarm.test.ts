import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

// Bootstrap global.lx before importing modules that initialize user/cache roots at import time.
const bootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-prewarm-boot-'))
const bootUsers = path.join(bootDir, 'users')
fs.mkdirSync(bootUsers, { recursive: true })
fs.writeFileSync(path.join(bootDir, 'serverInfo.json'), JSON.stringify({ serverId: 'test', version: 2 }))
;(globalThis as any).lx = {
  dataPath: bootDir,
  userPath: bootUsers,
  config: {
    users: [{ name: 'joylae' }],
    serverCacheLocation: 'data',
    'user.cacheLocation': 'data',
    'user.cacheNamingPattern': 'simple',
  },
}
process.once('exit', () => {
  try { fs.rmSync(bootDir, { recursive: true, force: true }) } catch { /* ignore */ }
})

const fileCache = require('../../src/server/music/fileCache') as typeof import('../../src/server/music/fileCache')
const openlistBackup = require('../../src/server/openlist/openlistBackup') as typeof import('../../src/server/openlist/openlistBackup')
const openlistBackupDb = require('../../src/server/openlist/openlistBackupDb') as typeof import('../../src/server/openlist/openlistBackupDb')
const syncDownloadTask = require('../../src/server/task/syncDownloadTask') as typeof import('../../src/server/task/syncDownloadTask')
const { getUserSpace } = require('../../src/user') as typeof import('../../src/user')
const { subsonicHandler } = require('../../src/server/integrations/subsonic') as typeof import('../../src/server/integrations/subsonic')

interface AudioSpec {
  ext: 'flac' | 'mp3'
  durationSec: number
  title: string
  artist: string
  album: string
}

const audioFixtureCache = new Map<string, Buffer>()
function makeAudioFixture(spec: AudioSpec): Buffer {
  const key = JSON.stringify(spec)
  const hit = audioFixtureCache.get(key)
  if (hit) return hit
  const tmpFile = path.join(bootDir, `fixture-${audioFixtureCache.size}.${spec.ext}`)
  const args = [
    '-v', 'error', '-y',
    '-f', 'lavfi', '-i', `anoisesrc=d=${spec.durationSec}:r=44100:a=0.1`,
    '-metadata', `title=${spec.title}`,
    '-metadata', `artist=${spec.artist}`,
    '-metadata', `album=${spec.album}`,
    ...(spec.ext === 'mp3' ? ['-b:a', '128k'] : ['-sample_fmt', 's16']),
    tmpFile,
  ]
  execFileSync('ffmpeg', args)
  const buf = fs.readFileSync(tmpFile)
  fs.unlinkSync(tmpFile)
  audioFixtureCache.set(key, buf)
  return buf
}

interface MockOpenListState {
  baseUrl: string
  remote: Map<string, { body: Buffer; modified: string }>
  uploads: string[]
  moves: Array<{ srcDir: string; dstDir: string; names: string[] }>
  renames: Array<{ path: string; name: string }>
  rawReads: string[]
  setUploadGate: (gate: (() => Promise<void>) | null) => void
  close: () => Promise<void>
}

async function startMockOpenList(): Promise<MockOpenListState> {
  const remote = new Map<string, { body: Buffer; modified: string }>()
  const uploads: string[] = []
  const moves: Array<{ srcDir: string; dstDir: string; names: string[] }> = []
  const renames: Array<{ path: string; name: string }> = []
  const rawReads: string[] = []
  let uploadGate: (() => Promise<void>) | null = null
  const pendingGateCancelers = new Set<() => void>()
  let baseUrl = ''

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    const body = Buffer.concat(chunks)
    const url = new URL(req.url || '/', baseUrl || 'http://127.0.0.1')
    const json = (data: any, code = 200, status = 200) => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code, message: code === 200 ? 'success' : 'error', data }))
    }

    if (url.pathname === '/raw') {
      const p = url.searchParams.get('path') || ''
      rawReads.push(p)
      const entry = remote.get(p)
      if (!entry) { res.writeHead(404); res.end(); return }
      const total = entry.body.length
      const contentType = p.endsWith('.flac') ? 'audio/flac' : 'audio/mpeg'
      const range = req.headers.range
      if (range && /^bytes=(\d+)-(\d*)$/i.test(range)) {
        const m = /^bytes=(\d+)-(\d*)$/i.exec(range)!
        const start = Number(m[1])
        const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1
        if (start >= total || end < start) {
          res.writeHead(416, { 'Content-Range': `bytes */${total}` })
          res.end()
          return
        }
        const slice = entry.body.subarray(start, end + 1)
        res.writeHead(206, {
          'Content-Type': contentType,
          'Content-Length': String(slice.length),
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Accept-Ranges': 'bytes',
        })
        res.end(req.method === 'HEAD' ? undefined : slice)
        return
      }
      res.writeHead(200, {
        'Content-Type': contentType,
        'Content-Length': String(total),
        'Accept-Ranges': 'bytes',
      })
      res.end(req.method === 'HEAD' ? undefined : entry.body)
      return
    }

    if (url.pathname === '/api/auth/login') return json({ token: 'tok-test' })
    if (url.pathname === '/api/fs/mkdir') return json({})
    if (url.pathname === '/api/fs/put') {
      if (uploadGate) {
        let cancel!: () => void
        const abortGate = new Promise<void>(resolve => { cancel = resolve })
        pendingGateCancelers.add(cancel)
        try {
          await Promise.race([uploadGate(), abortGate])
        } finally {
          pendingGateCancelers.delete(cancel)
        }
      }
      const rawHeader = String(req.headers['file-path'] || '')
      const targetPath = decodeURIComponent(rawHeader)
      remote.set(targetPath, { body, modified: new Date().toISOString() })
      uploads.push(targetPath)
      return json({})
    }
    const args = body.length ? JSON.parse(body.toString('utf8')) : {}
    if (url.pathname === '/api/fs/get') {
      const entry = remote.get(args.path)
      if (!entry) return json(null, 404, 200)
      return json({
        name: path.posix.basename(args.path),
        size: entry.body.length,
        modified: entry.modified,
        raw_url: `${baseUrl}/raw?path=${encodeURIComponent(args.path)}`,
      })
    }
    if (url.pathname === '/api/fs/list') {
      const prefix = String(args.path || '/').replace(/\/+$/, '') + '/'
      const entries = [...remote.entries()]
        .filter(([p]) => p.startsWith(prefix))
        .map(([p, entry]) => ({
          name: path.posix.basename(p),
          size: entry.body.length,
          modified: entry.modified,
          is_dir: false,
        }))
      return json({ content: entries, total: entries.length })
    }
    if (url.pathname === '/api/fs/move') {
      const srcDir = String(args.src_dir || '').replace(/\/+$/, '')
      const dstDir = String(args.dst_dir || '').replace(/\/+$/, '')
      const names: string[] = Array.isArray(args.names) ? args.names : []
      moves.push({ srcDir, dstDir, names: [...names] })
      for (const name of names) {
        const from = `${srcDir}/${name}`.replace(/\/+/g, '/')
        const to = `${dstDir}/${name}`.replace(/\/+/g, '/')
        const entry = remote.get(from)
        if (!entry) return json(null, 404, 200)
        if (remote.has(to)) return json(null, 500, 200)
        remote.set(to, entry)
        remote.delete(from)
      }
      return json({})
    }
    if (url.pathname === '/api/fs/rename') {
      const oldPath = String(args.path || '')
      const newName = String(args.name || '')
      const entry = remote.get(oldPath)
      if (!entry) return json(null, 404, 200)
      const next = path.posix.join(path.posix.dirname(oldPath), newName)
      if (remote.has(next)) return json(null, 500, 200)
      renames.push({ path: oldPath, name: newName })
      remote.set(next, entry)
      remote.delete(oldPath)
      return json({})
    }
    if (url.pathname === '/api/fs/remove') {
      const dir = String(args.dir || '').replace(/\/+$/, '')
      for (const name of (args.names || [])) {
        remote.delete(`${dir}/${name}`.replace(/\/+/g, '/'))
      }
      return json({})
    }
    json(null, 404, 404)
  })

  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as any).port}`
  return {
    baseUrl,
    remote,
    uploads,
    moves,
    renames,
    rawReads,
    setUploadGate: (gate) => { uploadGate = gate },
    close: async () => {
      uploadGate = null
      for (const cancel of pendingGateCancelers) cancel()
      pendingGateCancelers.clear()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

async function waitForOpenListIdle(timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!openlistBackup.isOpenlistBusy()) return
    await new Promise(r => setTimeout(r, 25))
  }
  throw new Error('Timed out waiting for OpenList background queue to drain')
}

async function createSandbox(t: test.TestContext, configOverrides: Record<string, any> = {}) {
  const prevLx = (globalThis as any).lx
  openlistBackup.cancelEventSync()
  openlistBackup.stopVerifyScheduler()
  openlistBackupDb.closeBackupDb()

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-prewarm-sandbox-'))
  const dataPath = path.join(temp, 'data')
  const userPath = path.join(dataPath, 'users')
  fs.mkdirSync(userPath, { recursive: true })
  fs.writeFileSync(path.join(dataPath, 'serverInfo.json'), JSON.stringify({ serverId: 'test', version: 2 }))

  const mockOpenList = await startMockOpenList()

  ;(globalThis as any).lx = {
    dataPath,
    userPath,
    config: {
      users: [{ name: 'joylae' }],
      maxSnapshotNum: 5,
      serverCacheLocation: 'data',
      'user.cacheLocation': 'data',
      'user.cacheNamingPattern': 'simple',
      'user.enableCacheSizeLimit': true,
      'user.cacheSizeLimit': 2000,
      'openlist.enable': true,
      'openlist.endpoint': mockOpenList.baseUrl,
      'openlist.externalUrl': mockOpenList.baseUrl,
      'openlist.token': 'tok-test',
      'openlist.root': '/lx',
      'openlist.playback.enable': true,
      'openlist.includeNonAudio': true,
      'openlist.onlyPlayed': false,
      'subsonic.playCacheFirst': true,
      'subsonic.openlistDelivery': 'proxy',
      'subsonic.quality.priority': 'flac,320k,128k',
      'subsonic.source.crossPlatform': true,
      'subsonic.transcode.enabled': true,
      'subsonic.cacheOnPlay': false,
      'backup.openlist.types': ['music'],
      'openlist.userBackups': JSON.stringify([
        { user: 'joylae', enabled: true, backupCache: true, backupDownload: true, backupSnapshot: false, mode: 'upload' },
      ]),
      ...configOverrides,
    },
  }
  openlistBackupDb.ensureBackupTables()
  openlistBackup.registerFileCacheSyncHook()

  t.after(async () => {
    syncDownloadTask.setSongResolver(null as any)
    openlistBackup.cancelEventSync()
    openlistBackup.stopVerifyScheduler()
    await mockOpenList.close()
    await waitForOpenListIdle(5000).catch(() => {})
    openlistBackupDb.closeBackupDb()
    fileCache.indexManager.discard('joylae', 'cache', 'data')
    fileCache.indexManager.discard('joylae', 'music', 'data')
    ;(globalThis as any).lx = prevLx
    fs.rmSync(temp, { recursive: true, force: true })
  })

  return { temp, dataPath, userPath, mockOpenList }
}

test('backupDownload=true 时 data/music 下手动下载优先走用户级 music 备份并写入无 Base64 曲目索引', async t => {
  const { mockOpenList } = await createSandbox(t, {
    'backup.openlist.types': ['music'],
    'openlist.userBackups': JSON.stringify([
      { user: 'joylae', enabled: true, backupCache: true, backupDownload: true, backupSnapshot: false, mode: 'upload' },
    ]),
  })

  const flacBytes = makeAudioFixture({
    ext: 'flac',
    durationSec: 15,
    title: '晴天',
    artist: '周杰伦',
    album: '叶惠美',
  })
  const musicDir = fileCache.getCacheDir('joylae', true, 'data')
  fs.mkdirSync(musicDir, { recursive: true })
  const filename = '晴天 - 周杰伦 - flac - 叶惠美.flac'
  const localPath = path.join(musicDir, filename)
  fs.writeFileSync(localPath, flacBytes)
  fileCache.indexManager.update('joylae', {
    id: 'tx_001qingtian',
    songmid: '001qingtian',
    name: '晴天',
    singer: '周杰伦',
    album: '叶惠美',
    interval: '00:15',
    img: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    source: 'tx',
    quality: 'flac',
    filename,
    folder: 'music',
    mtime: Date.now(),
    size: flacBytes.length,
    ext: 'flac',
  }, 'music', 'data')

  const summary = await openlistBackup.runSyncNow()
  assert.deepEqual(summary.errors, [])
  await waitForOpenListIdle()
  await openlistBackup.verifyPending()

  // Must upload to user-level /lx/joylae/music/... and NOT duplicate under /lx/_data/music/...
  assert.ok(mockOpenList.remote.has(`/lx/joylae/music/${filename}`), 'expected user-level music backup in OpenList')
  assert.equal(mockOpenList.remote.has(`/lx/_data/music/joylae/${filename}`), false, 'must not duplicate in _data/music')

  const rows = openlistBackupDb.listBackupsByUserFolder('joylae', 'music')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].status, 'verified')
  assert.equal(rows[0].source, 'tx')
  assert.equal(rows[0].songmid, 'tx_001qingtian')
  assert.equal(rows[0].quality, 'flac')
  assert.ok(rows[0].cache_metadata, 'expected cache_metadata on music backup row')
  assert.equal(rows[0].cache_metadata!.includes('data:image/'), false, 'must strip inline base64 data:image/')
  const parsedMeta = JSON.parse(rows[0].cache_metadata!)
  assert.equal(parsedMeta.name, '晴天')
  assert.equal(parsedMeta.singer, '周杰伦')
  assert.equal(parsedMeta.interval, '00:15')

  // Also works when 'music' is omitted from backup.openlist.types while backupDownload=true
  ;(globalThis as any).lx.config['backup.openlist.types'] = ['snapshots']
  const secondName = '稻香 - 周杰伦 - flac - 魔杰座.flac'
  const secondPath = path.join(musicDir, secondName)
  fs.writeFileSync(secondPath, flacBytes)
  fileCache.indexManager.update('joylae', {
    id: 'tx_002daoxiang',
    songmid: '002daoxiang',
    name: '稻香',
    singer: '周杰伦',
    album: '魔杰座',
    interval: '00:15',
    source: 'tx',
    quality: 'flac',
    filename: secondName,
    folder: 'music',
    mtime: Date.now(),
    size: flacBytes.length,
    ext: 'flac',
  }, 'music', 'data')

  openlistBackup.onFileCached('joylae', 'music', secondPath, {
    source: 'tx',
    songmid: 'tx_002daoxiang',
    quality: 'flac',
    origin: 'platform',
    explicit: true,
  })
  await waitForOpenListIdle()
  await openlistBackup.verifyPending()
  assert.ok(mockOpenList.remote.has(`/lx/joylae/music/${secondName}`), 'expected user-level music backup even when backup.openlist.types omits music')
  const secondRow = openlistBackupDb.getBackupByLocalPath('joylae', 'music', secondPath)
  assert.equal(secondRow?.status, 'verified')
  assert.equal(secondRow?.songmid, 'tx_002daoxiang')
})

test('本地 cache 淘汰后，跨平台换源歌曲经 Web 与 Subsonic(代理+实时转码)直接命中 OpenList 且拒绝 Live/错时长/空间音频替代', async t => {
  const { mockOpenList } = await createSandbox(t, {
    'backup.openlist.types': [],
  })

  const cacheDir = fileCache.getCacheDir('joylae', false, 'data')
  fs.mkdirSync(cacheDir, { recursive: true })

  const tracks = [
    {
      filename: '新少女祈祷 - By2 - flac - Twins.flac',
      spec: { ext: 'flac' as const, durationSec: 20, title: '新少女祈祷', artist: 'By2', album: 'Twins' },
      meta: { id: 'wy_10001', songmid: '10001', source: 'wy', name: '新少女祈祷', singer: 'By2', album: 'Twins', interval: '00:20', quality: 'flac' },
    },
    {
      filename: "富士山下 - 陈奕迅 - flac - What's Going On….flac",
      spec: { ext: 'flac' as const, durationSec: 20, title: '富士山下', artist: '陈奕迅', album: "What's Going On…?" },
      meta: { id: 'wy_10002', songmid: '10002', source: 'wy', name: '富士山下', singer: '陈奕迅', album: "What's Going On…?", interval: '00:20', quality: 'flac' },
    },
    {
      filename: '富士山下 (Live) - 陈奕迅 - flac - DUO演唱会Live.flac',
      spec: { ext: 'flac' as const, durationSec: 20, title: '富士山下 (Live)', artist: '陈奕迅', album: 'DUO演唱会 Live' },
      meta: { id: 'wy_10003', songmid: '10003', source: 'wy', name: '富士山下 (Live)', singer: '陈奕迅', album: 'DUO演唱会 Live', interval: '00:20', quality: 'flac' },
    },
    {
      filename: '独有现场 - 测试歌手 - flac - 2024演唱会 Live.flac',
      spec: { ext: 'flac' as const, durationSec: 20, title: '独有现场', artist: '测试歌手', album: '2024演唱会 Live' },
      meta: { id: 'wy_10004', songmid: '10004', source: 'wy', name: '独有现场', singer: '测试歌手', album: '2024演唱会 Live', interval: '00:20', quality: 'flac' },
    },
    {
      filename: '下一秒 - 张碧晨 - flac - 微微一笑很倾城 电视原声带.flac',
      spec: { ext: 'flac' as const, durationSec: 36, title: '下一秒', artist: '张碧晨', album: '微微一笑很倾城 电视原声带' },
      meta: { id: 'wy_10005', songmid: '10005', source: 'wy', name: '下一秒', singer: '张碧晨', album: '微微一笑很倾城 电视原声带', interval: '00:36', quality: 'flac' },
    },
  ]

  const fixtureByName = new Map<string, Buffer>()
  for (const tr of tracks) {
    const buf = makeAudioFixture(tr.spec)
    fixtureByName.set(tr.filename, buf)
    const fp = path.join(cacheDir, tr.filename)
    fs.writeFileSync(fp, buf)
    fileCache.indexManager.update('joylae', {
      ...tr.meta,
      filename: tr.filename,
      folder: 'cache',
      mtime: Date.now(),
      size: buf.length,
      ext: 'flac',
    }, 'cache', 'data')
    openlistBackup.onFileCached('joylae', 'cache', fp, {
      source: tr.meta.source,
      songmid: tr.meta.id,
      quality: tr.meta.quality,
      origin: 'platform',
      explicit: true,
    })
  }
  await waitForOpenListIdle()
  await openlistBackup.verifyPending()

  // Evict all local cache files and clear local cache index (simulating 2GB quota cleanup)
  for (const tr of tracks) {
    fs.unlinkSync(path.join(cacheDir, tr.filename))
  }
  fileCache.indexManager.load('joylae', 'cache', 'data').clear()
  fileCache.indexManager.save('joylae', 'cache', 'data')

  const uploadsBeforePlayback = mockOpenList.uploads.length

  // 1) Web playback cache lookup for cross-platform tx song with differing artist casing (BY2 vs By2)
  const webHit = await openlistBackup.resolveWebOpenlistPlaybackCache('joylae', {
    id: 'tx_orig_by2',
    songmid: 'orig_by2',
    source: 'tx',
    name: '新少女祈祷',
    singer: 'BY2',
    albumName: 'Twins',
    interval: '00:20',
  }, 'flac')
  assert.ok(webHit?.exists, 'expected Web OpenList lookup to match cross-platform BY2/By2 FLAC')
  assert.equal(webHit.folder, 'cache')
  assert.equal(webHit.origin, 'openlist')
  assert.equal(webHit.quality, 'flac')

  // 2) Cross-platform track with punctuation/album difference (... vs …) and 1s duration delta hits studio (not Live)
  const easonHit = await openlistBackup.resolveWebOpenlistPlaybackCache('joylae', {
    id: 'tx_orig_eason',
    songmid: 'orig_eason',
    source: 'tx',
    name: '富士山下',
    singer: '陈奕迅',
    albumName: "What's Going On...?",
    interval: '00:21',
  }, 'flac')
  assert.ok(easonHit?.exists, 'expected studio 富士山下 to match across ... vs … album diff')
  assert.equal(easonHit.filename, "富士山下 - 陈奕迅 - flac - What's Going On….flac")

  // 3) Cloud only has Live version -> must reject for studio query
  const liveMiss = await openlistBackup.resolveWebOpenlistPlaybackCache('joylae', {
    id: 'tx_orig_live_reject',
    songmid: 'orig_live_reject',
    source: 'tx',
    name: '独有现场',
    singer: '测试歌手',
    albumName: '正式录音室专辑',
    interval: '00:20',
  }, 'flac')
  assert.equal(liveMiss.exists, false, 'must reject Live album version when requesting studio recording')

  // 4) Cloud duration differs by 16s (> 5s) -> must reject
  const durMiss = await openlistBackup.resolveWebOpenlistPlaybackCache('joylae', {
    id: 'tx_orig_dur_reject',
    songmid: 'orig_dur_reject',
    source: 'tx',
    name: '下一秒',
    singer: '张碧晨',
    albumName: '微微一笑很倾城 电视剧原声带',
    interval: '00:20',
  }, 'flac')
  assert.equal(durMiss.exists, false, 'must reject cloud recording with >5s duration mismatch')

  // 5) Subsonic handleStream (direct proxy + MP3 transcode) hits OpenList with 0 online resolution and 0 local write-back
  const origFindMusicById = subsonicHandler.findMusicById.bind(subsonicHandler)
  const origResolveStreamUrl = subsonicHandler.resolveStreamUrl.bind(subsonicHandler)
  let onlineResolveCalls = 0
  subsonicHandler.findMusicById = async (_u: string, songId: string) => {
    if (songId === 'tx_orig_by2') {
      return {
        music: {
          id: 'tx_orig_by2',
          songmid: 'orig_by2',
          source: 'tx',
          name: '新少女祈祷',
          singer: 'BY2',
          interval: '00:20',
          meta: { songId: 'orig_by2', albumName: 'Twins' },
        },
      }
    }
    return null
  }
  subsonicHandler.resolveStreamUrl = async () => {
    onlineResolveCalls++
    throw new Error('must not call online stream resolution when OpenList matches')
  }
  t.after(() => {
    subsonicHandler.findMusicById = origFindMusicById
    subsonicHandler.resolveStreamUrl = origResolveStreamUrl
  })

  // Helper to invoke real Subsonic handleStream over a real local HTTP loopback socket
  const streamServer = http.createServer((req, res) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1')
    void subsonicHandler.handleStream(req, res, 'joylae', u.searchParams, 'json', 'stream')
  })
  await new Promise<void>(resolve => streamServer.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    streamServer.closeAllConnections()
    streamServer.close()
  })
  const subBase = `http://127.0.0.1:${(streamServer.address() as any).port}`

  // 5a) Direct proxy of FLAC from OpenList
  const proxyResp = await fetch(`${subBase}/rest/stream?id=tx_orig_by2`)
  assert.equal(proxyResp.status, 200)
  const proxyBody = Buffer.from(await proxyResp.arrayBuffer())
  assert.deepEqual(proxyBody, fixtureByName.get('新少女祈祷 - By2 - flac - Twins.flac'))
  assert.equal(onlineResolveCalls, 0)

  // 5b) Real-time MP3 transcode directly from OpenList FLAC (e.g. XiaoAi / bitrate-capped client)
  const mp3Resp = await fetch(`${subBase}/rest/stream?id=tx_orig_by2&format=mp3&maxBitRate=128`)
  assert.equal(mp3Resp.status, 200)
  assert.match(mp3Resp.headers.get('content-type') || '', /audio\/mpeg/)
  const mp3Body = Buffer.from(await mp3Resp.arrayBuffer())
  assert.ok(mp3Body.length > 1000, 'expected transcoded MP3 bytes from OpenList FLAC')
  assert.equal(onlineResolveCalls, 0)

  // Local cache dir stays empty (no forced write-back) and no re-upload loop triggered
  const remainingLocalAudio = fs.readdirSync(cacheDir).filter(f => f.endsWith('.flac') || f.endsWith('.mp3'))
  assert.deepEqual(remainingLocalAudio, [])
  assert.equal(mockOpenList.uploads.length, uploadsBeforePlayback)

  // 6) Multi-tier cloud lookup (exactQuality: false): prefer cross-platform FLAC over same-source 128k, and reject spatial (dolby) for stereo FLAC target
  const bufMultiLow = makeAudioFixture({ ext: 'mp3', durationSec: 15, title: '多档曲目', artist: '多档歌手', album: '多档专辑' })
  const bufMultiFlac = makeAudioFixture({ ext: 'flac', durationSec: 15, title: '多档曲目', artist: '多档歌手', album: '多档专辑' })
  const putCloudRow = (filename: string, buf: Buffer, source: string, songmid: string, quality: string) => {
    const remotePath = `/lx/joylae/cache/${filename}`
    mockOpenList.remote.set(remotePath, { body: buf, modified: new Date().toISOString() })
    const row = openlistBackupDb.upsertBackupFile({
      user: 'joylae', folderType: 'cache', localPath: path.join(cacheDir, filename), remotePath,
      size: buf.length, name: filename, source, songmid, quality,
      mode: 'upload', status: 'verified', direction: 'upload',
      cacheMetadata: JSON.stringify({ id: songmid, songmid: songmid.replace(/^[^_]+_/, ''), source, name: '多档曲目', singer: '多档歌手', album: '多档专辑', interval: '00:15', quality }),
    })
    openlistBackupDb.setBackupStatus(row.id, 'verified', { size: buf.length })
  }
  putCloudRow('多档曲目 - 多档歌手 - 128k - 多档专辑.mp3', bufMultiLow, 'tx', 'tx_multiq', '128k')
  putCloudRow('多档曲目 - 多档歌手 - dolby - 多档专辑.flac', bufMultiFlac, 'tx', 'tx_multiq', 'dolby')
  putCloudRow('多档曲目 - 多档歌手 - flac - 多档专辑.flac', bufMultiFlac, 'wy', 'wy_multiq_alt', 'flac')

  const bestStereo = openlistBackup.findOpenlistTrackRecord('joylae', {
    folders: ['music', 'cache'],
    source: 'tx',
    songmid: 'tx_multiq',
    quality: 'flac',
    exactQuality: false,
    name: '多档曲目',
    singer: '多档歌手',
    albumName: '多档专辑',
    interval: '00:15',
  })
  assert.ok(bestStereo, 'expected cloud lookup to find cross-platform FLAC')
  assert.equal(bestStereo.quality, 'flac', 'must prefer cross-platform FLAC over same-source 128k and exclude dolby spatial')
  assert.equal(bestStereo.source, 'wy')

  const bestSpatial = openlistBackup.findOpenlistTrackRecord('joylae', {
    folders: ['music', 'cache'],
    source: 'tx',
    songmid: 'tx_multiq',
    quality: 'dolby',
    exactQuality: true,
    name: '多档曲目',
    singer: '多档歌手',
    albumName: '多档专辑',
    interval: '00:15',
  })
  assert.equal(bestSpatial?.quality, 'dolby', 'explicit spatial target should match spatial cloud track')

  // 7) name_singer naming pattern: fallback findOpenlistBackupRow must still reject Live and >5s duration mismatch
  const prevPattern = (globalThis as any).lx.config['user.cacheNamingPattern']
  ;(globalThis as any).lx.config['user.cacheNamingPattern'] = 'name_singer'
  try {
    const liveMp3Name = '同名拦截曲 - 歌手测试.mp3'
    const liveMp3Remote = `/lx/joylae/cache/${liveMp3Name}`
    mockOpenList.remote.set(liveMp3Remote, { body: bufMultiLow, modified: new Date().toISOString() })
    const liveRow = openlistBackupDb.upsertBackupFile({
      user: 'joylae', folderType: 'cache', localPath: path.join(cacheDir, liveMp3Name), remotePath: liveMp3Remote,
      size: bufMultiLow.length, name: liveMp3Name, source: 'wy', songmid: 'wy_ns_live', quality: '320k',
      mode: 'upload', status: 'verified', direction: 'upload',
      cacheMetadata: JSON.stringify({ id: 'wy_ns_live', songmid: 'ns_live', source: 'wy', name: '同名拦截曲', singer: '歌手测试', album: '巡回演唱会 Live', interval: '00:20', quality: '320k' }),
    })
    openlistBackupDb.setBackupStatus(liveRow.id, 'verified', { size: bufMultiLow.length })

    const durMp3Name = '时长拦截曲 - 歌手测试.mp3'
    const durMp3Remote = `/lx/joylae/cache/${durMp3Name}`
    mockOpenList.remote.set(durMp3Remote, { body: bufMultiLow, modified: new Date().toISOString() })
    const durRow = openlistBackupDb.upsertBackupFile({
      user: 'joylae', folderType: 'cache', localPath: path.join(cacheDir, durMp3Name), remotePath: durMp3Remote,
      size: bufMultiLow.length, name: durMp3Name, source: 'wy', songmid: 'wy_ns_dur', quality: '320k',
      mode: 'upload', status: 'verified', direction: 'upload',
      cacheMetadata: JSON.stringify({ id: 'wy_ns_dur', songmid: 'ns_dur', source: 'wy', name: '时长拦截曲', singer: '歌手测试', album: '正式专辑', interval: '00:45', quality: '320k' }),
    })
    openlistBackupDb.setBackupStatus(durRow.id, 'verified', { size: bufMultiLow.length })

    const nsLiveHit = await openlistBackup.resolveWebOpenlistPlaybackCache('joylae', {
      id: 'tx_ns_studio', songmid: 'ns_studio', source: 'tx', name: '同名拦截曲', singer: '歌手测试', albumName: '录音室版', interval: '00:20',
    }, '320k')
    assert.equal(nsLiveHit.exists, false, 'name_singer fallback must reject Live cloud recording')

    const nsDurHit = await openlistBackup.resolveWebOpenlistPlaybackCache('joylae', {
      id: 'tx_ns_dur_q', songmid: 'ns_dur_q', source: 'tx', name: '时长拦截曲', singer: '歌手测试', albumName: '正式专辑', interval: '00:20',
    }, '320k')
    assert.equal(nsDurHit.exists, false, 'name_singer fallback must reject >5s duration mismatch')
  } finally {
    ;(globalThis as any).lx.config['user.cacheNamingPattern'] = prevPattern
  }
})

async function waitForSyncDone(username: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!syncDownloadTask.isUserSyncRunning(username)) return
    await new Promise(r => setTimeout(r, 25))
  }
  throw new Error('Timed out waiting for syncDownloadTask to finish')
}

async function startAudioSourceServer(t: test.TestContext, routes: Record<string, { body: Buffer; contentType: string }>) {
  const hits: string[] = []
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname
    hits.push(pathname)
    const entry = routes[pathname]
    if (!entry) { res.writeHead(404); res.end(); return }
    res.writeHead(200, {
      'Content-Type': entry.contentType,
      'Content-Length': String(entry.body.length),
      'Accept-Ranges': 'bytes',
    })
    res.end(req.method === 'HEAD' ? undefined : entry.body)
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as any).port}`,
    hits,
  }
}

test('共享播放缓存模式在解析前执行四级复用、云端免落盘、缺失修复清零、跨歌单去重且换曲免删', async t => {
  const { mockOpenList } = await createSandbox(t, {
    'backup.openlist.types': [],
    'openlist.onlyPlayed': true,
    'openlist.onlyPlayedCompleted': false,
  })

  const musicDir = fileCache.getCacheDir('joylae', true, 'data')
  const cacheDir = fileCache.getCacheDir('joylae', false, 'data')
  fs.mkdirSync(musicDir, { recursive: true })
  fs.mkdirSync(cacheDir, { recursive: true })

  // Track 1: local music FLAC
  const bufM1 = makeAudioFixture({ ext: 'flac', durationSec: 12, title: '本地下载曲', artist: '歌手甲', album: '专辑甲' })
  const nameM1 = '本地下载曲 - 歌手甲 - flac - 专辑甲.flac'
  fs.writeFileSync(path.join(musicDir, nameM1), bufM1)
  fileCache.indexManager.update('joylae', {
    id: 'tx_m1', songmid: 'm1', source: 'tx', name: '本地下载曲', singer: '歌手甲', album: '专辑甲',
    interval: '00:12', quality: 'flac', filename: nameM1, folder: 'music', mtime: Date.now(), size: bufM1.length, ext: 'flac',
  }, 'music', 'data')

  // Track 2: local cache FLAC NOT yet backed up (simulates onlyPlayed skipped earlier)
  const bufC1 = makeAudioFixture({ ext: 'flac', durationSec: 12, title: '本地缓存未上云', artist: '歌手乙', album: '专辑乙' })
  const nameC1 = '本地缓存未上云 - 歌手乙 - flac - 专辑乙.flac'
  const pathC1 = path.join(cacheDir, nameC1)
  fs.writeFileSync(pathC1, bufC1)
  fileCache.indexManager.update('joylae', {
    id: 'tx_c1', songmid: 'c1', source: 'tx', name: '本地缓存未上云', singer: '歌手乙', album: '专辑乙',
    interval: '00:12', quality: 'flac', filename: nameC1, folder: 'cache', mtime: Date.now(), size: bufC1.length, ext: 'flac',
  }, 'cache', 'data')

  // Track 3: cloud-only exact FLAC (evicted locally)
  const bufCloud1 = makeAudioFixture({ ext: 'flac', durationSec: 12, title: '云端同源曲', artist: '歌手丙', album: '专辑丙' })
  const nameCloud1 = '云端同源曲 - 歌手丙 - flac - 专辑丙.flac'
  const pathCloud1 = path.join(cacheDir, nameCloud1)
  const remoteCloud1 = `/lx/joylae/cache/${nameCloud1}`
  mockOpenList.remote.set(remoteCloud1, { body: bufCloud1, modified: new Date().toISOString() })
  const rCloud1 = openlistBackupDb.upsertBackupFile({
    user: 'joylae', folderType: 'cache', localPath: pathCloud1, remotePath: remoteCloud1,
    size: bufCloud1.length, name: nameCloud1, source: 'tx', songmid: 'tx_cloud1', quality: 'flac',
    mode: 'upload', status: 'verified', direction: 'upload',
    cacheMetadata: JSON.stringify({ id: 'tx_cloud1', songmid: 'cloud1', source: 'tx', name: '云端同源曲', singer: '歌手丙', album: '专辑丙', interval: '00:12', quality: 'flac' }),
  })
  openlistBackupDb.setBackupStatus(rCloud1.id, 'verified', { size: bufCloud1.length })

  // Track 4: cloud-only cross-platform FLAC (wy in cloud, tx in playlist with casing diff)
  const bufCloudAlt = makeAudioFixture({ ext: 'flac', durationSec: 12, title: '云端换源曲', artist: 'By2', album: 'Twins' })
  const nameCloudAlt = '云端换源曲 - By2 - flac - Twins.flac'
  const pathCloudAlt = path.join(cacheDir, nameCloudAlt)
  const remoteCloudAlt = `/lx/joylae/cache/${nameCloudAlt}`
  mockOpenList.remote.set(remoteCloudAlt, { body: bufCloudAlt, modified: new Date().toISOString() })
  const rCloudAlt = openlistBackupDb.upsertBackupFile({
    user: 'joylae', folderType: 'cache', localPath: pathCloudAlt, remotePath: remoteCloudAlt,
    size: bufCloudAlt.length, name: nameCloudAlt, source: 'wy', songmid: 'wy_cloud_alt9', quality: 'flac',
    mode: 'upload', status: 'verified', direction: 'upload',
    cacheMetadata: JSON.stringify({ id: 'wy_cloud_alt9', songmid: 'cloud_alt9', source: 'wy', name: '云端换源曲', singer: 'By2', album: 'Twins', interval: '00:12', quality: 'flac' }),
  })
  openlistBackupDb.setBackupStatus(rCloudAlt.id, 'verified', { size: bufCloudAlt.length })

  // Track 6: cloud-missing row at MAX_CLOUD_MISSING_RETRIES (cloud_missing_count = 3, no local file) -> MUST re-download & reset cloud_missing_count to 0
  const bufMissing = makeAudioFixture({ ext: 'flac', durationSec: 12, title: '云端缺失修复曲', artist: '歌手己', album: '专辑己' })
  const nameMissing = '云端缺失修复曲 - 歌手己 - flac - 专辑己.flac'
  const pathMissing = path.join(cacheDir, nameMissing)
  const rMissing = openlistBackupDb.upsertBackupFile({
    user: 'joylae', folderType: 'cache', localPath: pathMissing, remotePath: `/lx/joylae/cache/${nameMissing}`,
    size: bufMissing.length, name: nameMissing, source: 'tx', songmid: 'tx_missing1', quality: 'flac',
    mode: 'upload', status: 'verified', direction: 'upload',
    cacheMetadata: JSON.stringify({ id: 'tx_missing1', songmid: 'missing1', source: 'tx', name: '云端缺失修复曲', singer: '歌手己', album: '专辑己', interval: '00:12', quality: 'flac' }),
  })
  openlistBackupDb.setBackupStatus(rMissing.id, 'verified', { size: bufMissing.length, cloudMissingCount: 3 })

  // Track 5: brand-new song
  const bufNew1 = makeAudioFixture({ ext: 'flac', durationSec: 12, title: '全新预热曲', artist: '歌手戊', album: '专辑戊' })
  const audioSource = await startAudioSourceServer(t, {
    '/new1.flac': { body: bufNew1, contentType: 'audio/flac' },
    '/missing1.flac': { body: bufMissing, contentType: 'audio/flac' },
  })

  const resolvedIds: string[] = []
  syncDownloadTask.setSongResolver(async (songInfo, quality) => {
    const sid = fileCache.normalizeSongId(songInfo)
    resolvedIds.push(sid)
    if (sid === 'tx_new1') return { url: `${audioSource.baseUrl}/new1.flac`, quality: 'flac', songInfo }
    if (sid === 'tx_missing1') return { url: `${audioSource.baseUrl}/missing1.flac`, quality: 'flac', songInfo }
    throw new Error(`Unexpected online resolution for ${sid} (${quality})`)
  })

  const songs = [
    { id: 'tx_m1', songmid: 'm1', source: 'tx', name: '本地下载曲', singer: '歌手甲', albumName: '专辑甲', interval: '00:12' },
    { id: 'tx_c1', songmid: 'c1', source: 'tx', name: '本地缓存未上云', singer: '歌手乙', albumName: '专辑乙', interval: '00:12' },
    { id: 'tx_cloud1', songmid: 'cloud1', source: 'tx', name: '云端同源曲', singer: '歌手丙', albumName: '专辑丙', interval: '00:12' },
    { id: 'tx_cloudalt', songmid: 'cloudalt', source: 'tx', name: '云端换源曲', singer: 'BY2', albumName: 'Twins', interval: '00:12' },
    { id: 'tx_new1', songmid: 'new1', source: 'tx', name: '全新预热曲', singer: '歌手戊', albumName: '专辑戊', interval: '00:12' },
    { id: 'tx_missing1', songmid: 'missing1', source: 'tx', name: '云端缺失修复曲', singer: '歌手己', albumName: '专辑己', interval: '00:12' },
  ]

  const userSpace = getUserSpace('joylae')
  await userSpace.listManage.listDataManage.listDataOverwrite({
    defaultList: [],
    loveList: [],
    userList: [
      { id: 'pl_daily', name: '每日推荐', source: 'tx', list: songs },
      // Second playlist shares the same brand-new song tx_new1 -> must resolve online only ONCE across both playlists
      { id: 'pl_second', name: '精选合集', source: 'tx', list: [songs[4]] },
    ],
  })

  syncDownloadTask.saveSyncDownloadData('joylae', {
    enabled: true,
    preferredQuality: 'flac',
    storageLocation: 'cache',
    downloadLyric: false,
    embedLyric: false,
    applyDirTemplate: true, // must be ignored in cache mode
    skipExisting: false,
    playlists: {
      pl_daily: { enabled: true, lastSyncTime: null, failedSongs: [] },
      pl_second: { enabled: true, lastSyncTime: null, failedSongs: [] },
    },
    lastSyncTime: null,
    lastSyncResult: null,
  })

  // 1st sync: only tx_new1 and tx_missing1 should resolve online
  await syncDownloadTask.triggerUserSync('joylae')
  await waitForSyncDone('joylae')
  await waitForOpenListIdle()
  await openlistBackup.verifyPending()

  assert.deepEqual(resolvedIds.sort(), ['tx_missing1', 'tx_new1'])
  // Cloud-only songs were NOT pulled back to local disk
  assert.equal(fs.existsSync(pathCloud1), false, 'cloud-only exact song must not be downloaded locally')
  assert.equal(fs.existsSync(pathCloudAlt), false, 'cloud-only cross-platform song must not be downloaded locally')
  // Brand-new song written flat into cache/ (NO 每日推荐/ subdirectory)
  assert.equal(fs.existsSync(path.join(cacheDir, '每日推荐')), false, 'cache mode must not create playlist subdirs')
  assert.equal(fs.existsSync(path.join(musicDir, '每日推荐')), false, 'cache mode must not write into music dir')
  const new1Flat = path.join(cacheDir, '全新预热曲 - 歌手戊 - flac - 专辑戊.flac')
  assert.ok(fs.existsSync(new1Flat), 'expected new song flat in cache/')
  // Both new song AND previously unbacked local cache hit (tx_c1) uploaded despite onlyPlayed=true
  assert.ok(mockOpenList.remote.has('/lx/joylae/cache/全新预热曲 - 歌手戊 - flac - 专辑戊.flac'))
  assert.ok(mockOpenList.remote.has(`/lx/joylae/cache/${nameC1}`), 'unbacked local cache hit must be promoted to OpenList upload')
  assert.ok(mockOpenList.remote.has(`/lx/joylae/cache/${nameMissing}`), 'repaired cloud-missing track must be re-uploaded to OpenList')
  assert.equal(openlistBackupDb.getBackupByLocalPath('joylae', 'cache', new1Flat)?.status, 'verified')
  assert.equal(openlistBackupDb.getBackupByLocalPath('joylae', 'cache', pathC1)?.status, 'verified')
  const repairedMissingRow = openlistBackupDb.getBackupByLocalPath('joylae', 'cache', pathMissing)
  assert.equal(repairedMissingRow?.status, 'verified')
  assert.equal(repairedMissingRow?.cloud_missing_count || 0, 0, 'repaired track must reset cloud_missing_count to 0')
  // Cross-platform hit recorded altSongIds for fast O(1) subsequent lookup
  const afterFirst = syncDownloadTask.getSyncDownloadData('joylae')
  assert.equal(afterFirst.playlists.pl_daily.altSongIds?.tx_cloudalt, 'wy_cloud_alt9')

  // Evict both new1 and repaired missing1 from local cache -> 2nd sync has 0 resolver calls AND Web playback hits OpenList
  fs.unlinkSync(new1Flat)
  fileCache.indexManager.removeByFilename('joylae', path.basename(new1Flat), 'cache', 'data')
  fs.unlinkSync(pathMissing)
  fileCache.indexManager.removeByFilename('joylae', path.basename(pathMissing), 'cache', 'data')
  resolvedIds.length = 0
  await syncDownloadTask.triggerUserSync('joylae')
  await waitForSyncDone('joylae')
  assert.deepEqual(resolvedIds, [])
  assert.equal(fs.existsSync(new1Flat), false, 'evicted verified song must not be re-downloaded on next sync')
  assert.equal(fs.existsSync(pathMissing), false, 'repaired & evicted song must not re-download in a loop')
  assert.match(syncDownloadTask.getSyncDownloadData('joylae').lastSyncResult || '', /增加 0 首，减少 0 首，失败 0 首/)
  const repairedWebHit = await openlistBackup.resolveWebOpenlistPlaybackCache('joylae', songs[5], 'flac')
  assert.equal(repairedWebHit.exists, true, 'repaired & evicted song must hit OpenList on playback')

  // Rotate playlist removing tx_new1 & tx_cloud_alt -> cloud backup preserved, stale state cleaned
  await userSpace.listManage.listDataManage.listDataOverwrite({
    defaultList: [],
    loveList: [],
    userList: [{ id: 'pl_daily', name: '每日推荐', source: 'tx', list: songs.slice(0, 3) }],
  })
  resolvedIds.length = 0
  await syncDownloadTask.triggerUserSync('joylae')
  await waitForSyncDone('joylae')
  assert.deepEqual(resolvedIds, [])
  assert.ok(mockOpenList.remote.has('/lx/joylae/cache/全新预热曲 - 歌手戊 - flac - 专辑戊.flac'), 'removing from playlist must keep cloud cache')
  assert.ok(fs.existsSync(pathC1), 'removing songs in cache mode must not delete shared local cache files')
  const afterRotate = syncDownloadTask.getSyncDownloadData('joylae')
  assert.equal(afterRotate.playlists.pl_daily.altSongIds?.tx_cloudalt, undefined, 'stale altSongIds entry should be cleaned')
})

test('低音质云端命中在 skipExisting=false 时尝试升级并短路同档下载，在 skipExisting=true 时直接零解析跳过', async t => {
  const { mockOpenList } = await createSandbox(t, { 'backup.openlist.types': [] })
  const cacheDir = fileCache.getCacheDir('joylae', false, 'data')
  fs.mkdirSync(cacheDir, { recursive: true })

  const buf320 = makeAudioFixture({ ext: 'mp3', durationSec: 12, title: '低音质曲目', artist: '歌手A', album: '专辑A' })
  const name320 = '低音质曲目 - 歌手A - 320k - 专辑A.mp3'
  const remote320 = `/lx/joylae/cache/${name320}`
  mockOpenList.remote.set(remote320, { body: buf320, modified: new Date().toISOString() })
  const row = openlistBackupDb.upsertBackupFile({
    user: 'joylae', folderType: 'cache', localPath: path.join(cacheDir, name320), remotePath: remote320,
    size: buf320.length, name: name320, source: 'tx', songmid: 'tx_low1', quality: '320k',
    mode: 'upload', status: 'verified', direction: 'upload',
    cacheMetadata: JSON.stringify({ id: 'tx_low1', songmid: 'low1', source: 'tx', name: '低音质曲目', singer: '歌手A', album: '专辑A', interval: '00:12', quality: '320k' }),
  })
  openlistBackupDb.setBackupStatus(row.id, 'verified', { size: buf320.length })

  const audioSource = await startAudioSourceServer(t, {
    '/low320.mp3': { body: buf320, contentType: 'audio/mpeg' },
  })
  let resolveCount = 0
  syncDownloadTask.setSongResolver(async (songInfo) => {
    resolveCount++
    // Online only has 320k (not higher than existing cloud 320k)
    return { url: `${audioSource.baseUrl}/low320.mp3`, quality: '320k', songInfo }
  })

  const songLow = { id: 'tx_low1', songmid: 'low1', source: 'tx', name: '低音质曲目', singer: '歌手A', albumName: '专辑A', interval: '00:12' }
  const userSpace = getUserSpace('joylae')
  await userSpace.listManage.listDataManage.listDataOverwrite({
    defaultList: [], loveList: [],
    userList: [{ id: 'pl_low', name: '测试歌单', source: 'tx', list: [songLow] }],
  })

  // Case A: skipExisting=true -> 0 resolver calls immediately
  syncDownloadTask.saveSyncDownloadData('joylae', {
    enabled: true, preferredQuality: 'flac', storageLocation: 'cache',
    downloadLyric: false, embedLyric: false, skipExisting: true,
    playlists: { pl_low: { enabled: true, lastSyncTime: null, failedSongs: [] } },
    lastSyncTime: null, lastSyncResult: null,
  })
  await syncDownloadTask.triggerUserSync('joylae')
  await waitForSyncDone('joylae')
  assert.equal(resolveCount, 0)

  // Case B: skipExisting=false -> tries online once, sees 320k <= existing 320k, short-circuits without downloading, then skips 2nd sync
  const cfgB = syncDownloadTask.getSyncDownloadData('joylae')
  cfgB.skipExisting = false
  syncDownloadTask.saveSyncDownloadData('joylae', cfgB)
  await syncDownloadTask.triggerUserSync('joylae')
  await waitForSyncDone('joylae')
  assert.equal(resolveCount, 1)
  assert.equal(audioSource.hits.length, 0, 'must short-circuit without downloading same-or-lower quality audio')
  assert.equal(syncDownloadTask.getSyncDownloadData('joylae').playlists.pl_low.resolvedQualities?.tx_low1, 'flac')

  // 2nd sync with skipExisting=false -> resolvedQualities remembers exhausted flac, 0 resolver calls
  resolveCount = 0
  await syncDownloadTask.triggerUserSync('joylae')
  await waitForSyncDone('joylae')
  assert.equal(resolveCount, 0)
})

function totalAudioBytesInDir(dir: string): number {
  if (!fs.existsSync(dir)) return 0
  let total = 0
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) total += totalAudioBytesInDir(full)
    else if (entry.isFile() && /\.(flac|mp3|m4a|lrc)$/i.test(entry.name)) total += fs.statSync(full).size
  }
  return total
}

test('大歌单慢速上传时施加背压暂停新下载、放行后自动淘汰旧缓存且总峰值受控，支持立即取消与 10 GiB 磁盘红线中止', async t => {
  // Use a 1 MiB cache quota => maxPendingBytes = 1 MiB (capped at limitBytes), maxLocalCacheBytes = 2 MiB.
  // Each 8s noise FLAC is ~600-800 KiB, so 2 pending FLACs (~1.4 MiB) exceed 1 MiB backpressure!
  const { mockOpenList } = await createSandbox(t, {
    'backup.openlist.types': [],
    'user.enableCacheSizeLimit': true,
    'user.cacheSizeLimit': 1,
  })

  const cacheDir = fileCache.getCacheDir('joylae', false, 'data')
  fs.mkdirSync(cacheDir, { recursive: true })

  const trackDefs = [1, 2, 3, 4].map(n => {
    const buf = makeAudioFixture({ ext: 'flac', durationSec: 8, title: `背压曲${n}`, artist: `背压歌手${n}`, album: `背压专辑${n}` })
    return {
      n,
      buf,
      song: { id: `tx_bp${n}`, songmid: `bp${n}`, source: 'tx', name: `背压曲${n}`, singer: `背压歌手${n}`, albumName: `背压专辑${n}`, interval: '00:08' },
    }
  })
  assert.ok(trackDefs[0].buf.length > 512 * 1024 && trackDefs[0].buf.length < 1024 * 1024, `expected fixture in (512 KiB, 1 MiB), got ${trackDefs[0].buf.length}`)

  const routes: Record<string, { body: Buffer; contentType: string }> = {}
  for (const d of trackDefs) routes[`/bp${d.n}.flac`] = { body: d.buf, contentType: 'audio/flac' }
  const audioSource = await startAudioSourceServer(t, routes)

  // Block OpenList PUT uploads until we explicitly release the gate
  let releaseUpload!: () => void
  let gatePromise = new Promise<void>(resolve => { releaseUpload = resolve })
  mockOpenList.setUploadGate(() => gatePromise)

  let peakLocalBytes = 0
  const resolvedOrder: string[] = []
  syncDownloadTask.setSongResolver(async (songInfo) => {
    const sid = fileCache.normalizeSongId(songInfo)
    peakLocalBytes = Math.max(peakLocalBytes, totalAudioBytesInDir(cacheDir))
    resolvedOrder.push(sid)
    const idx = Number(sid.replace('tx_bp', ''))
    return { url: `${audioSource.baseUrl}/bp${idx}.flac`, quality: 'flac', songInfo }
  })

  const userSpace = getUserSpace('joylae')
  await userSpace.listManage.listDataManage.listDataOverwrite({
    defaultList: [], loveList: [],
    userList: [{ id: 'pl_bp', name: '背压歌单', source: 'tx', list: trackDefs.map(d => d.song) }],
  })
  syncDownloadTask.saveSyncDownloadData('joylae', {
    enabled: true, preferredQuality: 'flac', storageLocation: 'cache',
    downloadLyric: false, embedLyric: false, skipExisting: false,
    playlists: { pl_bp: { enabled: true, lastSyncTime: null, failedSongs: [] } },
    lastSyncTime: null, lastSyncResult: null,
  })

  // Start sync: tracks 1 & 2 download (~1.4 MiB > 1 MiB pending threshold) and get stuck uploading at the gate.
  // Sync MUST pause before downloading track 3!
  const syncPromise = syncDownloadTask.triggerUserSync('joylae')
  await new Promise(r => setTimeout(r, 1500))
  assert.equal(resolvedOrder.length, 2, `expected backpressure pause after 2 tracks, got ${resolvedOrder.length}: ${resolvedOrder.join(',')}`)
  assert.ok(
    syncDownloadTask.getUserSyncProgress('joylae').log.some(l => /等待.*上传|背压|缓存释放/.test(l.msg)),
    'expected backpressure waiting log entry',
  )

  // Release upload gate so remaining tracks stream through with verifyPending + cleanup converging disk usage
  mockOpenList.setUploadGate(null)
  releaseUpload()

  await syncPromise
  await waitForSyncDone('joylae', 25_000)
  await waitForOpenListIdle()
  await openlistBackup.verifyPending()
  // Allow post-verifyPending async cleanup to settle
  await new Promise(r => setTimeout(r, 300))

  assert.equal(resolvedOrder.length, 4, 'all 4 tracks should eventually complete after backpressure clears')
  // All 4 tracks exist safely in OpenList cloud
  assert.equal(mockOpenList.remote.size, 4, 'all 4 tracks must be backed up in OpenList without losing unuploaded files')
  // Peak local bytes stayed bounded by quota (1 MiB) + backpressure allowance (1 MiB) + at most 1 in-flight track
  const maxAllowedPeak = 2 * 1024 * 1024 + trackDefs[0].buf.length
  assert.ok(peakLocalBytes <= maxAllowedPeak, `peak local cache ${peakLocalBytes} exceeded ${maxAllowedPeak}`)
  // Final local cache converged under 1 MiB quota while retaining the newest track
  const finalLocalBytes = totalAudioBytesInDir(cacheDir)
  assert.ok(finalLocalBytes > 0 && finalLocalBytes <= 1 * 1024 * 1024, `expected final local cache in (0, 1 MiB], got ${finalLocalBytes}`)

  // Part 2: Cancel responsiveness while blocked in backpressure wait (BACKPRESSURE_POLL_MS = 2000ms)
  const track5Buf = makeAudioFixture({ ext: 'flac', durationSec: 8, title: '取消测试5', artist: '歌手5', album: '专辑5' })
  const track6Buf = makeAudioFixture({ ext: 'flac', durationSec: 8, title: '取消测试6', artist: '歌手6', album: '专辑6' })
  const track7Buf = makeAudioFixture({ ext: 'flac', durationSec: 8, title: '取消测试7', artist: '歌手7', album: '专辑7' })
  routes['/bp5.flac'] = { body: track5Buf, contentType: 'audio/flac' }
  routes['/bp6.flac'] = { body: track6Buf, contentType: 'audio/flac' }
  routes['/bp7.flac'] = { body: track7Buf, contentType: 'audio/flac' }
  await userSpace.listManage.listDataManage.listDataOverwrite({
    defaultList: [], loveList: [],
    userList: [{
      id: 'pl_bp', name: '背压歌单', source: 'tx',
      list: [
        ...trackDefs.map(d => d.song),
        { id: 'tx_bp5', songmid: 'bp5', source: 'tx', name: '取消测试5', singer: '歌手5', albumName: '专辑5', interval: '00:08' },
        { id: 'tx_bp6', songmid: 'bp6', source: 'tx', name: '取消测试6', singer: '歌手6', albumName: '专辑6', interval: '00:08' },
        { id: 'tx_bp7', songmid: 'bp7', source: 'tx', name: '取消测试7', singer: '歌手7', albumName: '专辑7', interval: '00:08' },
      ],
    }],
  })
  let releaseCancelGate!: () => void
  gatePromise = new Promise<void>(resolve => { releaseCancelGate = resolve })
  mockOpenList.setUploadGate(() => gatePromise)

  resolvedOrder.length = 0
  const cancelSyncPromise = syncDownloadTask.triggerUserSync('joylae')
  await new Promise(r => setTimeout(r, 1500))
  assert.equal(resolvedOrder.length, 2, 'should pause in backpressure before track 7')
  const cancelStart = Date.now()
  syncDownloadTask.cancelUserSync('joylae')
  await cancelSyncPromise
  await waitForSyncDone('joylae', 3000)
  assert.ok(Date.now() - cancelStart < 1500, 'cancelUserSync must interrupt 2s backpressure wait immediately')
  mockOpenList.setUploadGate(null)
  releaseCancelGate()
  await waitForOpenListIdle()

  // Part 3: Host disk < 10 GiB red line aborts remaining sync cleanly
  t.mock.method(fs, 'statfsSync', () => ({
    type: 0, bsize: 4096, blocks: 10000000, bfree: 1024 * 1024, bavail: 1024 * 1024, // 4 GiB < 10 GiB
    files: 1000, ffree: 1000,
  }) as any)
  resolvedOrder.length = 0
  await syncDownloadTask.triggerUserSync('joylae')
  await waitForSyncDone('joylae', 5000)
  assert.equal(resolvedOrder.length, 0, 'must not download new tracks when free disk < 10 GiB')
  assert.match(syncDownloadTask.getSyncDownloadData('joylae').lastSyncResult || '', /磁盘空间不足|10 GiB/)
})

test('存量同步歌单切换至 cache 零重传远端归位、回填完整索引、释放超额本地并隔离手动下载歌曲', async t => {
  // Set small 1 MiB cache quota so migrated verified files exceeding 1 MiB get evicted automatically
  const { mockOpenList } = await createSandbox(t, {
    'backup.openlist.types': ['music'],
    'user.enableCacheSizeLimit': true,
    'user.cacheSizeLimit': 1,
    'openlist.userBackups': JSON.stringify([
      { user: 'joylae', enabled: true, backupCache: true, backupDownload: true, backupSnapshot: false, mode: 'upload' },
    ]),
  })

  const musicDir = fileCache.getCacheDir('joylae', true, 'data')
  const cacheDir = fileCache.getCacheDir('joylae', false, 'data')
  const dailyDir = path.join(musicDir, '每日推荐')
  const kidsDir = path.join(musicDir, '快乐儿歌')
  fs.mkdirSync(dailyDir, { recursive: true })
  fs.mkdirSync(kidsDir, { recursive: true })
  fs.mkdirSync(cacheDir, { recursive: true })

  // 1) Manual download in music root -> MUST remain untouched!
  const bufManual = makeAudioFixture({ ext: 'flac', durationSec: 8, title: '手动收藏曲', artist: '收藏歌手', album: '收藏专辑' })
  const manualName = '手动收藏曲 - 收藏歌手 - flac - 收藏专辑.flac'
  const manualPath = path.join(musicDir, manualName)
  fs.writeFileSync(manualPath, bufManual)
  fileCache.indexManager.update('joylae', {
    id: 'tx_manual1', songmid: 'manual1', source: 'tx', name: '手动收藏曲', singer: '收藏歌手', album: '收藏专辑',
    interval: '00:08', quality: 'flac', filename: manualName, subPath: '', folder: 'music', mtime: Date.now() - 50000, size: bufManual.length, ext: 'flac',
  }, 'music', 'data')

  // 2) Legacy verified _system/data synced track in 每日推荐 (with .lrc sidecar, NO songmid/source/quality in DB!)
  const bufDaily1 = makeAudioFixture({ ext: 'flac', durationSec: 8, title: '存量日推一', artist: '歌手日一', album: '专辑日一' })
  const daily1Base = '存量日推一 - 歌手日一 - flac - 专辑日一'
  const daily1Rel = `每日推荐/${daily1Base}.flac`
  const daily1Path = path.join(musicDir, daily1Rel)
  const daily1LrcRel = `每日推荐/${daily1Base}.lrc`
  const daily1LrcPath = path.join(musicDir, daily1LrcRel)
  fs.writeFileSync(daily1Path, bufDaily1)
  fs.writeFileSync(daily1LrcPath, '[00:00.00]存量歌词内容')
  fileCache.indexManager.update('joylae', {
    id: 'wy_legacy1', songmid: 'legacy1', source: 'wy', name: '存量日推一', singer: '歌手日一', album: '专辑日一',
    interval: '00:08', quality: 'flac', filename: daily1Rel, subPath: '每日推荐', lyricFilename: daily1LrcRel, hasLyric: true,
    folder: 'music', mtime: Date.now() - 40000, size: bufDaily1.length, ext: 'flac',
  }, 'music', 'data')
  const oldDailyRemote = `/lx/_data/music/joylae/${daily1Rel}`
  const oldDailyLrcRemote = `/lx/_data/music/joylae/${daily1LrcRel}`
  mockOpenList.remote.set(oldDailyRemote, { body: bufDaily1, modified: new Date().toISOString() })
  mockOpenList.remote.set(oldDailyLrcRemote, { body: Buffer.from('[00:00.00]存量歌词内容'), modified: new Date().toISOString() })
  const oldRow1 = openlistBackupDb.upsertBackupFile({
    user: '_system', folderType: 'data', localPath: daily1Path, remotePath: oldDailyRemote,
    size: bufDaily1.length, name: `music/joylae/${daily1Rel}`, mode: 'upload', status: 'verified', direction: 'upload',
  })
  openlistBackupDb.setBackupStatus(oldRow1.id, 'verified', { size: bufDaily1.length })
  const oldLrcRow1 = openlistBackupDb.upsertBackupFile({
    user: '_system', folderType: 'data', localPath: daily1LrcPath, remotePath: oldDailyLrcRemote,
    size: Buffer.byteLength('[00:00.00]存量歌词内容'), name: `music/joylae/${daily1LrcRel}`, mode: 'upload', status: 'verified', direction: 'upload',
  })
  openlistBackupDb.setBackupStatus(oldLrcRow1.id, 'verified', { size: Buffer.byteLength('[00:00.00]存量歌词内容') })

  // 3) Legacy verified _system/data synced track in 快乐儿歌 (pushing total migrated size > 1 MiB quota!)
  const bufKids1 = makeAudioFixture({ ext: 'flac', durationSec: 8, title: '存量儿歌一', artist: '歌手儿一', album: '专辑儿一' })
  const kids1Base = '存量儿歌一 - 歌手儿一 - flac - 专辑儿一'
  const kids1Rel = `快乐儿歌/${kids1Base}.flac`
  const kids1Path = path.join(musicDir, kids1Rel)
  fs.writeFileSync(kids1Path, bufKids1)
  fileCache.indexManager.update('joylae', {
    id: 'kw_kids1', songmid: 'kids1', source: 'kw', name: '存量儿歌一', singer: '歌手儿一', album: '专辑儿一',
    interval: '00:08', quality: 'flac', filename: kids1Rel, subPath: '快乐儿歌',
    folder: 'music', mtime: Date.now() - 30000, size: bufKids1.length, ext: 'flac',
  }, 'music', 'data')
  const oldKidsRemote = `/lx/_data/music/joylae/${kids1Rel}`
  mockOpenList.remote.set(oldKidsRemote, { body: bufKids1, modified: new Date().toISOString() })
  const oldRow2 = openlistBackupDb.upsertBackupFile({
    user: '_system', folderType: 'data', localPath: kids1Path, remotePath: oldKidsRemote,
    size: bufKids1.length, name: `music/joylae/${kids1Rel}`, mode: 'upload', status: 'verified', direction: 'upload',
  })
  openlistBackupDb.setBackupStatus(oldRow2.id, 'verified', { size: bufKids1.length })

  // 4) Unuploaded local track in 快乐儿歌 -> MUST move into cache/ and queue for OpenList upload!
  const bufUnuploaded = makeAudioFixture({ ext: 'mp3', durationSec: 8, title: '未上云儿歌', artist: '歌手儿二', album: '专辑儿二' })
  const unupBase = '未上云儿歌 - 歌手儿二 - 320k - 专辑儿二'
  const unupRel = `快乐儿歌/${unupBase}.mp3`
  const unupPath = path.join(musicDir, unupRel)
  fs.writeFileSync(unupPath, bufUnuploaded)
  fileCache.indexManager.update('joylae', {
    id: 'tx_unup1', songmid: 'unup1', source: 'tx', name: '未上云儿歌', singer: '歌手儿二', album: '专辑儿二',
    interval: '00:08', quality: '320k', filename: unupRel, subPath: '快乐儿歌',
    folder: 'music', mtime: Date.now() - 10000, size: bufUnuploaded.length, ext: 'mp3',
  }, 'music', 'data')

  const userSpace = getUserSpace('joylae')
  await userSpace.listManage.listDataManage.listDataOverwrite({
    defaultList: [], loveList: [],
    userList: [
      { id: 'pl_daily', name: '每日推荐', source: 'tx', list: [{ id: 'wy_legacy1', songmid: 'legacy1', source: 'wy', name: '存量日推一', singer: '歌手日一', interval: '00:08' }] },
      { id: 'pl_kids', name: '快乐儿歌', source: 'tx', list: [
        { id: 'kw_kids1', songmid: 'kids1', source: 'kw', name: '存量儿歌一', singer: '歌手儿一', interval: '00:08' },
        { id: 'tx_unup1', songmid: 'unup1', source: 'tx', name: '未上云儿歌', singer: '歌手儿二', interval: '00:08' },
      ] },
    ],
  })

  syncDownloadTask.saveSyncDownloadData('joylae', {
    enabled: true, preferredQuality: 'flac', storageLocation: 'data',
    downloadLyric: true, embedLyric: false, skipExisting: true,
    playlists: {
      pl_daily: { enabled: true, lastSyncTime: null, failedSongs: [] },
      pl_kids: { enabled: true, lastSyncTime: null, failedSongs: [] },
    },
    lastSyncTime: null, lastSyncResult: null,
  })

  const res = await syncDownloadTask.migrateSyncStorage('joylae', 'cache')
  assert.equal(res.moved, 3)
  assert.equal(res.errors, 0)
  await waitForOpenListIdle()
  await openlistBackup.verifyPending()
  await new Promise(r => setTimeout(r, 200))

  // Zero re-uploads for the 2 already-backed-up legacy songs; ONLY the 1 unuploaded song uploaded!
  assert.deepEqual(mockOpenList.uploads, [`/lx/joylae/cache/${unupBase}.mp3`], 'already-backed-up songs must use remote move with 0 re-uploads')
  assert.ok(mockOpenList.moves.length >= 2, 'expected remote move ops for legacy verified files')
  assert.ok(mockOpenList.remote.has(`/lx/joylae/cache/${daily1Base}.flac`))
  assert.ok(mockOpenList.remote.has(`/lx/joylae/cache/${daily1Base}.lrc`))
  assert.ok(mockOpenList.remote.has(`/lx/joylae/cache/${kids1Base}.flac`))
  assert.ok(mockOpenList.remote.has(`/lx/joylae/cache/${unupBase}.mp3`))
  assert.equal(mockOpenList.remote.has(oldDailyRemote), false, 'old _data remote audio should be moved, not copied')
  assert.equal(mockOpenList.remote.has(oldKidsRemote), false, 'old _data remote audio should be moved, not copied')

  // SQLite rows in joylae/cache have full songmid / source / quality / cache_metadata, and old _system/data rows soft-deleted
  const newDailyRow = openlistBackupDb.getBackupByLocalPath('joylae', 'cache', path.join(cacheDir, `${daily1Base}.flac`))
  assert.equal(newDailyRow?.status, 'verified')
  assert.equal(newDailyRow?.source, 'wy')
  assert.equal(newDailyRow?.songmid, 'wy_legacy1')
  assert.equal(newDailyRow?.quality, 'flac')
  assert.ok(newDailyRow?.cache_metadata && JSON.parse(newDailyRow.cache_metadata).name === '存量日推一')
  assert.ok(openlistBackupDb.getBackupById(oldRow1.id)?.deleted_at, 'old _system/data row must be soft-deleted')
  assert.ok(openlistBackupDb.getBackupById(oldRow2.id)?.deleted_at, 'old _system/data row must be soft-deleted')

  // Old playlist subdirs cleaned; manual download in music root untouched!
  assert.equal(fs.existsSync(dailyDir), false, 'empty 每日推荐 dir must be cleaned')
  assert.equal(fs.existsSync(kidsDir), false, 'empty 快乐儿歌 dir must be cleaned')
  assert.ok(fs.existsSync(manualPath), 'manual download in music root must stay untouched')
  const remainingMusicItems = fileCache.indexManager.getAll('joylae', 'music', 'data')
  assert.equal(remainingMusicItems.length, 1)
  assert.equal(remainingMusicItems[0].id, 'tx_manual1')

  // Local cache converged under 1 MiB quota
  const localCacheBytes = totalAudioBytesInDir(cacheDir)
  assert.ok(localCacheBytes <= 1 * 1024 * 1024, `expected migrated local cache <= 1 MiB, got ${localCacheBytes}`)

  // Persist storageLocation='cache' & verify idempotent re-run does nothing and next sync resolves 0 songs!
  const cfg = syncDownloadTask.getSyncDownloadData('joylae')
  cfg.storageLocation = 'cache'
  syncDownloadTask.saveSyncDownloadData('joylae', cfg)
  const res2 = await syncDownloadTask.migrateSyncStorage('joylae', 'cache')
  assert.equal(res2.moved, 0)
  assert.equal(res2.errors, 0)

  let resolverCallsAfterMigration = 0
  syncDownloadTask.setSongResolver(async () => {
    resolverCallsAfterMigration++
    throw new Error('must not resolve online after migration to cache')
  })
  await syncDownloadTask.triggerUserSync('joylae')
  await waitForSyncDone('joylae')
  assert.equal(resolverCallsAfterMigration, 0)
})

test('存量迁移防远端碰撞自动消歧、迁纯云端歌词并软删旧附件、剥离 Base64 且离线异常不误删源记录', async t => {
  const { mockOpenList } = await createSandbox(t, {
    'backup.openlist.types': ['music'],
    'user.enableCacheSizeLimit': true,
    'user.cacheSizeLimit': 2000,
    'openlist.userBackups': JSON.stringify([
      { user: 'joylae', enabled: true, backupCache: true, backupDownload: true, backupSnapshot: false, mode: 'upload' },
    ]),
  })

  const musicDir = fileCache.getCacheDir('joylae', true, 'data')
  const cacheDir = fileCache.getCacheDir('joylae', false, 'data')
  const plDir = path.join(musicDir, '边界歌单')
  fs.mkdirSync(plDir, { recursive: true })
  fs.mkdirSync(cacheDir, { recursive: true })

  // 1) Pre-existing DIFFERENT-sized file at flat cache remote path -> migration must disambiguate with (songId) without overwriting
  const existingForeignBytes = makeAudioFixture({ ext: 'flac', durationSec: 12, title: '异曲同名', artist: '同名歌手', album: '同名专辑' })
  const collideBase = '同名冲突曲 - 同名歌手 - flac - 同名专辑'
  const existingForeignRemote = `/lx/joylae/cache/${collideBase}.flac`
  mockOpenList.remote.set(existingForeignRemote, { body: existingForeignBytes, modified: new Date().toISOString() })

  const bufCollide = makeAudioFixture({ ext: 'flac', durationSec: 7, title: '同名冲突曲', artist: '同名歌手', album: '同名专辑' })
  assert.notEqual(bufCollide.length, existingForeignBytes.length)
  const collideRel = `边界歌单/${collideBase}.flac`
  const collideLocal = path.join(musicDir, collideRel)
  fs.writeFileSync(collideLocal, bufCollide)
  fileCache.indexManager.update('joylae', {
    id: 'wy_collide1', songmid: 'collide1', source: 'wy', name: '同名冲突曲', singer: '同名歌手', album: '同名专辑',
    interval: '00:07', quality: 'flac', filename: collideRel, subPath: '边界歌单',
    img: 'data:image/png;base64,AAAA',
    folder: 'music', mtime: Date.now() - 20000, size: bufCollide.length, ext: 'flac',
  }, 'music', 'data')
  const oldCollideRemote = `/lx/_data/music/joylae/${collideRel}`
  mockOpenList.remote.set(oldCollideRemote, { body: bufCollide, modified: new Date().toISOString() })
  const collideRow = openlistBackupDb.upsertBackupFile({
    user: '_system', folderType: 'data', localPath: collideLocal, remotePath: oldCollideRemote,
    size: bufCollide.length, name: `music/joylae/${collideRel}`, mode: 'upload', status: 'verified', direction: 'upload',
  })
  openlistBackupDb.setBackupStatus(collideRow.id, 'verified', { size: bufCollide.length })

  // 2) User-level joylae/music row with a PURE-CLOUD .lrc attachment (local .lrc absent)
  const bufUserMusic = makeAudioFixture({ ext: 'flac', durationSec: 7, title: '纯云端歌词曲', artist: '歌词歌手', album: '歌词专辑' })
  const umBase = '纯云端歌词曲 - 歌词歌手 - flac - 歌词专辑'
  const umRel = `边界歌单/${umBase}.flac`
  const umLocal = path.join(musicDir, umRel)
  const umLrcLocal = path.join(musicDir, `边界歌单/${umBase}.lrc`)
  fs.writeFileSync(umLocal, bufUserMusic)
  // Deliberately DO NOT write umLrcLocal locally — only exist in cloud + attachment table
  fileCache.indexManager.update('joylae', {
    id: 'tx_um1', songmid: 'um1', source: 'tx', name: '纯云端歌词曲', singer: '歌词歌手', album: '歌词专辑',
    interval: '00:07', quality: 'flac', filename: umRel, subPath: '边界歌单',
    folder: 'music', mtime: Date.now() - 10000, size: bufUserMusic.length, ext: 'flac',
  }, 'music', 'data')
  const oldUmRemote = `/lx/joylae/music/${umRel}`
  const oldUmLrcRemote = `/lx/joylae/music/边界歌单/${umBase}.lrc`
  const lrcBytes = Buffer.from('[00:00.00]纯云端歌词')
  mockOpenList.remote.set(oldUmRemote, { body: bufUserMusic, modified: new Date().toISOString() })
  mockOpenList.remote.set(oldUmLrcRemote, { body: lrcBytes, modified: new Date().toISOString() })
  const umRow = openlistBackupDb.upsertBackupFile({
    user: 'joylae', folderType: 'music', localPath: umLocal, remotePath: oldUmRemote,
    size: bufUserMusic.length, name: umRel, source: 'tx', songmid: 'tx_um1', quality: 'flac',
    mode: 'upload', status: 'verified', direction: 'upload',
  })
  openlistBackupDb.setBackupStatus(umRow.id, 'verified', { size: bufUserMusic.length })
  const oldAtt = openlistBackupDb.upsertAttachment({
    backupFileId: umRow.id, user: 'joylae', folderType: 'music',
    localPath: umLrcLocal, remotePath: oldUmLrcRemote, category: 'lyric', size: lrcBytes.length, status: 'verified',
  })
  openlistBackupDb.setAttachmentStatus(oldAtt.id, 'verified', { size: lrcBytes.length })

  const userSpace = getUserSpace('joylae')
  await userSpace.listManage.listDataManage.listDataOverwrite({
    defaultList: [], loveList: [],
    userList: [{
      id: 'pl_edge', name: '边界歌单', source: 'tx',
      list: [
        { id: 'wy_collide1', songmid: 'collide1', source: 'wy', name: '同名冲突曲', singer: '同名歌手', interval: '00:07' },
        { id: 'tx_um1', songmid: 'um1', source: 'tx', name: '纯云端歌词曲', singer: '歌词歌手', interval: '00:07' },
      ],
    }],
  })
  syncDownloadTask.saveSyncDownloadData('joylae', {
    enabled: true, preferredQuality: 'flac', storageLocation: 'data',
    downloadLyric: true, embedLyric: false, skipExisting: true,
    playlists: { pl_edge: { enabled: true, lastSyncTime: null, failedSongs: [] } },
    lastSyncTime: null, lastSyncResult: null,
  })

  // Phase A: Disable cache backup -> migration must report errors > 0 WITHOUT soft-deleting source rows or moving local files
  ;(globalThis as any).lx.config['openlist.userBackups'] = JSON.stringify([
    { user: 'joylae', enabled: true, backupCache: false, backupDownload: true, backupSnapshot: false, mode: 'upload' },
  ])
  const failedAttempt = await syncDownloadTask.migrateSyncStorage('joylae', 'cache')
  assert.equal(failedAttempt.moved, 0)
  assert.equal(failedAttempt.errors, 2)
  assert.equal(openlistBackupDb.getBackupById(collideRow.id)?.deleted_at ?? null, null, 'must not soft-delete source row when cache backup unavailable')
  assert.equal(openlistBackupDb.getBackupById(umRow.id)?.deleted_at ?? null, null)
  assert.ok(fs.existsSync(collideLocal) && fs.existsSync(umLocal), 'local source files must remain intact for retry')

  // Phase B: Re-enable cache backup -> retry succeeds cleanly with collision disambiguation & pure-cloud .lrc migration
  ;(globalThis as any).lx.config['openlist.userBackups'] = JSON.stringify([
    { user: 'joylae', enabled: true, backupCache: true, backupDownload: true, backupSnapshot: false, mode: 'upload' },
  ])
  const res = await syncDownloadTask.migrateSyncStorage('joylae', 'cache')
  assert.equal(res.moved, 2)
  assert.equal(res.errors, 0)

  // Collision track disambiguated to (wy_collide1) without overwriting existing foreign remote file
  const disambigName = `${collideBase} (wy_collide1).flac`
  assert.deepEqual(mockOpenList.remote.get(existingForeignRemote)?.body, existingForeignBytes, 'foreign remote file must remain untouched')
  assert.deepEqual(mockOpenList.remote.get(`/lx/joylae/cache/${disambigName}`)?.body, bufCollide, 'colliding track must move to disambiguated path')
  const cachedCollide = fileCache.getIndexItemByFilename(disambigName, 'joylae', 'data')
  assert.ok(cachedCollide, 'disambiguated track must be indexed in cache_index.json')
  assert.equal(cachedCollide.img || '', '', 'inline data:image/ base64 must be stripped from cache_index.json')
  const localRecord = openlistBackupDb.getLocalFile('joylae', path.join(cacheDir, disambigName))
  assert.ok(localRecord && !localRecord.deleted_at, 'retained migrated file must be registered in openlist_local_files')

  // Pure-cloud .lrc migrated to /lx/joylae/cache/ and old joylae/music attachment soft-deleted
  assert.deepEqual(mockOpenList.remote.get(`/lx/joylae/cache/${umBase}.lrc`)?.body, lrcBytes, 'pure-cloud .lrc must be migrated to cache remote')
  assert.equal(mockOpenList.remote.has(oldUmLrcRemote), false)
  const newUmRow = openlistBackupDb.getBackupByLocalPath('joylae', 'cache', path.join(cacheDir, `${umBase}.flac`))
  assert.ok(newUmRow && openlistBackupDb.listAttachments(newUmRow.id).some(a => a.remote_path === `/lx/joylae/cache/${umBase}.lrc` && a.status === 'verified'))
  const oldAttAfter = openlistBackupDb.getBackupDb().prepare('SELECT deleted_at FROM openlist_backup_attachments WHERE id = ?').get(oldAtt.id) as { deleted_at: number | null }
  assert.ok(oldAttAfter?.deleted_at, 'old joylae/music attachment row must be soft-deleted after migration')
})

test('手动删除 music 与 cache 曲目直接本地加 OpenList 双删（含仅存云端残留），而自动配额淘汰仅删本地保留云端', async t => {
  const { mockOpenList } = await createSandbox(t, {
    'backup.openlist.types': [],
    'user.enableCacheSizeLimit': true,
    'user.cacheSizeLimit': 1, // 1 MiB quota for automatic cache eviction check
    'openlist.userBackups': JSON.stringify([
      { user: 'joylae', enabled: true, backupCache: true, backupDownload: true, backupSnapshot: false, mode: 'upload' },
    ]),
  })

  const musicDir = fileCache.getCacheDir('joylae', true, 'data')
  const cacheDir = fileCache.getCacheDir('joylae', false, 'data')
  fs.mkdirSync(musicDir, { recursive: true })
  fs.mkdirSync(cacheDir, { recursive: true })

  // 1) Manual download in music/ with .lrc sidecar
  const bufDl = makeAudioFixture({ ext: 'flac', durationSec: 8, title: '双删下载曲', artist: '歌手甲', album: '专辑甲' })
  const dlBase = '双删下载曲 - 歌手甲 - flac - 专辑甲'
  const dlName = `${dlBase}.flac`
  const dlLrcName = `${dlBase}.lrc`
  const dlLocal = path.join(musicDir, dlName)
  const dlLrcLocal = path.join(musicDir, dlLrcName)
  fs.writeFileSync(dlLocal, bufDl)
  fs.writeFileSync(dlLrcLocal, '[00:00.00]双删歌词')
  fileCache.indexManager.update('joylae', {
    id: 'wy_dl_del1', songmid: 'dl_del1', source: 'wy', name: '双删下载曲', singer: '歌手甲', album: '专辑甲',
    interval: '00:08', quality: 'flac', filename: dlName, lyricFilename: dlLrcName, hasLyric: true,
    folder: 'music', mtime: Date.now() - 20000, size: bufDl.length, ext: 'flac',
  }, 'music', 'data')
  openlistBackup.onFileCached('joylae', 'music', dlLocal, {
    source: 'wy', songmid: 'wy_dl_del1', quality: 'flac', origin: 'platform', explicit: true,
  })

  // 2) Two cached tracks in cache/ (~700 KiB each => ~1.4 MiB > 1 MiB quota!)
  const bufOldCache = makeAudioFixture({ ext: 'flac', durationSec: 8, title: '自动淘汰曲', artist: '歌手乙', album: '专辑乙' })
  const oldCacheName = '自动淘汰曲 - 歌手乙 - flac - 专辑乙.flac'
  const oldCacheLocal = path.join(cacheDir, oldCacheName)
  fs.writeFileSync(oldCacheLocal, bufOldCache)
  const oldTime = new Date(Date.now() - 3600_000)
  fs.utimesSync(oldCacheLocal, oldTime, oldTime)
  fileCache.indexManager.update('joylae', {
    id: 'tx_evict1', songmid: 'evict1', source: 'tx', name: '自动淘汰曲', singer: '歌手乙', album: '专辑乙',
    interval: '00:08', quality: 'flac', filename: oldCacheName,
    folder: 'cache', mtime: oldTime.getTime(), size: bufOldCache.length, ext: 'flac',
  }, 'cache', 'data')
  openlistBackup.onFileCached('joylae', 'cache', oldCacheLocal, {
    source: 'tx', songmid: 'tx_evict1', quality: 'flac', origin: 'platform', explicit: true,
  })

  const bufNewCache = makeAudioFixture({ ext: 'flac', durationSec: 8, title: '手动双删缓存曲', artist: '歌手丙', album: '专辑丙' })
  const newCacheName = '手动双删缓存曲 - 歌手丙 - flac - 专辑丙.flac'
  const newCacheLocal = path.join(cacheDir, newCacheName)
  fs.writeFileSync(newCacheLocal, bufNewCache)
  fileCache.indexManager.update('joylae', {
    id: 'tx_c_del1', songmid: 'c_del1', source: 'tx', name: '手动双删缓存曲', singer: '歌手丙', album: '专辑丙',
    interval: '00:08', quality: 'flac', filename: newCacheName,
    folder: 'cache', mtime: Date.now(), size: bufNewCache.length, ext: 'flac',
  }, 'cache', 'data')
  openlistBackup.onFileCached('joylae', 'cache', newCacheLocal, {
    source: 'tx', songmid: 'tx_c_del1', quality: 'flac', origin: 'platform', explicit: true,
  })

  await waitForOpenListIdle()
  await openlistBackup.verifyPending()
  await new Promise(r => setTimeout(r, 300))

  // A) Automatic quota cleanup after verifyPending MUST evict oldCacheLocal locally while KEEPING its OpenList cloud backup!
  assert.equal(fs.existsSync(oldCacheLocal), false, 'older cache track should be evicted locally by 1 MiB quota')
  assert.ok(mockOpenList.remote.has(`/lx/joylae/cache/${oldCacheName}`), 'automatic quota eviction must preserve OpenList cloud copy')
  assert.equal(openlistBackupDb.getBackupByLocalPath('joylae', 'cache', oldCacheLocal)?.status, 'verified')

  // B) Manual delete of music track -> deletes BOTH local files (.flac + .lrc) AND OpenList remote files + DB rows
  assert.ok(mockOpenList.remote.has(`/lx/joylae/music/${dlName}`))
  assert.ok(mockOpenList.remote.has(`/lx/joylae/music/${dlLrcName}`))
  const rmMusicLocal = fileCache.removeCacheFile(dlName, 'joylae', 'music')
  assert.equal(rmMusicLocal.deleted, true)
  assert.equal(rmMusicLocal.filePath, dlLocal)
  const rmMusicCloud = await openlistBackup.deleteOpenlistBackupsForManualRemove('joylae', [{
    filename: dlName, folder: rmMusicLocal.folder || 'music', localPath: rmMusicLocal.filePath,
  }])
  assert.equal(rmMusicCloud.deleted, 1)
  assert.deepEqual(rmMusicCloud.remoteFailed, [])
  assert.equal(fs.existsSync(dlLocal), false)
  assert.equal(fs.existsSync(dlLrcLocal), false)
  assert.equal(mockOpenList.remote.has(`/lx/joylae/music/${dlName}`), false, 'manual delete must remove music audio from OpenList')
  assert.equal(mockOpenList.remote.has(`/lx/joylae/music/${dlLrcName}`), false, 'manual delete must remove music .lrc attachment from OpenList')
  assert.ok(openlistBackupDb.getBackupByLocalPath('joylae', 'music', dlLocal)?.deleted_at, 'music backup row must be soft-deleted')

  // C) Manual delete of retained cache track -> deletes BOTH local cache file AND OpenList remote copy + DB row
  const rmCacheLocal = fileCache.removeCacheFile(newCacheName, 'joylae', 'cache')
  assert.equal(rmCacheLocal.deleted, true)
  const rmCacheCloud = await openlistBackup.deleteOpenlistBackupsForManualRemove('joylae', [{
    filename: newCacheName, folder: 'cache', localPath: rmCacheLocal.filePath,
  }])
  assert.equal(rmCacheCloud.deleted, 1)
  assert.deepEqual(rmCacheCloud.remoteFailed, [])
  assert.equal(fs.existsSync(newCacheLocal), false)
  assert.equal(mockOpenList.remote.has(`/lx/joylae/cache/${newCacheName}`), false, 'manual delete of cache track must remove OpenList copy')
  assert.ok(openlistBackupDb.getBackupByLocalPath('joylae', 'cache', newCacheLocal)?.deleted_at)

  // D) Manual delete when local file is ALREADY absent (cloud-only residual) -> still removes OpenList remote copy + DB row
  const rmCloudOnlyLocal = fileCache.removeCacheFile(oldCacheName, 'joylae', 'cache')
  assert.equal(rmCloudOnlyLocal.deleted, false)
  const rmCloudOnly = await openlistBackup.deleteOpenlistBackupsForManualRemove('joylae', [{
    filename: oldCacheName, folder: 'cache',
  }])
  assert.equal(rmCloudOnly.deleted, 1)
  assert.deepEqual(rmCloudOnly.remoteFailed, [])
  assert.equal(mockOpenList.remote.has(`/lx/joylae/cache/${oldCacheName}`), false, 'cloud-only residual must also be deleted from OpenList')
  assert.ok(openlistBackupDb.getBackupByLocalPath('joylae', 'cache', oldCacheLocal)?.deleted_at)
  const afterWebCheck = await openlistBackup.resolveWebOpenlistPlaybackCache('joylae', {
    id: 'tx_evict1', songmid: 'evict1', source: 'tx', name: '自动淘汰曲', singer: '歌手乙', albumName: '专辑乙', interval: '00:08',
  }, 'flac')
  assert.equal(afterWebCheck.exists, false, 'deleted cloud track must no longer resolve for playback')

  // E) openlist.recoveryManifest=false skips _system/recovery manifest publication during full sync
  mockOpenList.remote.clear()
  ;(globalThis as any).lx.config['openlist.recoveryManifest'] = false
  const noRecSummary = await openlistBackup.runSyncNow()
  assert.deepEqual(noRecSummary.errors, [])
  assert.equal(
    [...mockOpenList.remote.keys()].some(k => k.includes('/_system/recovery/')),
    false,
    'openlist.recoveryManifest=false must not write any _system/recovery files to cloud',
  )
})

test('OpenListClient.ensureDir 兼容顶层虚拟命名空间父目录不支持 mkdir 的场景', async t => {
  const { OpenListClient } = require('../../src/server/openlist/openlistClient') as typeof import('../../src/server/openlist/openlistClient')
  const mkdirCalls: string[] = []
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}
    const json = (data: any, code = 200) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ code, message: code === 200 ? 'success' : 'storage not found', data }))
    }
    if (req.url === '/api/fs/mkdir') {
      mkdirCalls.push(body.path)
      if (body.path === '/joylae') return json(null, 500) // virtual VFS parent has no backing storage
      return json({})
    }
    if (req.url === '/api/fs/get') {
      if (body.path === '/joylae') return json({ name: 'joylae', is_dir: true, size: 0 })
      return json(null, 404)
    }
    json(null, 404)
  })
  await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve))
  t.after(() => { srv.closeAllConnections(); srv.close() })
  const baseUrl = `http://127.0.0.1:${(srv.address() as any).port}`
  const cl = new OpenListClient({ endpoint: baseUrl, username: '', password: '', token: 'tok', root: '/' })
  await cl.ensureDir('/joylae/music/子目录')
  assert.deepEqual(mkdirCalls, ['/joylae', '/joylae/music', '/joylae/music/子目录'])
})
