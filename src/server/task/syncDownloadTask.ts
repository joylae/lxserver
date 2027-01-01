import { capQuality, getQualityRank, isQualityAllowedForTarget } from '../music/downloadQuality'
import { collectCacheMediaAsync } from '../music/cacheCleanup'
import fs from 'node:fs'
import path from 'node:path'
import * as fileCache from '../music/fileCache'
import { customIndexManager, getCustomMusicDir } from '../music/customMusicManager'
import { syncLog } from '@/utils/log4js'
import { getUserSpace } from '@/user'
import { File } from '@/constants'
import { getUserDirname } from '@/user/data'
import { ScheduledTask, TaskExecutionResult } from './types'

// ─────────────────────────────────────────────
// Types
// ─────────────────────────────────────────────

export interface SyncDownloadPlaylistConfig {
  enabled: boolean
  lastSyncTime: number | null
  failedSongs: SyncFailedSong[]
  /** 记录每首已处理歌曲对应的目标音质（songId -> 请求过的 preferredQuality），避免音质降级/格式纠正后每次同步重复请求音源 */
  resolvedQualities?: Record<string, string>
  /** 记录跨平台换源后的本地歌曲 ID 映射（原歌单 songId -> 实际落盘 songId），避免下次同步误删并重下 */
  altSongIds?: Record<string, string>
}

export interface SyncFailedSong {
  id: string
  name: string
  singer: string
  reason: string
  category?: 'strict_quality' | 'source_restricted' | 'download_failed' | 'resolve_failed'
  source?: string
  cover?: string
  interval?: string
  album?: string
}

export const SYNC_STORAGE_LOCATIONS = ['root', 'data', 'custom', 'cache'] as const
export type SyncStorageLocation = typeof SYNC_STORAGE_LOCATIONS[number]

export interface SyncDownloadData {
  enabled: boolean
  preferredQuality?: string // 歌单同步下载指定音质 ('128k' | '320k' | 'flac' | 'flac24bit' 等，默认 '320k')
  storageLocation?: SyncStorageLocation // 同步下载存储位置，默认 'data'
  lastCustomMusicDir?: string // 上次记录/生效的自定义音乐目录物理路径
  downloadLyric?: boolean // 同步下载时是否下载 .lrc 歌词文件，默认 true
  embedLyric?: boolean   // 同步下载时是否将歌词写入音频文件的 USLT 标签，默认 true
  applyDirTemplate?: boolean // 同步下载歌单时是否在歌单目录下再叠加目录模板子目录，默认 false
  skipExisting?: boolean // 本地已有歌曲直接跳过（不检查音质升级、不请求音源），默认 false
  allowQualityFallback?: boolean // 是否允许音质自动降级（false = 严格目标音质），默认 true
  sourceFallbackMode?: 'auto' | 'original_only' | 'preferred_order' // 换源策略，默认 'auto'
  preferredFallbackSources?: string[] // 'preferred_order' 模式下允许回退的平台及顺序
  fallbackPriority?: 'quality_first' | 'source_first' // 同时允许换源与降级时的回退顺序，默认 'quality_first'
  strictMatch?: boolean // 跨平台换源是否开启严格版本/时长防错配校验，默认 false
  requestDelayMs?: number // 单曲下载请求间隔（毫秒，防限流），默认 0
  playlists: Record<string, SyncDownloadPlaylistConfig>
  lastSyncTime: number | null
  lastSyncResult: string | null
}

export interface PinnedLeaderboardItem {
  source: string
  bangid: string
  name: string
  pinnedAt?: number
}

export interface QishuiCredential {
  deviceId: string
  accessCode: string
  openId: string
  userId: string
  ticket: string
  guardKey: string
  guardCert: string
  guardTsSign: string
  expiresAt: number
  user: {
    id: string
    nickname: string
    avatar?: string
    isVip?: boolean
  }
}

export interface QishuiUserProfile {
  enabled: boolean
  mode: 'anonymous' | 'account'
  reportPreference: boolean
  deviceId?: string
  credential?: QishuiCredential
  updatedAt?: number
}

export interface UserData {
  syncDownload?: SyncDownloadData
  pinnedLeaderboards?: PinnedLeaderboardItem[]
  qishui?: QishuiUserProfile
  token?: {
    enabled: boolean
    tokens: Array<{
      token: string
      name: string
      createdAt: number
      expiresAt: number | null
      lastUsed?: number
      disabled?: boolean
    }>
  }
  soundEffects?: Record<string, any>
  namingPresets?: NamingTemplatePreset[]
  platformTemplates?: Record<string, PlatformTemplateConfig>
}

export interface PlatformTemplateConfig {
  enabled: boolean
  namingPattern?: string
  customNamingTemplate?: string
  downloadDirTemplate?: string
  updatedAt?: number
}

export interface NamingTemplatePreset {
  id: string
  name: string
  type: 'dir' | 'filename'
  template: string
  createdAt: number
  updatedAt?: number
}

export interface SyncProgressLog {
  time: number
  msg: string
}

export interface SyncProgress {
  isRunning: boolean
  isPaused?: boolean
  startTime: number | null
  currentListId: string
  currentListName: string
  currentSongName: string
  currentSongIndex: number        // 当前歌单内正在下载第几首 (1-based)
  currentListTotalSongs: number   // 当前歌单内需下载总数
  totalSongs: number              // 总计需下载数 (整体)
  overallCurrent: number          // 总计已处理数 (整体)
  successCount: number            // 成功下载数
  addCount: number                // 实际新增/更新下载数
  deleteCount: number             // 删除移除歌曲数
  failCount: number               // 失败数
  log: SyncProgressLog[]          // 最新 100 条
}

export interface SyncResolvePolicy {
  signal?: AbortSignal
  allowQualityFallback?: boolean
  sourceFallbackMode?: 'auto' | 'original_only' | 'preferred_order'
  preferredFallbackSources?: string[]
  fallbackPriority?: 'quality_first' | 'source_first'
  strictMatch?: boolean
}

type SongResolver = (
  songInfo: any,
  quality: string,
  username: string,
  policy?: SyncResolvePolicy
) => Promise<{ url: string; quality: string; songInfo?: any; requestedSource?: string; downloadSource?: string; sourceName?: string }>

// ─────────────────────────────────────────────
// Resolver 注入（由 server.ts 在启动时设置）
// ─────────────────────────────────────────────
let _resolver: SongResolver | null = null
export const setSongResolver = (fn: SongResolver) => {
  _resolver = fn
}

const resolveQualityRank = (quality?: string): number => getQualityRank(quality, 3)

// ─────────────────────────────────────────────
// 运行时进度状态 & 中止控制器（每个用户独立）
// ─────────────────────────────────────────────
const progressMap = new Map<string, SyncProgress>()
const activeAbortControllers = new Map<string, AbortController>()

const getProgress = (username: string): SyncProgress => {
  if (!progressMap.has(username)) {
    progressMap.set(username, {
      isRunning: false,
      isPaused: false,
      startTime: null,
      currentListId: '',
      currentListName: '',
      currentSongName: '',
      currentSongIndex: 0,
      currentListTotalSongs: 0,
      totalSongs: 0,
      overallCurrent: 0,
      successCount: 0,
      addCount: 0,
      deleteCount: 0,
      failCount: 0,
      log: [],
    })
  }
  return progressMap.get(username)!
}

export const cancelUserSync = (username: string): boolean => {
  const controller = activeAbortControllers.get(username)
  if (controller) {
    controller.abort()
    activeAbortControllers.delete(username)
  }
  fileCache.stopUserTasks(username)
  const progress = getProgress(username)
  if (progress.isRunning || controller) {
    progress.isRunning = false
    progress.isPaused = false
    progress.currentSongName = ''
    addLog(progress, '用户已暂停/停止同步任务')
    return true
  }
  return false
}

const addLog = (progress: SyncProgress, msg: string) => {
  progress.log.push({ time: Date.now(), msg })
  if (progress.log.length > 100) progress.log.shift()
}

export const getUserSyncProgress = (username: string) => {
  return getProgress(username)
}

export const getAllSyncProgress = () => {
  return Object.fromEntries(progressMap)
}

// ─────────────────────────────────────────────
// data.json 读写管理
// ─────────────────────────────────────────────
const DATA_FILE_NAME = 'data.json'

const getUserDataPath = (username: string) => {
  const userDir = path.join(global.lx.userPath, getUserDirname(username))
  return path.join(userDir, DATA_FILE_NAME)
}

export const loadUserData = (username: string): UserData => {
  const filePath = getUserDataPath(username)
  if (!fs.existsSync(filePath)) return {}
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as UserData
  } catch {
    return {}
  }
}

export const saveUserData = (username: string, data: UserData): void => {
  const filePath = getUserDataPath(username)
  const dir = path.dirname(filePath)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
  const tmp = filePath + '.tmp'
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf-8')
    fs.renameSync(tmp, filePath)
  } catch (e) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp) } catch { }
    throw e
  }
}

export const getSyncDownloadData = (username: string): SyncDownloadData => {
  const data = loadUserData(username)
  if (data.syncDownload?.preferredQuality)
    data.syncDownload.preferredQuality = capQuality(data.syncDownload.preferredQuality)
  return data.syncDownload ?? {
    enabled: false,
    applyDirTemplate: false,
    skipExisting: false,
    playlists: {},
    lastSyncTime: null,
    lastSyncResult: null,
  }
}

export const saveSyncDownloadData = (username: string, syncData: SyncDownloadData): void => {
  const data = loadUserData(username)
  data.syncDownload = syncData
  saveUserData(username, data)
}

export const getPinnedLeaderboards = (username: string): PinnedLeaderboardItem[] => {
  const data = loadUserData(username)
  return Array.isArray(data.pinnedLeaderboards) ? data.pinnedLeaderboards : []
}

export const savePinnedLeaderboards = (username: string, items: PinnedLeaderboardItem[]): void => {
  const data = loadUserData(username)
  data.pinnedLeaderboards = items
  saveUserData(username, data)
}

export const getNamingPresets = (username: string): NamingTemplatePreset[] => {
  const data = loadUserData(username)
  if (!Array.isArray(data.namingPresets)) return []
  return data.namingPresets
    .filter((item): item is NamingTemplatePreset =>
      Boolean(item && typeof item === 'object' && typeof item.id === 'string' && typeof item.name === 'string' && (item.type === 'dir' || item.type === 'filename') && typeof item.template === 'string')
    )
    .slice(0, 60)
}

export const saveNamingPresets = (username: string, items: NamingTemplatePreset[]): NamingTemplatePreset[] => {
  const data = loadUserData(username)
  const sanitized = items
    .filter((item): item is NamingTemplatePreset =>
      Boolean(item && typeof item === 'object' && typeof item.id === 'string' && typeof item.name === 'string' && (item.type === 'dir' || item.type === 'filename') && typeof item.template === 'string')
    )
    .slice(0, 60)
  data.namingPresets = sanitized
  saveUserData(username, data)
  return sanitized
}

export const getPlatformTemplates = (username: string): Record<string, PlatformTemplateConfig> => {
  const data = loadUserData(username)
  if (!data.platformTemplates || typeof data.platformTemplates !== 'object') return {}
  return data.platformTemplates
}

export const savePlatformTemplates = (username: string, templates: Record<string, PlatformTemplateConfig>): Record<string, PlatformTemplateConfig> => {
  const data = loadUserData(username)
  data.platformTemplates = templates && typeof templates === 'object' ? templates : {}
  saveUserData(username, data)
  return data.platformTemplates
}

export const getQishuiProfile = (username: string): QishuiUserProfile => {
  const data = loadUserData(username)
  const raw = data.qishui
  if (!raw || typeof raw !== 'object') {
    return {
      enabled: false,
      mode: 'anonymous',
      reportPreference: false,
    }
  }
  const enabled = raw.enabled === true
  const mode: 'anonymous' | 'account' = raw.mode === 'account' && raw.credential ? 'account' : 'anonymous'
  return {
    enabled,
    mode,
    reportPreference: enabled && mode === 'account' ? raw.reportPreference === true : false,
    ...(enabled && raw.deviceId ? { deviceId: String(raw.deviceId) } : {}),
    ...(enabled && raw.credential ? { credential: raw.credential } : {}),
    ...(raw.updatedAt ? { updatedAt: Number(raw.updatedAt) } : {}),
  }
}

export const saveQishuiProfile = (username: string, profile: QishuiUserProfile): QishuiUserProfile => {
  const data = loadUserData(username)
  const enabled = profile.enabled === true
  const sanitized: QishuiUserProfile = enabled
    ? {
        enabled: true,
        mode: profile.mode === 'account' && profile.credential ? 'account' : 'anonymous',
        reportPreference: profile.reportPreference === true,
        ...(profile.deviceId ? { deviceId: profile.deviceId } : {}),
        ...(profile.credential ? { credential: profile.credential } : {}),
        updatedAt: Date.now(),
      }
    : {
        enabled: false,
        mode: 'anonymous',
        reportPreference: false,
        updatedAt: Date.now(),
      }
  data.qishui = sanitized
  saveUserData(username, data)
  return getQishuiProfile(username)
}

/**
 * 清理 data.json 中已被删除的歌单条目
 */
const cleanupStalePlaylists = (syncData: SyncDownloadData, validListIds: Set<string>): boolean => {
  let changed = false
  for (const id of Object.keys(syncData.playlists)) {
    if (!validListIds.has(id)) {
      delete syncData.playlists[id]
      changed = true
    }
  }
  return changed
}

