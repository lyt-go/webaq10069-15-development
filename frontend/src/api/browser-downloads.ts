import { chunkNamesMatch, inferReleaseFromUrl } from '@/domain/handoff'
import type { BrowserDownload } from '@/data/handoff-store'

/**
 * 从浏览器已取得的 PerformanceResourceTiming 里收集实际下载。
 * 只读条目本身：不额外发起请求，也不改写 requestId / startTime，
 * 因此别的观测代码也能同时读到同一份响应。
 */

// 分片响应只可能由脚本或未知来源发起；图片、样式等发起的同名 URL 不算分片。
const CHUNK_INITIATORS = new Set(['', 'script', 'other'])

export type CollectOptions = {
  /** 浏览器条目上的分块名，按文件名归一后比较。 */
  chunkNames?: string[]
  /** 当前发布版本；条目 URL 里带版本目录时会再核对一次。 */
  release?: string
  roundId?: string
  page?: string
}

function isChunkResource(entry: PerformanceResourceTiming): boolean {
  const initiator = String(entry.initiatorType ?? '').toLowerCase()
  if (!CHUNK_INITIATORS.has(initiator)) return false
  return /\.(js|mjs)$/i.test(String(entry.name ?? '').split(/[?#]/)[0])
}

function declaredSize(entry: PerformanceResourceTiming, key: 'transferSize' | 'encodedBodySize' | 'decodedBodySize'): number {
  const value = Number(entry[key] ?? 0)
  return Number.isFinite(value) && value > 0 ? value : 0
}

export function downloadFromResourceTiming(
  entry: PerformanceResourceTiming,
  options: CollectOptions,
): BrowserDownload | null {
  const url = String(entry.name ?? '')
  if (!url) return null
  const fileName = url.split(/[?#]/)[0].split('/').pop() ?? ''
  const chunkName = fileName || url
  if (options.chunkNames && options.chunkNames.length > 0) {
    if (!options.chunkNames.some((name) => chunkNamesMatch(name, chunkName))) return null
  }
  const urlRelease = inferReleaseFromUrl(url)
  if (options.release && urlRelease && urlRelease !== options.release) return null
  const release = options.release ?? urlRelease ?? '未标注'
  const initiatorType = String(entry.initiatorType ?? '')
  const transferSize = declaredSize(entry, 'transferSize')
  const encodedBodySize = declaredSize(entry, 'encodedBodySize')
  const decodedBodySize = declaredSize(entry, 'decodedBodySize')
  if (transferSize <= 0 && encodedBodySize <= 0 && decodedBodySize <= 0) return null
  const roundId = options.roundId ?? 'round-unknown'
  return {
    // 同一次响应无论被读几次，都落到同一个下载标识。
    id: `dl:${initiatorType || 'other'}:${url}`,
    roundId,
    release,
    chunkName,
    url,
    initiatorType,
    // 缓存命中的条目 transferSize 为 0，此时退回编码后体积，仍算一次实际响应。
    transferSize: transferSize > 0 ? transferSize : encodedBodySize,
    encodedBodySize: transferSize > 0 ? encodedBodySize : 0,
    decodedBodySize,
    // startTime 是同一次加载里的相对时间，跨轮次不能直接比大小；
    // 这里用采集时刻，让「最近一轮」的挑选可靠。
    capturedAt: Date.now(),
    page: options.page ?? (typeof location !== 'undefined' ? location.pathname : ''),
  }
}

/** 读取浏览器已取得的分块响应；任何一条读不到都不影响其它条目。 */
export function collectBrowserDownloads(options: CollectOptions = {}): BrowserDownload[] {
  if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') {
    return []
  }
  const entries = performance.getEntriesByType('resource') as PerformanceResourceTiming[]
  const result: BrowserDownload[] = []
  for (const entry of entries) {
    if (!isChunkResource(entry)) continue
    try {
      const download = downloadFromResourceTiming(entry, options)
      if (download) result.push(download)
    } catch {
      /* 单条条目结构异常时跳过 */
    }
  }
  return result
}

/** 生成一轮实际加载的轮次标识，批量交接只在这一轮里挑响应。 */
export function createRoundId(): string {
  return `round-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}
