export const DOWNLOAD_QUALITY_PRIORITY = [
  'flac',
  '320k',
  '192k',
  '128k',
]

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
