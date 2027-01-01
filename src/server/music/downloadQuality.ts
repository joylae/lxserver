export const DOWNLOAD_QUALITY_PRIORITY = [
  'flac',
  '320k',
  '192k',
  '128k',
]

export const QUALITY_RANK: Record<string, number> = {
  '128k': 1,
  '192k': 2,
  '320k': 3,
  'flac': 4,
  'flac24bit': 5,
  'hires': 5,
  'dolby': 6,
  'sky': 6,
  'atmos': 7,
  'atmos_plus': 8,
  'master': 9,
}

export const getQualityRank = (quality?: string | null, fallback = 0): number => {
  if (!quality) return 0
  return QUALITY_RANK[quality] ?? fallback
}

export const isEquivalentQuality = (a?: string | null, b?: string | null): boolean => {
  if (!a || !b) return false
  if (a === b) return true
  const norm = (q: string) => (q === 'hires' || q === 'flac24bit') ? 'flac24bit' : q
  return norm(a) === norm(b)
}

export const isSpatialQuality = (quality?: string | null): boolean =>
  quality === 'dolby' || quality === 'sky' || quality === 'atmos' || quality === 'atmos_plus'

export const isQualityAllowedForTarget = (actualQuality?: string | null, targetQuality?: string | null): boolean => {
  if (!actualQuality || actualQuality === 'unknown') return false
  const actualRank = getQualityRank(actualQuality, 0)
  if (actualRank <= 0) return false
  if (!targetQuality || targetQuality === 'unknown') return true
  const targetRank = getQualityRank(targetQuality, 0)
  if (actualRank !== targetRank && isSpatialQuality(actualQuality) && !isSpatialQuality(targetQuality)) return false
  return true
}

export const capQuality = (quality: string) => DOWNLOAD_QUALITY_PRIORITY.includes(quality) ? quality : 'flac'
export const getDownloadQualityCandidates = (requestedQuality: string) => {
  const index = DOWNLOAD_QUALITY_PRIORITY.indexOf(capQuality(requestedQuality))
  return DOWNLOAD_QUALITY_PRIORITY.slice(index)
}

export const resolveWithQualityFallback = async <T extends { url?: string, type?: string }>(
  requestedQuality: string,
  resolve: (quality: string) => Promise<T>,
  signal?: AbortSignal,
) => {
  const errors: string[] = []

  for (const quality of getDownloadQualityCandidates(requestedQuality)) {
    if (signal?.aborted) throw signal.reason || new Error('Aborted')
    try {
      const result = await resolve(quality)
      if (!result?.url) throw new Error('cannot resolve download URL')
      return {
        result,
        quality: result.type || quality,
      }
    } catch (err: any) {
      if (signal?.aborted || err?.name === 'AbortError') throw err
      errors.push(`${quality}: ${err?.message || 'resolve failed'}`)
    }
  }

  throw new Error(`Selected quality and all lower qualities failed (${errors.join('; ')})`)
}
