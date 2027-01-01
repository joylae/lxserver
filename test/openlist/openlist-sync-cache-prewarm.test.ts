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
  close: () => Promise<void>
}

async function startMockOpenList(): Promise<MockOpenListState> {
  const remote = new Map<string, { body: Buffer; modified: string }>()
  const uploads: string[] = []
  const moves: Array<{ srcDir: string; dstDir: string; names: string[] }> = []
  const renames: Array<{ path: string; name: string }> = []
  const rawReads: string[] = []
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
    close: async () => {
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
    openlistBackup.cancelEventSync()
    openlistBackup.stopVerifyScheduler()
    await waitForOpenListIdle(5000).catch(() => {})
    openlistBackupDb.closeBackupDb()
    fileCache.indexManager.discard('joylae', 'cache', 'data')
    fileCache.indexManager.discard('joylae', 'music', 'data')
    await mockOpenList.close()
    ;(globalThis as any).lx = prevLx
    fs.rmSync(temp, { recursive: true, force: true })
  })

  return { temp, dataPath, userPath, mockOpenList }
}

test('01: backupDownload=true 时 data/music 下手动下载优先走用户级 music 备份并写入无 Base64 曲目索引', async t => {
  const { dataPath, mockOpenList } = await createSandbox(t, {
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

test('01: 本地 cache 淘汰后，跨平台换源歌曲经 Web 与 Subsonic(代理+实时转码)直接命中 OpenList 且拒绝 Live/错时长版本', async t => {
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
})