// ─────────────────────────────────────────────
// 读取同步下载指定的音质（未单独配置则回退到用户首选音质或 320k）
// ─────────────────────────────────────────────
const getPreferredQuality = (username: string): string => {
  try {
    const syncData = getSyncDownloadData(username)
    if (syncData.preferredQuality && typeof syncData.preferredQuality === 'string') {
      return syncData.preferredQuality
    }
    const userSpace = getUserSpace(username)
    const settingsPath = path.join(userSpace.dataManage.userDir, File.userSettingsJSON)
    if (fs.existsSync(settingsPath)) {
      const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf-8'))
      if (settings.preferredQuality && typeof settings.preferredQuality === 'string') {
        return capQuality(settings.preferredQuality)
      }
    }
  } catch { }
  return '320k'
}

// ─────────────────────────────────────────────
// 超时控制工具函数
// ─────────────────────────────────────────────
const withTimeout = <T>(run: (signal: AbortSignal) => Promise<T>, timeoutMs: number, errorMsg: string, parent?: AbortSignal): Promise<T> => {
  const controller = new AbortController()
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal
  let timer: NodeJS.Timeout
  return Promise.race([
    run(signal),
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(errorMsg))
        controller.abort()
      }, timeoutMs)
    })
  ]).finally(() => {
    clearTimeout(timer)
  })
}

// ─────────────────────────────────────────────
// 核心：将单首歌曲下载到指定 subPath
// ─────────────────────────────────────────────
const RESOLVE_TIMEOUT_MS = 90000
const DOWNLOAD_TIMEOUT_MS = 120000 // 单曲下载超时 120s
const MIN_DISK_FREE_BYTES = 10 * 1024 * 1024 * 1024
const BACKPRESSURE_MIN_PENDING_BYTES = 64 * 1024 * 1024
const BACKPRESSURE_DEFAULT_PENDING_BYTES = 512 * 1024 * 1024
const BACKPRESSURE_POLL_MS = 2000
const BACKPRESSURE_STALL_TIMEOUT_MS = 10 * 60 * 1000
const BACKPRESSURE_MAX_UNAVAILABLE_STREAK = 3

/** 用于标识自定义目录模式的哨兵值（非 CACHE_ROOTS 枚举） */
const CACHE_LOCATION_CUSTOM = 'custom'
/** 用于标识共享播放缓存（云端预热）模式的哨兵值 */
const CACHE_LOCATION_SHARED = 'cache'

/**
 * 获取指定用户同步下载的有效存储位置。
 * 返回 CACHE_ROOTS.ROOT / CACHE_ROOTS.DATA 或哨兵 'custom' / 'cache'。
 */
const getEffectiveCacheLocation = (username: string): string => {
  try {
    const syncData = getSyncDownloadData(username)
    const loc = syncData.storageLocation || 'data'
    if (loc === 'root') return fileCache.CACHE_ROOTS.ROOT
    if (loc === 'custom') return CACHE_LOCATION_CUSTOM
    if (loc === 'cache') return CACHE_LOCATION_SHARED
    return fileCache.CACHE_ROOTS.DATA
  } catch {
    return fileCache.CACHE_ROOTS.DATA
  }
}

/**
 * 从配置中获取该用户的自定义音乐目录（仅在全局+用户双开时有效）
 * 目录不存在时自动创建。
 */
const getCustomSyncDir = (username: string): string | null => {
  try {
    const globalEnabled = !!global.lx.config['user.enableCustomMusicDir']
    if (!globalEnabled) return null
    const userCfg = (global.lx.config.users as any[])?.find((u: any) => u.name === username)
    if (!userCfg?.enableCustomMusicDir || !userCfg?.customMusicDir) return null
    const resolved = path.resolve(userCfg.customMusicDir)
    if (!fs.existsSync(resolved)) fs.mkdirSync(resolved, { recursive: true })
    return resolved
  } catch {
    return null
  }
}

/** custom 模式的 custom_index.json 存在 customDir 根下 */
const CUSTOM_SYNC_INDEX_FILE = 'custom_index.json'

const isActiveUserCustomDir = (customDir: string, username?: string): boolean => {
  if (!username) return false
  const activeDir = getCustomMusicDir(username)
  if (!activeDir) return false
  return path.resolve(activeDir) === path.resolve(customDir)
}

const loadCustomSyncIndex = (customDir: string, username?: string): Map<string, fileCache.CacheItem> => {
  if (username && isActiveUserCustomDir(customDir, username)) {
    try {
      const liveMap = customIndexManager.load(username)
      return new Map(liveMap.entries()) as unknown as Map<string, fileCache.CacheItem>
    } catch { /* fallback to direct disk read */ }
  }
  const indexPath = path.join(customDir, CUSTOM_SYNC_INDEX_FILE)
  if (!fs.existsSync(indexPath)) return new Map()
  try {
    const raw = JSON.parse(fs.readFileSync(indexPath, 'utf-8'))
    return new Map(Object.entries(raw) as [string, fileCache.CacheItem][])
  } catch { return new Map() }
}

const saveCustomSyncIndex = (customDir: string, index: Map<string, fileCache.CacheItem>, username?: string): void => {
  if (username && isActiveUserCustomDir(customDir, username)) {
    try {
      const liveMap = customIndexManager.load(username)
      liveMap.clear()
      for (const [key, item] of index.entries()) {
        liveMap.set(key, item as any)
      }
      customIndexManager.save(username)
      return
    } catch (e) {
      syncLog.error('[同步下载] 通过 customIndexManager 保存自定义目录索引失败，回退直接写入:', e)
    }
  }
  const indexPath = path.join(customDir, CUSTOM_SYNC_INDEX_FILE)
  try {
    fs.writeFileSync(indexPath, JSON.stringify(Object.fromEntries(index), null, 2))
  } catch (e) {
    syncLog.error('[同步下载] 保存自定义目录索引失败:', e)
  }
}

/** 跨文件系统安全移动文件（rename 失败时 fallback 为 copy+unlink） */
const safeMove = (src: string, dst: string): void => {
  try {
    fs.renameSync(src, dst)
  } catch {
    fs.copyFileSync(src, dst)
    try { fs.unlinkSync(src) } catch { }
  }
}

/**
 * 导出当前用户同步下载存储位置（供前端 status API 获取）
 */
export const getUserSyncStorageLocation = (username: string): SyncStorageLocation => {
  try {
    const syncData = getSyncDownloadData(username)
    return syncData.storageLocation || 'data'
  } catch {
    return 'data'
  }
}

/**
 * 判断用户同步任务是否正在运行（供 server.ts 调用以阻止迁移）
 */
export const isUserSyncRunning = (username: string): boolean => {
  return getProgress(username).isRunning
}

/**
 * 迁移同步下载的音乐文件到新的存储位置
 * 支持 root↔data、root/data↔custom、customDir 旧路径→新路径，以及迁入/离开共享播放缓存 cache
 * @param username 用户名
 * @param newLocation 新位置 'root' | 'data' | 'custom' | 'cache'
 * @param options 可选指定 overrideOldCustomDir 或 overrideNewCustomDir
 * @returns { moved, skipped, errors, message }
 */
export const migrateSyncStorage = async (
  username: string,
  newLocation: SyncStorageLocation,
  options?: {
    overrideOldCustomDir?: string
    overrideNewCustomDir?: string
  }
): Promise<{ moved: number; skipped: number; errors: number; message: string }> => {
  const progress = getProgress(username)
  if (progress.isRunning) {
    throw new Error('同步任务正在运行中，无法迁移存储位置，请先暂停同步')
  }

  const syncData = getSyncDownloadData(username)
  const currentLoc = getEffectiveCacheLocation(username)
  const targetLocStr = newLocation === 'root'
    ? fileCache.CACHE_ROOTS.ROOT
    : newLocation === 'data'
      ? fileCache.CACHE_ROOTS.DATA
      : newLocation === 'cache'
        ? CACHE_LOCATION_SHARED
        : CACHE_LOCATION_CUSTOM

  const configuredCustomDir = getCustomSyncDir(username)
  const oldCustomDir = options?.overrideOldCustomDir || syncData.lastCustomMusicDir || configuredCustomDir
  const newCustomDir = options?.overrideNewCustomDir || configuredCustomDir

  const isCustomPathChange = (currentLoc === CACHE_LOCATION_CUSTOM && targetLocStr === CACHE_LOCATION_CUSTOM)
    && !!oldCustomDir && !!newCustomDir && path.resolve(oldCustomDir) !== path.resolve(newCustomDir)

  if (currentLoc === targetLocStr && !isCustomPathChange) {
    if (targetLocStr === CACHE_LOCATION_CUSTOM && newCustomDir) {
      syncData.lastCustomMusicDir = newCustomDir
      saveSyncDownloadData(username, syncData)
    }
    return { moved: 0, skipped: 0, errors: 0, message: '存储位置未变化，无需迁移' }
  }

  const enabledListIds = new Set<string>(
    Object.entries(syncData.playlists)
      .filter(([, cfg]) => cfg.enabled)
      .map(([id]) => id)
  )
  const configuredListIds = new Set<string>(Object.keys(syncData.playlists || {}))
  const enabledSubPaths = new Set<string>()
  const configuredSubPaths = new Set<string>()
  for (const pl of Object.values(syncData.playlists || {}) as any[]) {
    const raw = String(pl?.subPath || pl?.folderName || pl?.name || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (raw) configuredSubPaths.add(raw)
  }
  try {
    const userSpace = getUserSpace(username)
    const listData = await userSpace.listManage.getListData()
    for (const l of (listData?.userList ?? [])) {
      const dirName = sanitizeDirName(l.name || l.id)
      if (!dirName) continue
      if (enabledListIds.has(l.id)) enabledSubPaths.add(dirName)
      if (configuredListIds.has(l.id)) configuredSubPaths.add(dirName)
    }
  } catch (e) {
    syncLog.warn('[同步下载] 迁移时无法获取歌单列表，将迁移全部文件:', e)
  }
  const hasFilter = enabledSubPaths.size > 0

  const shouldMigrate = (filename: string): boolean => {
    if (!hasFilter) return true
    const sep = filename.indexOf('/')
    const itemSubPath = sep > 0 ? filename.substring(0, sep) : ''
    return enabledSubPaths.has(itemSubPath)
  }

  let moved = 0, skipped = 0, errors = 0

  // ── 场景 E：切入共享播放缓存（cache）── 仅迁移同步歌单子目录，远端零重传归位并释放超额本地 ──
  if (targetLocStr === CACHE_LOCATION_SHARED) {
    const playlistSubPaths = enabledSubPaths.size > 0 ? enabledSubPaths : configuredSubPaths
    if (playlistSubPaths.size === 0) {
      return { moved: 0, skipped: 0, errors: 0, message: '暂无已配置的同步歌单目录，无需迁移' }
    }

    const isFromCustom = currentLoc === CACHE_LOCATION_CUSTOM
    const srcDir = isFromCustom ? (oldCustomDir || configuredCustomDir) : fileCache.getCacheDir(username, true, currentLoc)
    if (!srcDir) {
      return { moved: 0, skipped: 0, errors: 0, message: '源同步目录不可用，跳过迁移' }
    }

    const customIndex = isFromCustom ? loadCustomSyncIndex(srcDir, username) : null
    const srcItems = isFromCustom
      ? Array.from(customIndex!.values())
      : fileCache.indexManager.getAll(username, 'music', currentLoc)

    const userCacheLoc = fileCache.getUserCacheLocation(username)
    const dstCacheDir = fileCache.getCacheDir(username, false, userCacheLoc)
    if (!fs.existsSync(dstCacheDir)) fs.mkdirSync(dstCacheDir, { recursive: true })

    const openlistBackup = require('../openlist/openlistBackup') as typeof import('../openlist/openlistBackup')
    let remoteMoved = 0
    let queuedUpload = 0
    const migratedSrcFilenames = new Set<string>()
    const matchesAnySyncSubPath = (item: fileCache.CacheItem): boolean => {
      const normalizedRel = String(item.filename || '').replace(/\\/g, '/')
      const sep = normalizedRel.indexOf('/')
      const topDir = sep > 0 ? normalizedRel.substring(0, sep) : ''
      const candidateSub = String(item.subPath || topDir || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
      if (!candidateSub) return false
      for (const plSub of playlistSubPaths) {
        if (matchesPlaylistSubPath(candidateSub, plSub)) return true
      }
      return false
    }

    const isSameTrackAtLocalDest = (dstPath: string, item: fileCache.CacheItem, srcPath: string): boolean => {
      if (!fs.existsSync(dstPath)) return false
      const existingCached = fileCache.getIndexItemByFilename(path.basename(dstPath), username, userCacheLoc)
      const itemNormId = fileCache.normalizeSongId(item) || item.id
      if (existingCached) {
        const cachedNormId = fileCache.normalizeSongId(existingCached) || existingCached.id
        return cachedNormId === itemNormId && existingCached.quality === item.quality
      }
      if (fs.existsSync(srcPath)) {
        try { return fs.statSync(dstPath).size === fs.statSync(srcPath).size } catch { return false }
      }
      return false
    }

    const sanitizeIndexItem = (item: fileCache.CacheItem): fileCache.CacheItem => {
      const clean: any = { ...item }
      if (typeof clean.img === 'string' && /^data:image\//i.test(clean.img)) {
        clean.img = ''
      }
      return clean
    }

    for (const item of srcItems) {
      if (!matchesAnySyncSubPath(item)) {
        skipped++
        continue
      }

      try {
        const srcFile = path.join(srcDir, item.filename)
        const ext = path.extname(item.filename) || (item.ext ? `.${item.ext}` : '.mp3')
        const baseName = fileCache.getFileName(item, item.quality, false, username)
        const safeSongId = String(fileCache.normalizeSongId(item) || item.id || 'dup').replace(/[\\/:*?"<>|]/g, '_')

        let srcLyricPath: string | undefined
        if (item.lyricFilename) {
          const cand = path.join(srcDir, item.lyricFilename)
          if (fs.existsSync(cand)) srcLyricPath = cand
        }
        if (!srcLyricPath && fs.existsSync(srcFile)) {
          const cand = srcFile.replace(/\.[^.]+$/, '.lrc')
          if (fs.existsSync(cand)) srcLyricPath = cand
        }

        const candidateFilenames = [`${baseName}${ext}`, `${baseName} (${safeSongId})${ext}`]
        let chosenFilename = ''
        let chosenDstPath = ''
        let chosenDstLyricPath: string | undefined
        let chosenCacheItem: fileCache.CacheItem | null = null
        let cloudRes: Awaited<ReturnType<typeof openlistBackup.migrateBackupRecordToCache>> | null = null

        for (const candName of candidateFilenames) {
          const candDstPath = path.join(dstCacheDir, candName)
          if (fs.existsSync(candDstPath) && !isSameTrackAtLocalDest(candDstPath, item, srcFile)) {
            continue
          }
          const candDstLyricFilename = candName.replace(/\.[^.]+$/, '.lrc')
          const candDstLyricPath = path.join(dstCacheDir, candDstLyricFilename)
          const candCacheItem: fileCache.CacheItem = sanitizeIndexItem({
            ...item,
            filename: candName,
            subPath: '',
            folder: 'cache',
            lyricFilename: srcLyricPath ? candDstLyricFilename : undefined,
            hasLyric: Boolean(srcLyricPath),
          })
          const attempt = await openlistBackup.migrateBackupRecordToCache({
            user: username,
            srcLocalPath: srcFile,
            dstCacheLocalPath: candDstPath,
            targetFilename: candName,
            cacheItem: candCacheItem,
            srcLyricPath,
            dstLyricLocalPath: candDstLyricPath,
          })
          if (attempt.outcome === 'conflict') continue
          chosenFilename = candName
          chosenDstPath = candDstPath
          chosenDstLyricPath = candDstLyricPath
          chosenCacheItem = attempt.migratedLyric
            ? { ...candCacheItem, lyricFilename: candDstLyricFilename, hasLyric: true }
            : candCacheItem
          cloudRes = attempt
          break
        }

        if (!cloudRes || !chosenCacheItem) {
          errors++
          continue
        }
        if (cloudRes.outcome === 'deferred') {
          skipped++
          continue
        }
        if (cloudRes.outcome === 'unavailable') {
          errors++
          continue
        }

        const hadLocal = fs.existsSync(srcFile)
        if (hadLocal) {
          if (!fs.existsSync(chosenDstPath)) {
            safeMove(srcFile, chosenDstPath)
          } else if (isSameTrackAtLocalDest(chosenDstPath, item, srcFile)) {
            try { fs.unlinkSync(srcFile) } catch { /* ignore */ }
          } else {
            errors++
            continue
          }
          if (srcLyricPath && chosenDstLyricPath && fs.existsSync(srcLyricPath)) {
            if (!fs.existsSync(chosenDstLyricPath)) {
              try { safeMove(srcLyricPath, chosenDstLyricPath) } catch { /* ignore */ }
            } else {
              try { fs.unlinkSync(srcLyricPath) } catch { /* ignore */ }
            }
          }
          if (fs.existsSync(chosenDstPath)) {
            fileCache.indexManager.update(username, chosenCacheItem, 'cache', userCacheLoc)
            openlistBackup.registerMigratedLocalCacheFile(username, chosenCacheItem.source, chosenDstPath)
          }
          fileCache.cleanEmptyParentDirs(srcFile, srcDir)
        }

        if (cloudRes.outcome === 'remote_moved' || cloudRes.outcome === 'reused_remote') {
          remoteMoved++
        } else if (cloudRes.outcome === 'needs_upload' && fs.existsSync(chosenDstPath)) {
          queuedUpload++
          openlistBackup.onFileCached(username, 'cache', chosenDstPath, {
            source: chosenCacheItem.source,
            songmid: chosenCacheItem.id,
            quality: chosenCacheItem.quality,
            origin: 'platform',
            explicit: true,
          })
        }

        migratedSrcFilenames.add(item.filename)
        moved++
      } catch (e: any) {
        syncLog.warn(`[同步下载] 迁移歌曲至共享缓存失败 (${item.filename}):`, e?.message || e)
        errors++
      }
    }

    if (migratedSrcFilenames.size > 0) {
      if (isFromCustom && customIndex) {
        for (const [k, v] of Array.from(customIndex.entries())) {
          if (migratedSrcFilenames.has(v.filename)) customIndex.delete(k)
        }
        saveCustomSyncIndex(srcDir, customIndex, username)
        if (errors === 0) {
          delete syncData.lastCustomMusicDir
          saveSyncDownloadData(username, syncData)
        }
      } else {
        for (const rel of migratedSrcFilenames) {
          fileCache.indexManager.removeByFilename(username, rel, 'music', currentLoc)
        }
      }
    }

    await fileCache.checkAndCleanupCache(username)
    return {
      moved,
      skipped,
      errors,
      message: `迁移完成：已将 ${moved} 首同步歌单歌曲迁入共享播放缓存（云端归位 ${remoteMoved} 首，排队补传 ${queuedUpload} 首），跳过 ${skipped} 首，失败 ${errors} 首`,
    }
  }

  // ── 场景 F：从共享播放缓存（cache）切回独立目录 ── 不破坏共享缓存与云端备份 ──
  if (currentLoc === CACHE_LOCATION_SHARED) {
    return {
      moved: 0,
      skipped: 0,
      errors: 0,
      message: '已切换离开共享播放缓存模式，现有播放缓存与云端备份保持不变，后续同步将写入目标目录',
    }
  }

  // ── 场景 A：root ↔ data（均走 fileCache.indexManager）──────────────────────
  if (currentLoc !== CACHE_LOCATION_CUSTOM && currentLoc !== CACHE_LOCATION_SHARED && targetLocStr !== CACHE_LOCATION_CUSTOM && targetLocStr !== CACHE_LOCATION_SHARED) {
    const srcDir = fileCache.getCacheDir(username, true, currentLoc)
    const dstDir = fileCache.getCacheDir(username, true, targetLocStr)
    const srcItems = fileCache.indexManager.getAll(username, 'music', currentLoc)

    for (const item of srcItems) {
      if (!shouldMigrate(item.filename)) { skipped++; continue }
      try {
        const srcFile = path.join(srcDir, item.filename)
        const dstFile = path.join(dstDir, item.filename)
        if (!fs.existsSync(srcFile)) { skipped++; continue }
        const dstSubDir = path.dirname(dstFile)
        if (!fs.existsSync(dstSubDir)) fs.mkdirSync(dstSubDir, { recursive: true })
        if (fs.existsSync(dstFile)) { skipped++; continue }
        safeMove(srcFile, dstFile)
        if (item.lyricFilename) {
          const srcLrc = path.join(srcDir, item.lyricFilename)
          const dstLrc = path.join(dstDir, item.lyricFilename)
          if (fs.existsSync(srcLrc) && !fs.existsSync(dstLrc)) {
            const dstLrcDir = path.dirname(dstLrc)
            if (!fs.existsSync(dstLrcDir)) fs.mkdirSync(dstLrcDir, { recursive: true })
            try { safeMove(srcLrc, dstLrc) } catch { }
          }
        }
        fileCache.indexManager.update(username, { ...item }, 'music', targetLocStr)
        fileCache.cleanEmptyParentDirs(srcFile, srcDir)
        moved++
      } catch { errors++ }
    }

    if (moved > 0) {
      fileCache.indexManager.discard(username, 'music', targetLocStr)
      fileCache.indexManager.load(username, 'music', targetLocStr)
      for (const item of fileCache.indexManager.getAll(username, 'music', currentLoc)) {
        const dstFile = path.join(fileCache.getCacheDir(username, true, targetLocStr), item.filename)
        if (fs.existsSync(dstFile)) {
          fileCache.indexManager.removeByFilename(username, item.filename, 'music', currentLoc)
        }
      }
    }

    return { moved, skipped, errors, message: `迁移完成：已移动 ${moved} 首，跳过 ${skipped} 首，失败 ${errors} 首` }
  }

  // ── 场景 B：root/data → custom ─────────────────────────────────────────────
  if (currentLoc !== CACHE_LOCATION_CUSTOM && targetLocStr === CACHE_LOCATION_CUSTOM) {
    const customDir = newCustomDir
    if (!customDir) throw new Error('custom 目录不可用，请确认已启用自定义音乐目录并配置了路径')

    const srcDir = fileCache.getCacheDir(username, true, currentLoc)
    const srcItems = fileCache.indexManager.getAll(username, 'music', currentLoc)
    const customIndex = loadCustomSyncIndex(customDir, username)

    for (const item of srcItems) {
      if (!shouldMigrate(item.filename)) { skipped++; continue }
      try {
        const srcFile = path.join(srcDir, item.filename)
        if (!fs.existsSync(srcFile)) { skipped++; continue }

        const targetFilename = item.filename
        const dstFile = path.join(customDir, targetFilename)
        const dstSubDir = path.dirname(dstFile)
        if (!fs.existsSync(dstSubDir)) fs.mkdirSync(dstSubDir, { recursive: true })
        if (fs.existsSync(dstFile)) { skipped++; continue }

        safeMove(srcFile, dstFile)

        let finalLyricFilename = item.lyricFilename
        if (item.lyricFilename) {
          const srcLrc = path.join(srcDir, item.lyricFilename)
          const dstLrc = path.join(customDir, item.lyricFilename)
          if (fs.existsSync(srcLrc) && !fs.existsSync(dstLrc)) {
            const dstLrcDir = path.dirname(dstLrc)
            if (!fs.existsSync(dstLrcDir)) fs.mkdirSync(dstLrcDir, { recursive: true })
            try { safeMove(srcLrc, dstLrc) } catch { }
          }
        }

        customIndex.set(targetFilename, { ...item, filename: targetFilename, folder: 'custom' as any, lyricFilename: finalLyricFilename })
        
        fileCache.cleanEmptyParentDirs(srcFile, srcDir)
        moved++
      } catch { errors++ }
    }

    if (moved > 0) {
      saveCustomSyncIndex(customDir, customIndex, username)
      for (const item of fileCache.indexManager.getAll(username, 'music', currentLoc)) {
        const dstFile = path.join(customDir, item.filename)
        if (fs.existsSync(dstFile)) {
          fileCache.indexManager.removeByFilename(username, item.filename, 'music', currentLoc)
        }
      }
    }

    syncData.lastCustomMusicDir = customDir
    saveSyncDownloadData(username, syncData)

    return { moved, skipped, errors, message: `迁移完成：已移动 ${moved} 首到自定义目录，跳过 ${skipped} 首，失败 ${errors} 首` }
  }

  // ── 场景 C：custom → root/data ─────────────────────────────────────────────
  if (currentLoc === CACHE_LOCATION_CUSTOM && targetLocStr !== CACHE_LOCATION_CUSTOM) {
    const customDir = oldCustomDir || configuredCustomDir
    if (!customDir) throw new Error('custom 目录不可用，请确认已启用自定义音乐目录并配置了路径')

    const dstDir = fileCache.getCacheDir(username, true, targetLocStr)
    const customIndex = loadCustomSyncIndex(customDir, username)
    const customItems = Array.from(customIndex.values())

    for (const item of customItems) {
      if (!shouldMigrate(item.filename)) { skipped++; continue }
      try {
        const srcFile = path.join(customDir, item.filename)
        if (!fs.existsSync(srcFile)) { skipped++; continue }

        const dstFile = path.join(dstDir, item.filename)
        const dstSubDir = path.dirname(dstFile)
        if (!fs.existsSync(dstSubDir)) fs.mkdirSync(dstSubDir, { recursive: true })
        if (fs.existsSync(dstFile)) { skipped++; continue }

        safeMove(srcFile, dstFile)

        if (item.lyricFilename) {
          const srcLrc = path.join(customDir, item.lyricFilename)
          const dstLrc = path.join(dstDir, item.lyricFilename)
          if (fs.existsSync(srcLrc) && !fs.existsSync(dstLrc)) {
            const dstLrcDir = path.dirname(dstLrc)
            if (!fs.existsSync(dstLrcDir)) fs.mkdirSync(dstLrcDir, { recursive: true })
            try { safeMove(srcLrc, dstLrc) } catch { }
          }
        }

        fileCache.indexManager.update(username, { ...item }, 'music', targetLocStr)
        fileCache.cleanEmptyParentDirs(srcFile, customDir)
        moved++
      } catch { errors++ }
    }

    if (moved > 0) {
      const dstDir2 = fileCache.getCacheDir(username, true, targetLocStr)
      for (const [key, item] of Array.from(customIndex.entries())) {
        const dstFile = path.join(dstDir2, item.filename)
        if (fs.existsSync(dstFile)) {
          customIndex.delete(key)
        }
      }
      saveCustomSyncIndex(customDir, customIndex, username)
      fileCache.indexManager.discard(username, 'music', targetLocStr)
      fileCache.indexManager.load(username, 'music', targetLocStr)
    }

    delete syncData.lastCustomMusicDir
    saveSyncDownloadData(username, syncData)

    return { moved, skipped, errors, message: `迁移完成：已从自定义目录移出 ${moved} 首，跳过 ${skipped} 首，失败 ${errors} 首` }
  }

  // ── 场景 D：custom 旧路径 → custom 新路径 ────────────────────────────────────
  if (isCustomPathChange) {
    const srcCustomDir = oldCustomDir!
    const dstCustomDir = newCustomDir!
    const srcIndex = loadCustomSyncIndex(srcCustomDir, username)
    const dstIndex = loadCustomSyncIndex(dstCustomDir, username)
    const customItems = Array.from(srcIndex.values())

    for (const item of customItems) {
      if (!shouldMigrate(item.filename)) { skipped++; continue }
      try {
        const srcFile = path.join(srcCustomDir, item.filename)
        if (!fs.existsSync(srcFile)) { skipped++; continue }

        const dstFile = path.join(dstCustomDir, item.filename)
        const dstSubDir = path.dirname(dstFile)
        if (!fs.existsSync(dstSubDir)) fs.mkdirSync(dstSubDir, { recursive: true })
        if (fs.existsSync(dstFile)) { skipped++; continue }

        safeMove(srcFile, dstFile)

        let finalLyricFilename = item.lyricFilename
        if (item.lyricFilename) {
          const srcLrc = path.join(srcCustomDir, item.lyricFilename)
          const dstLrc = path.join(dstCustomDir, item.lyricFilename)
          if (fs.existsSync(srcLrc) && !fs.existsSync(dstLrc)) {
            const dstLrcDir = path.dirname(dstLrc)
            if (!fs.existsSync(dstLrcDir)) fs.mkdirSync(dstLrcDir, { recursive: true })
            try { safeMove(srcLrc, dstLrc) } catch { }
          }
        }

        const idxKey = `${item.id}_${item.quality || 'unknown'}`
        dstIndex.set(idxKey, { ...item, lyricFilename: finalLyricFilename })

        fileCache.cleanEmptyParentDirs(srcFile, srcCustomDir)
        moved++
      } catch { errors++ }
    }

    if (moved > 0) {
      for (const [key, item] of Array.from(srcIndex.entries())) {
        const dstFile = path.join(dstCustomDir, item.filename)
        if (fs.existsSync(dstFile)) {
          srcIndex.delete(key)
        }
      }
      saveCustomSyncIndex(srcCustomDir, srcIndex, username)
      saveCustomSyncIndex(dstCustomDir, dstIndex, username)
    }

    syncData.lastCustomMusicDir = dstCustomDir
    saveSyncDownloadData(username, syncData)

    return { moved, skipped, errors, message: `迁移完成：已将 ${moved} 首歌曲从旧自定义目录迁移至新目录，跳过 ${skipped} 首，失败 ${errors} 首` }
  }

  return { moved: 0, skipped: 0, errors: 0, message: '无需迁移' }
}


export interface DownloadSongMeta {
  resolvedSongId?: string
  resolvedQuality?: string
}

interface ExistingTrackTierHit {
  tier: 'local_music' | 'local_cache' | 'openlist'
  quality: string
  songId: string
  source: string
  fullPath?: string
  item?: fileCache.CacheItem
}

const isQualitySatisfied = (actualQuality: string | undefined, targetQuality: string): boolean => {
  if (!isQualityAllowedForTarget(actualQuality, targetQuality)) return false
  return getQualityRank(actualQuality, 0) >= getQualityRank(targetQuality, 0)
}

const parseSourceFromNormalizedId = (id?: string): string => {
  const m = /^([a-z][a-z0-9]{0,15})_/i.exec(String(id || '').trim())
  return m ? m[1].toLowerCase() : ''
}

const findBestLocalItemForSong = (
  items: fileCache.CacheItem[],
  baseDir: string,
  song: any,
  targetSongId: string,
  altSongId: string | undefined,
  preferredQuality: string,
  strictMatch: boolean,
): { item: fileCache.CacheItem; fullPath: string; songId: string; source: string } | null => {
  const recording = require('../integrations/recording')
  const audioPolicy = require('../music/audioPolicy')
  const targetSig = recording.recordingSignature(song?.name, song?.singer)
  const targetSec = recording.durationSeconds(song?.interval)

  let best: { item: fileCache.CacheItem; fullPath: string; songId: string; source: string; score: number } | null = null
  for (const item of items) {
    if (!item?.filename) continue
    const itemNormId = fileCache.normalizeSongId(item) || item.id
    const exactMatch = itemNormId === targetSongId || item.id === targetSongId
    const altMatch = !!altSongId && (itemNormId === altSongId || item.id === altSongId)
    let recordingMatch = false
    if (!exactMatch && !altMatch && targetSig) {
      const itemSig = recording.recordingSignature(item.name, item.singer)
      if (itemSig === targetSig && recording.sameVersion(song, item)) {
        const itemSec = recording.durationSeconds(item.interval)
        if (targetSec > 0 && itemSec > 0) {
          recordingMatch = recording.matchingDuration(targetSec, itemSec, strictMatch)
        } else {
          recordingMatch = true
        }
      }
    }
    if (!exactMatch && !altMatch && !recordingMatch) continue

    const fullPath = path.resolve(baseDir, item.filename)
    if (!fs.existsSync(fullPath) || !audioPolicy.validFile(fullPath, song)) continue
    if (!isQualityAllowedForTarget(item.quality, preferredQuality)) continue

    const qRank = getQualityRank(item.quality, 0)
    const matchPriority = exactMatch ? 3 : altMatch ? 2 : 1
    const score = qRank * 10 + matchPriority
    if (!best || score > best.score) {
      best = {
        item,
        fullPath,
        songId: itemNormId || item.id,
        source: item.source || parseSourceFromNormalizedId(itemNormId),
        score,
      }
    }
  }
  return best ? { item: best.item, fullPath: best.fullPath, songId: best.songId, source: best.source } : null
}

const findExistingTrackAcrossTiers = (
  username: string,
  song: any,
  preferredQuality: string,
  listCfg: SyncDownloadPlaylistConfig | undefined,
  strictMatch: boolean,
): ExistingTrackTierHit | null => {
  const targetSongId = fileCache.normalizeSongId(song)
  const altId = listCfg?.altSongIds?.[targetSongId]
  const locations = fileCache.getCacheLocations(username)
  const hits: ExistingTrackTierHit[] = []

  for (const loc of locations) {
    const dir = fileCache.getCacheDir(username, true, loc)
    const items = fileCache.indexManager.getAll(username, 'music', loc)
    const hit = findBestLocalItemForSong(items, dir, song, targetSongId, altId, preferredQuality, strictMatch)
    if (hit) {
      hits.push({ tier: 'local_music', quality: hit.item.quality || 'unknown', songId: hit.songId, source: hit.source, fullPath: hit.fullPath, item: hit.item })
    }
  }
  const customDir = getCustomSyncDir(username)
  if (customDir) {
    const customItems = Array.from(loadCustomSyncIndex(customDir, username).values())
    const hit = findBestLocalItemForSong(customItems, customDir, song, targetSongId, altId, preferredQuality, strictMatch)
    if (hit) {
      hits.push({ tier: 'local_music', quality: hit.item.quality || 'unknown', songId: hit.songId, source: hit.source, fullPath: hit.fullPath, item: hit.item })
    }
  }

  for (const loc of locations) {
    const dir = fileCache.getCacheDir(username, false, loc)
    const items = fileCache.indexManager.getAll(username, 'cache', loc)
    const hit = findBestLocalItemForSong(items, dir, song, targetSongId, altId, preferredQuality, strictMatch)
    if (hit) {
      hits.push({ tier: 'local_cache', quality: hit.item.quality || 'unknown', songId: hit.songId, source: hit.source, fullPath: hit.fullPath, item: hit.item })
    }
  }

  const openlistBackup = require('../openlist/openlistBackup') as typeof import('../openlist/openlistBackup')
  const altSource = parseSourceFromNormalizedId(altId)
  const cloudHit = openlistBackup.findOpenlistTrackRecord(username, {
    id: targetSongId,
    songmid: song.songmid || song.meta?.songmid,
    source: song.source,
    name: song.name,
    singer: song.singer,
    albumName: song.albumName || song.meta?.albumName || (typeof song.album === 'string' ? song.album : song.album?.name),
    interval: song.interval || song.meta?.interval,
    subtitle: song.subtitle || song.meta?.subtitle,
    quality: preferredQuality,
    exactQuality: false,
    allowCrossSource: true,
    strictMatch,
    alternateTracks: altId && altSource ? [{ id: altId, source: altSource }] : undefined,
    folders: ['music', 'cache'],
  })
  if (cloudHit) {
    hits.push({ tier: 'openlist', quality: cloudHit.quality, songId: cloudHit.songId || targetSongId, source: cloudHit.source || song.source || '' })
  }

  if (!hits.length) return null
  const tierPriority: Record<ExistingTrackTierHit['tier'], number> = { local_music: 3, local_cache: 2, openlist: 1 }
  hits.sort((a, b) => {
    const qa = getQualityRank(a.quality, 0)
    const qb = getQualityRank(b.quality, 0)
    if (qa !== qb) return qb - qa
    return tierPriority[b.tier] - tierPriority[a.tier]
  })
  return hits[0]
}

const ensureLocalCacheQueuedForOpenlist = (username: string, hit: ExistingTrackTierHit): void => {
  if (hit.tier !== 'local_cache' || !hit.fullPath) return
  try {
    const openlistBackupDb = require('../openlist/openlistBackupDb') as typeof import('../openlist/openlistBackupDb')
    const openlistBackup = require('../openlist/openlistBackup') as typeof import('../openlist/openlistBackup')
    const existing = openlistBackupDb.getBackupByLocalPath(username, 'cache', hit.fullPath)
    const alreadyBackedOrActive = existing
      && !existing.deleted_at
      && ['pending', 'uploading', 'completed', 'verified'].includes(existing.status)
      && !(existing.cloud_missing_count > 0)
    if (!alreadyBackedOrActive) {
      openlistBackup.onFileCached(username, 'cache', hit.fullPath, {
        source: hit.source,
        songmid: hit.songId,
        quality: hit.quality,
        origin: 'platform',
        explicit: true,
      })
    }
  } catch (e: any) {
    syncLog.warn('[同步下载] 补触发本地缓存 OpenList 上传失败:', e?.message || e)
  }
}

const evaluateCacheSyncTrack = (
  bestHit: ExistingTrackTierHit | null,
  preferredQuality: string,
  skipExisting: boolean,
  songId: string,
  listCfg?: SyncDownloadPlaylistConfig,
): { needDownload: boolean; isUpgrade: boolean } => {
  if (!bestHit) return { needDownload: true, isUpgrade: false }
  if (skipExisting) return { needDownload: false, isUpgrade: false }
  if (isQualitySatisfied(bestHit.quality, preferredQuality)) return { needDownload: false, isUpgrade: false }
  if (listCfg?.resolvedQualities?.[songId] === preferredQuality) return { needDownload: false, isUpgrade: false }
  return { needDownload: true, isUpgrade: true }
}

const getAvailableDiskBytes = (targetDir: string): number | null => {
  try {
    const stat = fs.statfsSync(targetDir)
    const avail = Number(stat.bavail) * Number(stat.bsize)
    return Number.isFinite(avail) && avail >= 0 ? avail : null
  } catch {
    return null
  }
}

const getDirCacheMediaBytes = async (dir: string): Promise<number> => {
  if (!dir || !fs.existsSync(dir)) return 0
  const files = await collectCacheMediaAsync(dir)
  return files.reduce((sum, file) => sum + file.size, 0)
}

const getCacheBackpressureLimits = (): { limitBytes?: number; maxPendingBytes: number; maxLocalCacheBytes?: number } => {
  const cfg = (globalThis as any).lx?.config || {}
  const limitMb = Number(cfg['user.cacheSizeLimit'])
  const limitBytes = cfg['user.enableCacheSizeLimit'] && Number.isFinite(limitMb) && limitMb > 0
    ? limitMb * 1024 * 1024
    : undefined
  const maxPendingBytes = limitBytes !== undefined
    ? Math.min(BACKPRESSURE_DEFAULT_PENDING_BYTES, Math.min(limitBytes, Math.max(limitBytes * 0.25, BACKPRESSURE_MIN_PENDING_BYTES)))
    : BACKPRESSURE_DEFAULT_PENDING_BYTES
  const maxLocalCacheBytes = limitBytes !== undefined ? limitBytes + maxPendingBytes : undefined
  return { limitBytes, maxPendingBytes, maxLocalCacheBytes }
}

const ensureCacheBackpressureClear = async (
  username: string,
  progress: SyncProgress,
  signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; reason: string; aborted?: boolean }> => {
  if (signal?.aborted) return { ok: false, reason: 'Aborted', aborted: true }
  const openlistBackup = require('../openlist/openlistBackup') as typeof import('../openlist/openlistBackup')
  const userCacheLoc = fileCache.getUserCacheLocation(username)
  const cacheDir = fileCache.getCacheDir(username, false, userCacheLoc)
  const diskTarget = (globalThis as any).lx?.dataPath || cacheDir

  let freeBytes = getAvailableDiskBytes(diskTarget)
  if (freeBytes !== null && freeBytes < MIN_DISK_FREE_BYTES) {
    if (openlistBackup.getCacheUploadBackpressureState(username).hasCompletedUploads) {
      await openlistBackup.verifyPending().catch(() => {})
    }
    await fileCache.checkAndCleanupCache(username)
    freeBytes = getAvailableDiskBytes(diskTarget)
    if (freeBytes !== null && freeBytes < MIN_DISK_FREE_BYTES) {
      const freeGiB = (freeBytes / (1024 ** 3)).toFixed(2)
      return { ok: false, reason: `本机可用磁盘空间不足（剩余 ${freeGiB} GiB，低于 10 GiB 安全红线），已中止剩余同步下载` }
    }
  }

  const { maxPendingBytes, maxLocalCacheBytes } = getCacheBackpressureLimits()
  let state = openlistBackup.getCacheUploadBackpressureState(username)
  if (!state.cacheBackupEnabled) return { ok: true }
  let localBytes = await getDirCacheMediaBytes(cacheDir)
  const isOver = () =>
    state.pendingUploadBytes > maxPendingBytes
    || (maxLocalCacheBytes !== undefined && localBytes > maxLocalCacheBytes)

  if (!isOver()) return { ok: true }

  addLog(
    progress,
    `  等待 OpenList 上传队列消化与本地缓存释放（待上传 ${(state.pendingUploadBytes / 1024 / 1024).toFixed(1)} MiB / 本地缓存 ${(localBytes / 1024 / 1024).toFixed(1)} MiB）...`,
  )

  let lastPending = state.pendingUploadBytes
  let lastLocal = localBytes
  let lastProgressAt = Date.now()
  let unavailableStreak = 0

  while (isOver()) {
    if (signal?.aborted) return { ok: false, reason: 'Aborted', aborted: true }
    touchGlobalLock()
    if (state.hasCompletedUploads) {
      await openlistBackup.verifyPending().catch(() => {})
    }
    await fileCache.checkAndCleanupCache(username)

    state = openlistBackup.getCacheUploadBackpressureState(username)
    localBytes = await getDirCacheMediaBytes(cacheDir)
    if (!isOver()) return { ok: true }

    if (state.connectionState === 'auth_error' || state.connectionState === 'disabled') {
      return { ok: false, reason: `OpenList 暂不可用（${state.connectionState}），待上传缓存无法消化，已安全中止剩余同步` }
    }
    if (state.connectionState === 'unavailable') {
      unavailableStreak++
      if (unavailableStreak >= BACKPRESSURE_MAX_UNAVAILABLE_STREAK || state.connectionFailures >= BACKPRESSURE_MAX_UNAVAILABLE_STREAK) {
        return { ok: false, reason: 'OpenList 连续离线不可用，待上传缓存无法消化，已安全中止剩余同步' }
      }
    } else {
      unavailableStreak = 0
    }
    if (state.pendingUploadBytes < lastPending || localBytes < lastLocal) {
      lastPending = state.pendingUploadBytes
      lastLocal = localBytes
      lastProgressAt = Date.now()
    } else if (Date.now() - lastProgressAt >= BACKPRESSURE_STALL_TIMEOUT_MS) {
      return { ok: false, reason: 'OpenList 待上传缓存连续 10 分钟未消化，已安全中止剩余同步' }
    }
    await waitWithSignal(BACKPRESSURE_POLL_MS, signal)
  }
  return { ok: true }
}

export const downloadSongToSubPath = async (
  songInfo: any,
  quality: string,
  username: string,
  subPath: string,
  signal?: AbortSignal,
  metaOut?: DownloadSongMeta,
  policyOverride?: SyncResolvePolicy,
  existingHit?: { quality: string; songId?: string },
): Promise<'ok' | 'exists' | Error> => {
  const resolver = _resolver
  if (!resolver) return new Error('Sync download resolver not initialized')

  let syncData: ReturnType<typeof getSyncDownloadData>
  try {
    touchGlobalLock()
    syncData = getSyncDownloadData(username)
    const resolvePolicy: SyncResolvePolicy = policyOverride ?? {
      allowQualityFallback: syncData.allowQualityFallback !== false,
      sourceFallbackMode: syncData.sourceFallbackMode || 'auto',
      preferredFallbackSources: Array.isArray(syncData.preferredFallbackSources) ? syncData.preferredFallbackSources : undefined,
      fallbackPriority: syncData.fallbackPriority || 'quality_first',
      strictMatch: syncData.strictMatch === true,
    }
    const resolved = await withTimeout(
      resolveSignal => resolver(songInfo, quality, username, { ...resolvePolicy, signal: resolveSignal }),
      RESOLVE_TIMEOUT_MS, `音源解析超时 (${RESOLVE_TIMEOUT_MS / 1000}s)`, signal
    )
    if (signal?.aborted) return new Error('Aborted')
    if (!resolved?.url) return new Error('No download URL returned')

    return await require('../music/resolveTrack').saveRecording(resolved, signal, save)
  }
  catch (e) {
    return e instanceof Error ? e : new Error(String(e))
  }
  async function save(resolved: Awaited<ReturnType<SongResolver>>) {
    const finalSongInfo = { ...(resolved.songInfo || songInfo), requestedSource: resolved.requestedSource || songInfo.source,
      downloadSource: resolved.downloadSource, sourceName: resolved.sourceName }
    const effectiveLoc = getEffectiveCacheLocation(username)
    const songId = fileCache.normalizeSongId(finalSongInfo)
    const finalQuality = resolved.quality || quality || '320k'
    if (metaOut) {
      metaOut.resolvedSongId = songId
      metaOut.resolvedQuality = finalQuality
    }
    const shouldCacheLyric = syncData.downloadLyric !== false // 默认 true
    const shouldEmbedLyric = syncData.embedLyric !== false    // 默认 true
    const innerSub = syncData.applyDirTemplate === true
      ? fileCache.getSubPath(finalSongInfo, finalQuality, true, username)
      : ''
    const effectiveSubPath = innerSub ? `${subPath}/${innerSub}` : subPath
    const download = (target: fileCache.DownloadProvenance, isOnlyDownload: boolean = true) => withTimeout(
      downloadSignal => fileCache.downloadAndCache(
        finalSongInfo, resolved.url, finalQuality, username, downloadSignal, isOnlyDownload, shouldCacheLyric, shouldEmbedLyric,
        {
          requestedSource: finalSongInfo.requestedSource || finalSongInfo.source,
          downloadSource: finalSongInfo.downloadSource,
          sourceName: finalSongInfo.sourceName,
          ...target,
        }
      ),
      DOWNLOAD_TIMEOUT_MS, `下载歌曲超时 (${DOWNLOAD_TIMEOUT_MS / 1000}s)`, signal
    )

    // ── 场景 0：cache 模式 ── 扁平写入用户播放缓存目录并显式入队 OpenList，避免按歌单重复存盘
    if (effectiveLoc === CACHE_LOCATION_SHARED) {
      if (existingHit?.quality && resolveQualityRank(finalQuality) <= resolveQualityRank(existingHit.quality)) {
        if (metaOut) {
          metaOut.resolvedSongId = existingHit.songId || songId
          metaOut.resolvedQuality = existingHit.quality
        }
        return 'exists'
      }
      const userCacheLoc = fileCache.getUserCacheLocation(username)
      touchGlobalLock()
      await download({ subPathOverride: '', location: userCacheLoc, explicitDownload: true, skipUsageHandoff: true }, false)
      touchGlobalLock()
      if (signal?.aborted) return new Error('Aborted')
      const songKey = songId + '_' + finalQuality
      const prog = fileCache.cacheProgress.get(fileCache.getProgressKey(songKey, username))
      return prog?.status === 'exists' ? 'exists' : 'ok'
    }

    // ── 场景 1：custom 模式 ── 直接下载至 customDir/{subPath}/{innerSub}，不走任何 staging 中转
    if (effectiveLoc === CACHE_LOCATION_CUSTOM) {
      const customDir = getCustomSyncDir(username)
      if (!customDir) throw new Error('custom 目录不可用，无法写入歌曲')

      // 若自定义目录索引中已存在相同歌曲与实际音质且物理文件存在，直接跳过下载
      const existingCustomIndex = loadCustomSyncIndex(customDir, username)
      for (const item of Array.from(existingCustomIndex.values())) {
        const itemNormId = fileCache.normalizeSongId(item) || item.id
        if (
          itemNormId === songId &&
          item.quality === finalQuality &&
          matchesPlaylistSubPath(item.subPath, subPath) &&
          item.filename &&
          require('../music/audioPolicy').validFile(path.join(customDir, item.filename), finalSongInfo)) {
          return 'exists'
        }
      }

      const targetDir = path.join(customDir, subPath)
      if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true })

      touchGlobalLock()

      const completedHolder: { info: { filename: string; subPath: string; lyricFilename?: string; fullPath: string } | null } = { info: null }
      await download({
        customTargetDir: targetDir,
        subPathOverride: innerSub,
        onComplete: (info) => { completedHolder.info = info },
      })

      touchGlobalLock()
      if (signal?.aborted) return new Error('Aborted')

      const completedInfo = completedHolder.info
      if (completedInfo && completedInfo.fullPath && fs.existsSync(completedInfo.fullPath)) {
        const audioFullPath = completedInfo.fullPath
        const relPath = path.relative(customDir, audioFullPath).replace(/\\/g, '/')
        if (relPath && !relPath.startsWith('..') && !path.isAbsolute(relPath)) {
          const relDir = path.posix.dirname(relPath)
          const indexSubPath = relDir === '.' ? '' : relDir

          let lyricFilename: string | undefined
          if (completedInfo.lyricFilename) {
            const lrcFullPath = path.resolve(targetDir, completedInfo.lyricFilename)
            if (fs.existsSync(lrcFullPath)) {
              const relLrc = path.relative(customDir, lrcFullPath).replace(/\\/g, '/')
              if (relLrc && !relLrc.startsWith('..') && !path.isAbsolute(relLrc)) {
                lyricFilename = relLrc
              }
            }
          }
          if (!lyricFilename) {
            const candidateLrc = audioFullPath.replace(/\.[^.]+$/, '.lrc')
            if (fs.existsSync(candidateLrc)) {
              const relLrc = path.relative(customDir, candidateLrc).replace(/\\/g, '/')
              if (relLrc && !relLrc.startsWith('..') && !path.isAbsolute(relLrc)) {
                lyricFilename = relLrc
              }
            }
          }

          const stat = fs.statSync(audioFullPath)
          const customIndex = loadCustomSyncIndex(customDir, username)
          const metadata = fileCache.extractSongMetadata(finalSongInfo)

          customIndex.set(relPath, {
            id: songId,
            songmid: songId,
            name: metadata.name,
            singer: metadata.singer,
            album: metadata.album,
            albumId: metadata.albumId,
            img: metadata.img,
            interval: metadata.interval,
            source: metadata.source,
            requestedSource: finalSongInfo.requestedSource || metadata.source,
            downloadSource: finalSongInfo.downloadSource,
            sourceName: finalSongInfo.sourceName,
            quality: finalQuality,
            filename: relPath,
            folder: 'custom' as any,
            subPath: indexSubPath,
            mtime: stat.mtimeMs,
            size: stat.size,
            lyricFilename,
            ext: path.extname(audioFullPath).replace('.', ''),
            hasCover: true,
            hasLyric: !!lyricFilename,
          })
          saveCustomSyncIndex(customDir, customIndex, username)
        }
      }

      const songKey = songId + '_' + finalQuality
      const prog = fileCache.cacheProgress.get(fileCache.getProgressKey(songKey, username))
      return prog?.status === 'exists' ? 'exists' : 'ok'
    }

    // ── 场景 2：root / data 模式 ── 直接传 subPathOverride 一步落盘到目标目录
    const targetBaseDir = fileCache.getCacheDir(username, true, effectiveLoc)
    const targetSubDir = path.join(targetBaseDir, effectiveSubPath)
    if (!fs.existsSync(targetSubDir)) fs.mkdirSync(targetSubDir, { recursive: true })

    touchGlobalLock()

    await download({ subPathOverride: effectiveSubPath, location: effectiveLoc })

    touchGlobalLock()
    if (signal?.aborted) return new Error('Aborted')

    const songKey = songId + '_' + finalQuality
    const prog = fileCache.cacheProgress.get(fileCache.getProgressKey(songKey, username))
    return prog?.status === 'exists' ? 'exists' : 'ok'

  }
}

// ─────────────────────────────────────────────
// 重试下载
// ─────────────────────────────────────────────
const classifySyncFailure = (reason: string): SyncFailedSong['category'] => {
  const msg = String(reason || '')
  if (msg.includes('严格目标音质')) return 'strict_quality'
  if (msg.includes('仅原平台') || msg.includes('禁止换源')) return 'source_restricted'
  if (msg.includes('下载') || msg.includes('Status:') || msg.includes('超时') || msg.includes('incomplete') || msg.includes('试听片段')) return 'download_failed'
  return 'resolve_failed'
}

const waitWithSignal = (ms: number, signal?: AbortSignal): Promise<void> => {
  if (!ms || ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const onAbort = () => { clearTimeout(timer); resolve() }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

const downloadWithRetry = async (
  song: any,
  quality: string,
  username: string,
  subPath: string,
  maxRetries: number = 3,
  signal?: AbortSignal,
  policyOverride?: SyncResolvePolicy,
  existingHit?: { quality: string; songId?: string },
): Promise<{ status: 'ok' | 'exists' | 'failed'; reason?: string; resolvedSongId?: string; resolvedQuality?: string }> => {
  let lastErr: Error | undefined
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    if (signal?.aborted) return { status: 'failed', reason: 'Aborted' }
    const metaOut: DownloadSongMeta = {}
    const result = await downloadSongToSubPath(song, quality, username, subPath, signal, metaOut, policyOverride, existingHit)
    if (result === 'ok') return { status: 'ok', ...metaOut }
    if (result === 'exists') return { status: 'exists', ...metaOut }
    lastErr = result instanceof Error ? result : new Error(String(result))
    if (attempt < maxRetries) {
      await new Promise(r => setTimeout(r, 1000 * attempt)) // 递增等待
    }
  }
  return { status: 'failed', reason: lastErr?.message || '未知错误' }
}

// ─────────────────────────────────────────────
// 获取本地已有歌曲（按 subPath 分组）
// ─────────────────────────────────────────────
const matchesPlaylistSubPath = (itemSubPath: string | undefined, playlistSubPath: string): boolean => {
  return itemSubPath === playlistSubPath || Boolean(itemSubPath && itemSubPath.startsWith(playlistSubPath + '/'))
}

const pickPreferredCacheItem = (
  prev: fileCache.CacheItem | undefined,
  next: fileCache.CacheItem,
  preferredQuality?: string,
): fileCache.CacheItem => {
  if (!prev) return next
  if (preferredQuality) {
    if (next.quality === preferredQuality && prev.quality !== preferredQuality) return next
    if (prev.quality === preferredQuality && next.quality !== preferredQuality) return prev
  }
  return resolveQualityRank(next.quality) > resolveQualityRank(prev.quality) ? next : prev
}

const getLocalSongsMap = (username: string, subPath: string, cacheLocation: string, preferredQuality?: string): Map<string, fileCache.CacheItem> => {
  if (cacheLocation === CACHE_LOCATION_CUSTOM) {
    const customDir = getCustomSyncDir(username)
    if (!customDir) return new Map()
    const map = new Map<string, fileCache.CacheItem>()
    for (const item of Array.from(loadCustomSyncIndex(customDir, username).values())) {
      if (matchesPlaylistSubPath(item.subPath, subPath)) {
        const normId = fileCache.normalizeSongId(item) || item.id
        map.set(normId, pickPreferredCacheItem(map.get(normId), item, preferredQuality))
      }
    }
    return map
  }
  const items = fileCache.indexManager.getAll(username, 'music', cacheLocation)
  const map = new Map<string, fileCache.CacheItem>()
  for (const item of items) {
    if (matchesPlaylistSubPath(item.subPath, subPath)) {
      map.set(item.id, pickPreferredCacheItem(map.get(item.id), item, preferredQuality))
    }
  }
  return map
}

const getLocalSongIds = (username: string, subPath: string, cacheLocation: string): Set<string> => {
  const items = fileCache.indexManager.getAll(username, 'music', cacheLocation)
  const ids = new Set<string>()
  for (const item of items) {
    if (matchesPlaylistSubPath(item.subPath, subPath)) {
      ids.add(item.id)
    }
  }
  return ids
}

/**
 * 删除本地歌曲并更新索引
 */
const deleteLocalSong = (username: string, songId: string, subPath: string, cacheLocation: string): boolean => {
  if (cacheLocation === CACHE_LOCATION_CUSTOM) {
    const customDir = getCustomSyncDir(username)
    if (!customDir) return false
    const index = loadCustomSyncIndex(customDir, username)
    let deleted = false
    for (const [key, item] of Array.from(index.entries())) {
      const normId = fileCache.normalizeSongId(item) || item.id
      if ((normId === songId || item.id === songId) && matchesPlaylistSubPath(item.subPath, subPath)) {
        const filePath = path.join(customDir, item.filename)
        try { if (fs.existsSync(filePath)) fs.unlinkSync(filePath) } catch { }
        if (item.lyricFilename) {
          const lrcPath = path.join(customDir, item.lyricFilename)
          try { if (fs.existsSync(lrcPath)) fs.unlinkSync(lrcPath) } catch { }
        }
        index.delete(key)
        deleted = true
      }
    }
    if (deleted) saveCustomSyncIndex(customDir, index, username)
    return deleted
  }
  const items = fileCache.indexManager.getAll(username, 'music', cacheLocation)
  const toDelete = items.filter(i => i.id === songId && matchesPlaylistSubPath(i.subPath, subPath))
  let deleted = false
  for (const item of toDelete) {
    try {
      fileCache.removeCacheFile(item.filename, username, 'music', cacheLocation)
      deleted = true
    } catch (e: any) {
      syncLog.warn(`[同步下载] 删除文件失败: ${item.filename}: ${e.message}`)
    }
  }
  return deleted
}

// ─────────────────────────────────────────────
// 清理安全文件名（用于生成子目录名）
// ─────────────────────────────────────────────
const sanitizeDirName = (name: string): string => {
  return name
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .substring(0, 80)
}

// ─────────────────────────────────────────────
// 全局运行锁（跨用户共用，带租约与自愈机制，防止死锁与并发）
// ─────────────────────────────────────────────
let globalIsRunning = false
let globalLockTime = 0
let activeGlobalRunToken: symbol | null = null
const activeUserRunTokens = new Map<string, symbol>()
const GLOBAL_LOCK_TIMEOUT_MS = 10 * 60 * 1000 // 10 分钟锁租约超时

/**
 * 刷新全局锁心跳
 */
export const touchGlobalLock = () => {
  if (globalIsRunning) {
    globalLockTime = Date.now()
  }
}

/**
 * 对单个用户执行歌单同步下载
 */
const syncUserPlaylists = async (username: string, signal?: AbortSignal, targetPlaylistId?: string) => {
  const progress = getProgress(username)
  if (progress.isRunning) {
    syncLog.info(`[同步下载] 用户 ${username} 当前正在同步中，跳过`)
    return
  }

  const runToken = Symbol('syncUserPlaylists')
  activeUserRunTokens.set(username, runToken)
  progress.isRunning = true

  // 为每个用户的同步任务创建并注册独立的 AbortController，确保无论定时还是手动触发都能被立即暂停
  let userController = activeAbortControllers.get(username)
  if (!userController) {
    userController = new AbortController()
    activeAbortControllers.set(username, userController)
  }
  const currentSignal = userController.signal

  const onParentAbort = () => {
    userController?.abort()
  }
  if (signal && signal !== currentSignal) {
    if (signal.aborted) {
      userController.abort()
    } else {
      signal.addEventListener('abort', onParentAbort)
    }
  }

  let syncData = getSyncDownloadData(username)
  try {
    if (!syncData.enabled && !targetPlaylistId) return

    const userSpace = getUserSpace(username)
    let listData: any
    try {
      listData = await userSpace.listManage.getListData()
    } catch (e: any) {
      syncLog.warn(`[同步下载] 用户 ${username} 获取歌单失败: ${e.message}`)
      return
    }

    if (!listData?.userList?.length) return

    const quality = getPreferredQuality(username)
    const cacheLocation = getEffectiveCacheLocation(username)
    const validListIds = new Set<string>(listData.userList.map((l: any) => l.id))

    // 清理已删除的歌单
    const cleaned = cleanupStalePlaylists(syncData, validListIds)
    if (cleaned) saveSyncDownloadData(username, syncData)

    // 只同步开启了同步的歌单（如果指定了 targetPlaylistId，则仅同步该歌单）
    const targetLists = listData.userList.filter((l: any) => {
      if (targetPlaylistId) return l.id === targetPlaylistId
      const cfg = syncData.playlists[l.id]
      return cfg?.enabled === true
    })

    if (targetLists.length === 0) return

    const skipExisting = syncData.skipExisting === true

    const findExistingLocalSong = (
      songId: string,
      localSongsMap: Map<string, fileCache.CacheItem>,
      listCfg?: SyncDownloadPlaylistConfig,
    ): fileCache.CacheItem | undefined => {
      const direct = localSongsMap.get(songId)
      if (direct) return direct
      const altId = listCfg?.altSongIds?.[songId]
      return altId ? localSongsMap.get(altId) : undefined
    }

    const shouldDownloadPlaylistSong = (
      oldExisting: fileCache.CacheItem | undefined,
      songId: string,
      listCfg?: SyncDownloadPlaylistConfig,
    ): { needDownload: boolean; isUpgrade: boolean } => {
      if (!oldExisting) return { needDownload: true, isUpgrade: false }
      if (skipExisting) return { needDownload: false, isUpgrade: false }
      if (oldExisting.quality === quality) return { needDownload: false, isUpgrade: false }
      if (listCfg?.resolvedQualities?.[songId] === quality) return { needDownload: false, isUpgrade: false }
      return { needDownload: true, isUpgrade: true }
    }

    const isCacheMode = cacheLocation === CACHE_LOCATION_SHARED
    const strictMatch = syncData.strictMatch === true

    // 预扫描所有需下载和需删除的歌曲
    let overallTotal = 0
    const plans: Array<{
      list: any
      subPath: string
      remoteSongs: any[]
      remoteSongIds: Set<string>
      toDownload: any[]
      toDelete: string[]
      localSongsMap: Map<string, fileCache.CacheItem>
    }> = []

    for (const list of targetLists) {
      const subPath = sanitizeDirName(list.name || list.id)
      const listCfg = syncData.playlists[list.id]
      const remoteSongs: any[] = Array.isArray(list.list) ? list.list : []
      const remoteSongIds = new Set<string>(remoteSongs.map((s: any) => fileCache.normalizeSongId(s)))

      if (isCacheMode) {
        const toDownload = remoteSongs.filter((s: any) => {
          const songId = fileCache.normalizeSongId(s)
          const hit = findExistingTrackAcrossTiers(username, s, quality, listCfg, strictMatch)
          return evaluateCacheSyncTrack(hit, quality, skipExisting, songId, listCfg).needDownload
        })
        overallTotal += toDownload.length
        plans.push({ list, subPath, remoteSongs, remoteSongIds, toDownload, toDelete: [], localSongsMap: new Map() })
        continue
      }

      const protectedAltIds = new Set<string>()
      if (listCfg?.altSongIds) {
        for (const [origId, altId] of Object.entries(listCfg.altSongIds)) {
          if (remoteSongIds.has(origId) && altId) protectedAltIds.add(altId)
        }
      }
      const localSongsMap = getLocalSongsMap(username, subPath, cacheLocation, quality)
      const localSongIds = new Set<string>(localSongsMap.keys())
      const toDelete = Array.from(localSongIds).filter(id => !remoteSongIds.has(id) && !protectedAltIds.has(id))

      // 预计算真正需要下载的歌曲（本地无缓存 或 音质需升级）
      const toDownload = remoteSongs.filter((s: any) => {
        const songId = fileCache.normalizeSongId(s)
        const existing = findExistingLocalSong(songId, localSongsMap, listCfg)
        return shouldDownloadPlaylistSong(existing, songId, listCfg).needDownload
      })

      overallTotal += toDownload.length  // 进度总数只统计实际需要下载的
      plans.push({ list, subPath, remoteSongs, remoteSongIds, toDownload, toDelete, localSongsMap })
    }

    progress.isPaused = false
    progress.startTime = Date.now()
    progress.successCount = 0
    progress.addCount = 0
    progress.deleteCount = 0
    progress.failCount = 0
    progress.totalSongs = overallTotal
    progress.overallCurrent = 0
    progress.currentListId = ''
    progress.currentListName = ''
    progress.currentSongName = ''
    progress.currentSongIndex = 0
  progress.currentListTotalSongs = 0
  progress.log = []
  const totalCheck = plans.reduce((s, p) => s + p.remoteSongs.length, 0)
  addLog(progress, `开始同步用户 ${username} 的 ${targetLists.length} 个歌单，核对 ${totalCheck} 首，其中需下载 ${overallTotal} 首 (目标音质: ${quality})`)

  let totalAdded = 0
  let totalDeleted = 0
  let totalFailed = 0
  let backpressureAbortReason = ''

    for (const plan of plans) {
      if (currentSignal.aborted || backpressureAbortReason) break
      const { list, subPath, remoteSongs, remoteSongIds, toDownload, toDelete, localSongsMap } = plan
      const listCfg = syncData.playlists[list.id] ?? {
        enabled: true, lastSyncTime: null, failedSongs: []
      }
      if (listCfg.resolvedQualities) {
        for (const id of Object.keys(listCfg.resolvedQualities)) {
          if (!remoteSongIds.has(id)) delete listCfg.resolvedQualities[id]
        }
      }
      if (listCfg.altSongIds) {
        for (const id of Object.keys(listCfg.altSongIds)) {
          if (!remoteSongIds.has(id)) delete listCfg.altSongIds[id]
        }
      }

      progress.currentListId = list.id
      progress.currentListName = list.name || list.id
      progress.currentListTotalSongs = toDownload.length  // 只统计实际需下载数
      progress.currentSongIndex = 0

      // 删除已移出歌单的歌曲
      for (const id of toDelete) {
        if (currentSignal.aborted) break
        const deleted = deleteLocalSong(username, id, subPath, cacheLocation)
        if (deleted) {
          totalDeleted++
          progress.deleteCount++
        }
        addLog(progress, `  已删除: ${id}`)
      }

      // 同步处理歌单中全部歌曲（对比本地缓存或执行下载）
      listCfg.failedSongs = []
      let listDownloadIdx = 0  // 当前歌单已下载第几首（仅统计实际下载）
      for (let i = 0; i < remoteSongs.length; i++) {
        if (currentSignal.aborted) break
        const song = remoteSongs[i]
        const songId = fileCache.normalizeSongId(song)
        const tierHit = isCacheMode
          ? findExistingTrackAcrossTiers(username, song, quality, listCfg, strictMatch)
          : null
        const oldExisting = isCacheMode ? undefined : findExistingLocalSong(songId, localSongsMap, listCfg)

        const { needDownload, isUpgrade } = isCacheMode
          ? evaluateCacheSyncTrack(tierHit, quality, skipExisting, songId, listCfg)
          : shouldDownloadPlaylistSong(oldExisting, songId, listCfg)

        if (!needDownload) {
          if (isCacheMode && tierHit) {
            if (tierHit.tier === 'local_cache') ensureLocalCacheQueuedForOpenlist(username, tierHit)
            if (tierHit.songId && tierHit.songId !== songId) {
              if (!listCfg.altSongIds) listCfg.altSongIds = {}
              listCfg.altSongIds[songId] = tierHit.songId
            }
          }
          // 已有有效版本且无需重新下载，直接跳过，不请求音源、不占用下载进度计数
          progress.successCount++
          continue
        }

        if (isCacheMode) {
          const bp = await ensureCacheBackpressureClear(username, progress, currentSignal)
          if (!bp.ok) {
            if (!bp.aborted) {
              backpressureAbortReason = bp.reason
              addLog(progress, `  ⚠ ${bp.reason}`)
            }
            break
          }
        }

        // 只有真正需要下载的才更新进度计数
        listDownloadIdx++
        progress.currentSongIndex = listDownloadIdx
        progress.overallCurrent++
        progress.currentSongName = `${song.name || song.id}${song.singer ? ' - ' + song.singer : ''}`

        addLog(progress, `  [${i + 1}/${remoteSongs.length}] ${isUpgrade ? '更新音质' : '下载'}: ${song.name} - ${song.singer} (${quality})`)
        const result = await downloadWithRetry(
          song,
          quality,
          username,
          subPath,
          3,
          currentSignal,
          undefined,
          isCacheMode && tierHit ? { quality: tierHit.quality, songId: tierHit.songId } : undefined,
        )

        if (result.status === 'ok') {
          const targetLookupId = result.resolvedSongId || songId
          const targetLookupQuality = result.resolvedQuality || quality
          // 如果是音质变更重新下载成功，先做体积校验再清理旧文件
          if (isUpgrade && oldExisting && oldExisting.filename) {
            // 体积缩水保护：获取新下载文件的大小，防止音源返回假高音质文件覆盖本地高质量文件
            const effectiveLoc = getEffectiveCacheLocation(username)
            const isCustomLoc = effectiveLoc === CACHE_LOCATION_CUSTOM
            const customDirForUpgrade = isCustomLoc ? getCustomSyncDir(username) : null
            const newItem = isCustomLoc
              ? (customDirForUpgrade
                  ? Array.from(loadCustomSyncIndex(customDirForUpgrade, username).values()).find(it =>
                      (fileCache.normalizeSongId(it) || it.id) === targetLookupId &&
                      matchesPlaylistSubPath(it.subPath, subPath) &&
                      it.filename !== oldExisting.filename
                    )
                  : undefined)
              : fileCache.indexManager.get(username, targetLookupId, 'music', targetLookupQuality, false, effectiveLoc)
            const oldSize = oldExisting.size ?? 0
            const newSize = newItem?.size ?? 0
            const isTargetHigher = resolveQualityRank(quality) > resolveQualityRank(oldExisting.quality)
            if (isTargetHigher && oldSize > 0 && newSize > 0 && newSize < oldSize) {
              // 新文件体积小于旧文件，疑似假高音质，拒绝替换并清除刚下载的劣质文件
              addLog(progress, `  ⚠ 体积缩水保护：${song.name} 新文件 (${newSize}B) < 旧文件 (${oldSize}B)，已拒绝替换`)
              try {
                if (newItem?.filename) {
                  if (isCustomLoc && customDirForUpgrade) {
                    const idx = loadCustomSyncIndex(customDirForUpgrade, username)
                    const fp = path.join(customDirForUpgrade, newItem.filename)
                    if (fs.existsSync(fp)) fs.unlinkSync(fp)
                    if (newItem.lyricFilename) {
                      const lrcFp = path.join(customDirForUpgrade, newItem.lyricFilename)
                      if (fs.existsSync(lrcFp)) fs.unlinkSync(lrcFp)
                    }
                    idx.delete(newItem.filename)
                    saveCustomSyncIndex(customDirForUpgrade, idx, username)
                  } else {
                    fileCache.removeCacheFile(newItem.filename, username, 'music', effectiveLoc)
                  }
                }
              } catch { }
              progress.failCount++
              totalFailed++
              const cover = song.img || song.pic || song.picUrl || song.meta?.picUrl || song.meta?.pic || song.meta?.albumPic || song.meta?.cover || song.album?.picUrl || song.album?.pic || song.album?.img || song.otherSource?.meta?.picUrl || ''
              const interval = song.interval || song.meta?.interval || ''
              const album = song.albumName || song.meta?.albumName || (typeof song.album === 'string' ? song.album : song.album?.name) || ''
              listCfg.failedSongs.push({
                id: songId,
                name: song.name || '',
                singer: song.singer || '',
                reason: `新文件（${newSize} 字节）小于原文件（${oldSize} 字节），音源可能返回了低质量文件，已拒绝替换`,
                source: song.source || '',
                cover,
                interval: typeof interval === 'number' ? `${Math.floor(interval / 60)}:${String(Math.floor(interval % 60)).padStart(2, '0')}` : String(interval || ''),
                album,
              })
              continue
            }
            try {
              if (isCustomLoc && customDirForUpgrade) {
                const idx = loadCustomSyncIndex(customDirForUpgrade, username)
                const fp = path.join(customDirForUpgrade, oldExisting.filename)
                if (fs.existsSync(fp)) fs.unlinkSync(fp)
                if (oldExisting.lyricFilename) {
                  const lrcFp = path.join(customDirForUpgrade, oldExisting.lyricFilename)
                  if (fs.existsSync(lrcFp)) fs.unlinkSync(lrcFp)
                }
                for (const [k, v] of Array.from(idx.entries())) {
                  if (v.filename === oldExisting.filename) idx.delete(k)
                }
                saveCustomSyncIndex(customDirForUpgrade, idx, username)
              } else {
                fileCache.removeCacheFile(oldExisting.filename, username, 'music', effectiveLoc)
              }
            } catch { }
          }
          if (!listCfg.resolvedQualities) listCfg.resolvedQualities = {}
          listCfg.resolvedQualities[songId] = quality
          if (result.resolvedSongId && result.resolvedSongId !== songId) {
            if (!listCfg.altSongIds) listCfg.altSongIds = {}
            listCfg.altSongIds[songId] = result.resolvedSongId
          } else if (listCfg.altSongIds?.[songId]) {
            delete listCfg.altSongIds[songId]
          }
          progress.successCount++
          progress.addCount++
          totalAdded++
        } else if (result.status === 'exists') {
          if (!listCfg.resolvedQualities) listCfg.resolvedQualities = {}
          listCfg.resolvedQualities[songId] = quality
          if (result.resolvedSongId && result.resolvedSongId !== songId) {
            if (!listCfg.altSongIds) listCfg.altSongIds = {}
            listCfg.altSongIds[songId] = result.resolvedSongId
          }
          progress.successCount++
        } else {
          progress.failCount++
          totalFailed++
          const reason = result.reason || '未知错误'
          const cover = song.img || song.pic || song.picUrl || song.meta?.picUrl || song.meta?.pic || song.meta?.albumPic || song.meta?.cover || song.album?.picUrl || song.album?.pic || song.album?.img || song.otherSource?.meta?.picUrl || ''
          const interval = song.interval || song.meta?.interval || ''
          const album = song.albumName || song.meta?.albumName || (typeof song.album === 'string' ? song.album : song.album?.name) || ''
          listCfg.failedSongs.push({
            id: fileCache.normalizeSongId(song),
            name: song.name || '',
            singer: song.singer || '',
            reason,
            category: classifySyncFailure(reason),
            source: song.source || '',
            cover,
            interval: typeof interval === 'number' ? `${Math.floor(interval / 60)}:${String(Math.floor(interval % 60)).padStart(2, '0')}` : String(interval || ''),
            album,
          })
        }

        const delayMs = typeof syncData.requestDelayMs === 'number' && syncData.requestDelayMs > 0 ? syncData.requestDelayMs : 0
        if (delayMs > 0 && i < remoteSongs.length - 1 && !currentSignal.aborted) {
          await waitWithSignal(delayMs, currentSignal)
        }
      }

      listCfg.lastSyncTime = Date.now()
      syncData.playlists[list.id] = listCfg
      saveSyncDownloadData(username, syncData)
    }

    if (currentSignal.aborted) {
      const resultMsg = `已暂停/终止同步: 增加 ${totalAdded} 首，减少 ${totalDeleted} 首，失败 ${totalFailed} 首`
      addLog(progress, resultMsg)
      syncData.lastSyncResult = resultMsg
      saveSyncDownloadData(username, syncData)
    } else if (backpressureAbortReason) {
      const resultMsg = `已中止同步（${backpressureAbortReason}）: 增加 ${totalAdded} 首，减少 ${totalDeleted} 首，失败 ${totalFailed} 首`
      addLog(progress, resultMsg)
      syncData.lastSyncResult = resultMsg
      saveSyncDownloadData(username, syncData)
    } else {
      const resultMsg = `同步完成: 增加 ${totalAdded} 首，减少 ${totalDeleted} 首，失败 ${totalFailed} 首`
      addLog(progress, resultMsg)
      syncData.lastSyncTime = Date.now()
      syncData.lastSyncResult = resultMsg
      saveSyncDownloadData(username, syncData)
    }
  } catch (err: any) {
    const errorMsg = `同步过程异常终止: ${err?.message || err}`
    addLog(progress, errorMsg)
    syncData.lastSyncResult = errorMsg
    saveSyncDownloadData(username, syncData)
    syncLog.error(`[同步下载] 用户 ${username} 同步执行出错:`, err)
  } finally {
    if (signal && signal !== currentSignal) {
      signal.removeEventListener('abort', onParentAbort)
    }
    if (activeAbortControllers.get(username) === userController) {
      activeAbortControllers.delete(username)
    }
    if (activeUserRunTokens.get(username) === runToken) {
      activeUserRunTokens.delete(username)
      progress.isRunning = false
      progress.startTime = null
      progress.currentSongName = ''
    }
    syncLog.info(`[同步下载] 用户 ${username} ${syncData.lastSyncResult}`)
  }
}

/**
 * 对所有启用了自动下载的用户执行同步
 */
export const syncDownloadForAllUsers = async (signal?: AbortSignal): Promise<{
  processedUsers: number
  totalSuccess: number
  totalAdded: number
  totalDeleted: number
  totalFail: number
}> => {
  const now = Date.now()
  if (globalIsRunning) {
    if (globalLockTime && now - globalLockTime > GLOBAL_LOCK_TIMEOUT_MS) {
      syncLog.warn(`[同步下载] 全局同步任务锁定超过 ${GLOBAL_LOCK_TIMEOUT_MS / 60000} 分钟未完成，疑似异常挂起，自动强制释放锁并重新执行`)
      globalIsRunning = false
    } else {
      syncLog.info('[同步下载] 全局同步任务正在运行中，跳过本次触发')
      return { processedUsers: 0, totalSuccess: 0, totalAdded: 0, totalDeleted: 0, totalFail: 0 }
    }
  }

  const globalRunToken = Symbol('syncDownloadForAllUsers')
  activeGlobalRunToken = globalRunToken
  globalIsRunning = true
  globalLockTime = Date.now()

  let processedUsers = 0
  let totalSuccess = 0
  let totalAdded = 0
  let totalDeleted = 0
  let totalFail = 0

  try {
    const users: string[] = []
    if (Array.isArray(global.lx?.config?.users)) {
      for (const u of global.lx.config.users) {
        if (u?.name) {
          // 检查管理员是否为该用户开启了 enableAutoDownload
          const cfg = global.lx.config.users.find((x: any) => x.name === u.name)
          if (cfg?.enableAutoDownload === true) {
            users.push(u.name)
          }
        }
      }
    }

    for (const username of users) {
      if (signal?.aborted) break
      try {
        touchGlobalLock()
        const before = getProgress(username)
        const successBefore = before.successCount
        const addBefore = before.addCount
        const deleteBefore = before.deleteCount
        const failBefore = before.failCount
        await syncUserPlaylists(username, signal)
        const after = getProgress(username)
        totalSuccess += after.successCount - successBefore
        totalAdded += after.addCount - addBefore
        totalDeleted += after.deleteCount - deleteBefore
        totalFail += after.failCount - failBefore
        processedUsers++
      } catch (e: any) {
        syncLog.warn(`[同步下载] 处理用户 ${username} 时出错: ${e.message}`)
      }
    }
  } finally {
    if (activeGlobalRunToken === globalRunToken) {
      activeGlobalRunToken = null
      globalIsRunning = false
      globalLockTime = 0
    }
  }

  return { processedUsers, totalSuccess, totalAdded, totalDeleted, totalFail }
}

/**
 * 实时按当前「歌单目录下应用自定义子目录模板」开关重组已同步歌单中的现有歌曲：
 * - applyDirTemplate = true：自动移动至 `<歌单名>/<模板子目录>/歌曲`
 * - applyDirTemplate = false：自动恢复平铺至 `<歌单名>/歌曲`
 * 同时支持 root、data 与 custom 三种存储位置。
 */
export const reorganizeSyncDownloadFiles = async (
  username: string,
  applyDirTemplate: boolean,
  options?: { renameFiles?: boolean },
): Promise<{ moved: number; skipped: number; failed: number; storageLocation: string; message: string }> => {
  const renameFiles = options?.renameFiles === true
  const progress = getProgress(username)
  if (progress.isRunning) {
    throw new Error('同步下载任务正在运行中，请等待任务完成后再重组目录')
  }

  const syncData = getSyncDownloadData(username)
  const effectiveLoc = getEffectiveCacheLocation(username)
  if (effectiveLoc === CACHE_LOCATION_SHARED) {
    return { moved: 0, skipped: 0, failed: 0, storageLocation: effectiveLoc, message: '共享播放缓存模式固定扁平存储，无需重组目录' }
  }
  const folderSet = new Set<string>()
  const playlistsMap = syncData.playlists || {}
  for (const pl of Object.values(playlistsMap) as any[]) {
    const raw = String(pl?.subPath || pl?.folderName || pl?.name || '').trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (raw) folderSet.add(raw)
  }
  const configuredIds = new Set<string>(Object.keys(playlistsMap))
  if (configuredIds.size > 0) {
    try {
      const userSpace = getUserSpace(username)
      const listData = await userSpace.listManage.getListData()
      for (const l of (listData?.userList ?? [])) {
        if (configuredIds.has(l.id)) {
          const dirName = sanitizeDirName(l.name || l.id).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
          if (dirName) folderSet.add(dirName)
        }
      }
    } catch (e) {
      syncLog.warn('[同步下载] 重组目录时获取歌单列表失败:', e)
    }
  }
  const playlistFolders = Array.from(folderSet).sort((a, b) => b.length - a.length)

  if (!playlistFolders.length) {
    return { moved: 0, skipped: 0, failed: 0, storageLocation: effectiveLoc, message: '暂无已配置的同步歌单目录' }
  }

  // 场景 1：自定义目录 (custom)
  if (effectiveLoc === CACHE_LOCATION_CUSTOM) {
    const customDir = getCustomSyncDir(username)
    if (!customDir || !fs.existsSync(customDir)) {
      return { moved: 0, skipped: 0, failed: 0, storageLocation: effectiveLoc, message: '自定义目录不存在或未配置' }
    }
    const customIndex = loadCustomSyncIndex(customDir, username)
    let moved = 0
    let skipped = 0
    let failed = 0
    let indexDirty = false

    const cleanEmptyInnerDirs = (filePath: string, stopDir: string) => {
      try {
        const resolvedStop = path.resolve(stopDir)
        let cur = path.dirname(path.resolve(filePath))
        while (cur !== resolvedStop && cur.startsWith(resolvedStop + path.sep)) {
          if (fs.existsSync(cur) && fs.readdirSync(cur).length === 0) {
            fs.rmdirSync(cur)
            cur = path.dirname(cur)
          } else {
            break
          }
        }
      } catch { /* ignore */ }
    }

    const moveCrossDeviceSafe = (src: string, dst: string) => {
      fs.mkdirSync(path.dirname(dst), { recursive: true })
      try {
        fs.renameSync(src, dst)
      } catch (e: any) {
        if (e?.code === 'EXDEV') {
          fs.copyFileSync(src, dst)
          fs.unlinkSync(src)
        } else {
          throw e
        }
      }
    }

    for (const [oldRelKey, item] of Array.from(customIndex.entries())) {
      const oldRel = String(item.filename || oldRelKey || '').replace(/\\/g, '/')
      if (!oldRel) continue
      const oldSubPath = (
        item.subPath ||
        (oldRel.includes('/') ? oldRel.slice(0, oldRel.lastIndexOf('/')) : '')
      ).replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
      if (!oldSubPath) continue

      const matchedPlaylist = playlistFolders.find(pf => oldSubPath === pf || oldSubPath.startsWith(pf + '/'))
      if (!matchedPlaylist) continue

      const oldFullPath = path.resolve(customDir, oldRel)
      if (!fs.existsSync(oldFullPath)) continue

      const songInfo = {
        id: item.id,
        songmid: item.songmid || item.id,
        name: item.name,
        singer: item.singer,
        source: item.source,
        sourceName: item.sourceName,
        quality: item.quality,
        albumName: item.album,
        albumId: item.albumId,
        albumArtist: (item as any).albumArtist,
        year: (item as any).year,
        genre: (item as any).genre,
        language: (item as any).language,
        company: (item as any).company,
        track: (item as any).track,
        disc: (item as any).disc,
        img: item.img,
        interval: item.interval,
        bitrate: item.bitrate,
        sampleRate: item.sampleRate,
        bitDepth: item.bitDepth,
        ext: item.ext,
      }
      const itemInspection = {
        bitrate: item.bitrate,
        sampleRate: item.sampleRate,
        bitDepth: item.bitDepth,
        extension: item.ext,
        audioContainer: item.audioContainer,
      }

      let targetSubPath = matchedPlaylist
      if (applyDirTemplate) {
        const innerSub = fileCache.getSubPath(songInfo, item.quality, true, username, undefined, itemInspection)
        targetSubPath = innerSub ? `${matchedPlaylist}/${innerSub}` : matchedPlaylist
      }

      const origBase = path.posix.basename(oldRel)
      const audioExt = path.posix.extname(origBase)
      const origStem = audioExt ? origBase.slice(0, -audioExt.length) : origBase
      let targetStem = origStem
      if (renameFiles) {
        const rendered = fileCache.getFileName(songInfo, item.quality, true, username, undefined, {
          subPath: targetSubPath,
          inspection: itemInspection,
        })
        if (rendered) targetStem = rendered
      }
      let newRel = `${targetSubPath}/${targetStem}${audioExt}`
      let newFullPath = path.resolve(customDir, newRel)

      if (newRel === oldRel) {
        skipped++
        continue
      }

      if (fs.existsSync(newFullPath)) {
        const safeId = fileCache.sanitizePathSegment(item.id || item.songmid || 'copy', 48) || 'copy'
        let candStem = `${targetStem} (${safeId})`
        newRel = `${targetSubPath}/${candStem}${audioExt}`
        newFullPath = path.resolve(customDir, newRel)
        let counter = 2
        while (fs.existsSync(newFullPath) && counter <= 99) {
          candStem = `${origStem} (${safeId}_${counter})`
          newRel = `${targetSubPath}/${candStem}${audioExt}`
          newFullPath = path.resolve(customDir, newRel)
          counter++
        }
        if (fs.existsSync(newFullPath)) {
          failed++
          continue
        }
      }

      try {
        const playlistStopDir = path.resolve(customDir, matchedPlaylist)
        moveCrossDeviceSafe(oldFullPath, newFullPath)

        // 同步移动关联或同名 .lrc
        const targetLrcRel = `${newRel.slice(0, newRel.length - audioExt.length)}.lrc`
        const targetLrcPath = path.resolve(customDir, targetLrcRel)
        let srcLrcPath: string | null = null
        if (item.lyricFilename) {
          const cand = path.resolve(customDir, item.lyricFilename)
          if (fs.existsSync(cand)) srcLrcPath = cand
        }
        if (!srcLrcPath) {
          const sib = oldFullPath.slice(0, oldFullPath.length - audioExt.length) + '.lrc'
          if (fs.existsSync(sib)) srcLrcPath = sib
        }
        if (srcLrcPath && srcLrcPath !== targetLrcPath) {
          if (fs.existsSync(targetLrcPath)) {
            try { fs.unlinkSync(targetLrcPath) } catch { }
          }
          moveCrossDeviceSafe(srcLrcPath, targetLrcPath)
          item.lyricFilename = targetLrcRel
          item.hasLyric = true
          cleanEmptyInnerDirs(srcLrcPath, playlistStopDir)
        }

        cleanEmptyInnerDirs(oldFullPath, playlistStopDir)
        customIndex.delete(oldRelKey)
        item.filename = newRel
        item.subPath = targetSubPath
        customIndex.set(newRel, item)
        indexDirty = true
        moved++
      } catch (e) {
        console.error(`[SyncDownload] 自定义目录歌单重组失败 (${oldRel}):`, e)
        failed++
      }
    }

    if (indexDirty) {
      saveCustomSyncIndex(customDir, customIndex, username)
    }
    const actionLabel = applyDirTemplate ? '已按子目录模板整理' : '已恢复平铺至歌单根目录'
    return {
      moved,
      skipped,
      failed,
      storageLocation: effectiveLoc,
      message: `${actionLabel}：移动 ${moved} 首，无需变更 ${skipped} 首${failed ? `，失败 ${failed} 首` : ''}`,
    }
  }

  // 场景 2：root / data 内置 music/ 目录
  const res = await fileCache.reorganizeSyncPlaylistFiles(username, effectiveLoc, playlistFolders, applyDirTemplate, { renameFiles })
  const actionLabel = applyDirTemplate ? '已按子目录模板整理' : '已恢复平铺至歌单根目录'
  return {
    ...res,
    storageLocation: effectiveLoc,
    message: `${actionLabel}：移动 ${res.moved} 首，无需变更 ${res.skipped} 首${res.failed ? `，失败 ${res.failed} 首` : ''}`,
  }
}

/**
 * 手动触发单个用户的同步（前端调用，可传 playlistId 仅同步单歌单）
 */
export const triggerUserSync = async (username: string, playlistId?: string): Promise<{ queued: boolean; message: string }> => {
  const progress = getProgress(username)
  if (progress.isRunning) {
    return { queued: false, message: '同步任务正在进行中，请稍候' }
  }
  const controller = new AbortController()
  activeAbortControllers.set(username, controller)
  // 异步执行，不阻塞请求
  void syncUserPlaylists(username, controller.signal, playlistId).finally(() => {
    activeAbortControllers.delete(username)
  })
  return { queued: true, message: playlistId ? '歌单同步任务已启动' : '同步任务已启动' }
}

/**
 * 对失败列表中的单首歌曲放开换源与音质降级进行重试
 */
export const retrySingleFailedSong = async (
  username: string,
  playlistId: string,
  songId: string,
): Promise<{ success: boolean; message: string; remainingFailedCount?: number }> => {
  const progress = getProgress(username)
  if (progress.isRunning) {
    return { success: false, message: '同步任务正在运行中，请等待任务完成后再单独重试' }
  }

  const syncData = getSyncDownloadData(username)
  const listCfg = syncData.playlists[playlistId]
  if (!listCfg) {
    return { success: false, message: '未找到该歌单的同步配置' }
  }

  const userSpace = getUserSpace(username)
  const listData = await userSpace.listManage.getListData()
  const list = listData?.userList?.find((l: any) => l.id === playlistId)
  if (!list || !Array.isArray(list.list)) {
    return { success: false, message: '未找到对应歌单或歌单为空' }
  }

  const song = list.list.find((s: any) => {
    const norm = fileCache.normalizeSongId(s)
    return norm === songId || String(s.id || s.songmid || '') === songId
  })
  if (!song) {
    return { success: false, message: '歌单中已不存在该歌曲' }
  }

  const quality = getPreferredQuality(username)
  const subPath = sanitizeDirName(list.name || list.id)
  const normSongId = fileCache.normalizeSongId(song)
  const isCacheMode = getEffectiveCacheLocation(username) === CACHE_LOCATION_SHARED
  if (isCacheMode) {
    const bp = await ensureCacheBackpressureClear(username, progress)
    if (!bp.ok) {
      return { success: false, message: bp.reason, remainingFailedCount: (listCfg.failedSongs || []).length }
    }
  }

  // 放开换源与降级进行单曲兜底重试
  const fallbackPolicy: SyncResolvePolicy = {
    allowQualityFallback: true,
    sourceFallbackMode: 'auto',
    fallbackPriority: 'quality_first',
    strictMatch: false,
  }
  const result = await downloadWithRetry(song, quality, username, subPath, 2, undefined, fallbackPolicy)
  if (result.status === 'ok' || result.status === 'exists') {
    listCfg.failedSongs = (listCfg.failedSongs || []).filter(item => item.id !== normSongId && item.id !== songId)
    if (!listCfg.resolvedQualities) listCfg.resolvedQualities = {}
    listCfg.resolvedQualities[normSongId] = quality
    if (result.resolvedSongId && result.resolvedSongId !== normSongId) {
      if (!listCfg.altSongIds) listCfg.altSongIds = {}
      listCfg.altSongIds[normSongId] = result.resolvedSongId
    }
    syncData.playlists[playlistId] = listCfg
    saveSyncDownloadData(username, syncData)
    return {
      success: true,
      message: `已成功下载：${song.name || normSongId}`,
      remainingFailedCount: listCfg.failedSongs.length,
    }
  }

  const nextReason = result.reason || '重试仍失败'
  const failedItem = (listCfg.failedSongs || []).find(item => item.id === normSongId || item.id === songId)
  if (failedItem) {
    failedItem.reason = nextReason
    failedItem.category = classifySyncFailure(nextReason)
    saveSyncDownloadData(username, syncData)
  }
  return {
    success: false,
    message: nextReason,
    remainingFailedCount: (listCfg.failedSongs || []).length,
  }
}

/**
 * 创建后台调度任务对象（供 scheduler 调度中心注册）
 */
export const createSyncDownloadTask = (): ScheduledTask => {
  return {
    id: 'sync_download_task',
    name: '歌单歌曲同步下载',
    intervalMs: 0,
    enabled: true,
    isRunning: false,
    run: async (): Promise<TaskExecutionResult> => {
      const startTime = Date.now()
      try {
        const result = await syncDownloadForAllUsers()
        return {
          taskId: 'sync_download_task',
          timestamp: startTime,
          success: true,
          message: `已同步 ${result.processedUsers} 个用户: 增加 ${result.totalAdded} 首，减少 ${result.totalDeleted} 首，失败 ${result.totalFail} 首`,
          details: result
        }
      } catch (err: any) {
        return {
          taskId: 'sync_download_task',
          timestamp: startTime,
          success: false,
          message: `同步下载失败: ${err.message}`
        }
      }
    }
  }
}
