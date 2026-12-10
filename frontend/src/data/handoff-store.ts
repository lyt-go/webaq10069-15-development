/**
 * 浏览器实际下载回执与批量交接申请的本地持久化。
 *
 * 体积统计里的「交接」不是手工估数：它只认浏览器 PerformanceResourceTiming
 * 真正拿到过的响应。回执按「下载标识」区分，同一轮实际加载里的两条登记会引用
 * 同一个下载标识，汇总时只会用一次这份实际传输。
 */

export type BrowserDownload = {
  /** 下载标识：同一发布里同一次响应只有一个。 */
  id: string
  /** 轮次标识：现场路线图册点一次「查看沿线剖面」算一轮。 */
  roundId: string
  /** 发布版本，例如 1.2.3。 */
  release: string
  /** 逻辑分块名，例如 profile.js。 */
  chunkName: string
  url: string
  initiatorType: string
  /** 线路上实际传输的字节（transferSize，缓存命中时退回编码后体积）。 */
  transferSize: number
  encodedBodySize: number
  decodedBodySize: number
  capturedAt: number
  page: string
}

export type HandoffItemStatus = '待交接' | '补记中' | '已结清' | '失败'

export type HandoffItem = {
  /** 幂等键：同一发布里同一条登记重复提交也只落一笔体积统计。 */
  key: string
  registrationId: number
  registrationCode: string
  chunkName: string
  release: string
  downloadId: string
  roundId: string
  transferBytes: number
  decodedBytes: number
  status: HandoffItemStatus
  sizeEntryId?: number
  message?: string
}

export type HandoffRequested = {
  registrationId: number
  registrationCode: string
  chunkName: string
  release: string
}

export type HandoffBatchStatus = '办理中' | '部分完成' | '已结清'

export type HandoffBatch = {
  /** 申请编号，中断后接班人凭它继续这一笔办理。 */
  requestId: string
  release: string
  /** 本批登记固定在同一轮实际加载里领用响应。 */
  roundId: string | null
  /** 申请范围：哪怕中断前某条登记还没拿到回执，重开后也不会漏掉。 */
  requested: HandoffRequested[]
  createdAt: number
  updatedAt: number
  status: HandoffBatchStatus
  items: HandoffItem[]
}

const DOWNLOADS_KEY = 'chunk-station:browser-downloads'
const BATCHES_KEY = 'chunk-station:handoff-batches'

// localStorage 不可用时（例如纯逻辑测试环境）退到进程内存储，行为保持一致。
const memory = new Map<string, string>()

function readRaw(key: string): string | null {
  if (typeof window !== 'undefined' && window.localStorage) {
    return window.localStorage.getItem(key)
  }
  return memory.get(key) ?? null
}

function writeRaw(key: string, value: string): void {
  if (typeof window !== 'undefined' && window.localStorage) {
    window.localStorage.setItem(key, value)
    return
  }
  memory.set(key, value)
}

function readArray<T>(key: string): T[] {
  const raw = readRaw(key)
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? (parsed as T[]) : []
  } catch {
    return []
  }
}

function writeArray<T>(key: string, rows: T[]): void {
  writeRaw(key, JSON.stringify(rows))
}

export function listBrowserDownloads(): BrowserDownload[] {
  return readArray<BrowserDownload>(DOWNLOADS_KEY).slice()
}

export function saveBrowserDownloads(rows: BrowserDownload[]): void {
  writeArray(DOWNLOADS_KEY, rows)
}

/**
 * 同一下载标识重复采集时只合并、不换轮次：
 * 保住最初那一轮的归属，后来缓存命中读到 0 传输也不会把已有回执抹掉。
 */
export function recordBrowserDownload(download: BrowserDownload): BrowserDownload {
  const rows = listBrowserDownloads()
  const index = rows.findIndex((row) => row.id === download.id)
  if (index >= 0) {
    const current = rows[index]
    const merged: BrowserDownload = {
      ...current,
      release: download.release || current.release,
      chunkName: download.chunkName || current.chunkName,
      initiatorType: download.initiatorType || current.initiatorType,
      transferSize: download.transferSize > 0 ? download.transferSize : current.transferSize,
      encodedBodySize:
        download.transferSize > 0 ? download.encodedBodySize : current.encodedBodySize,
      decodedBodySize: Math.max(current.decodedBodySize, download.decodedBodySize),
      capturedAt: Math.min(current.capturedAt, download.capturedAt) || current.capturedAt,
    }
    rows[index] = merged
    saveBrowserDownloads(rows)
    return merged
  }
  rows.push(download)
  saveBrowserDownloads(rows)
  return download
}

export function clearBrowserDownloads(): void {
  writeArray(DOWNLOADS_KEY, [])
}

export function listHandoffBatches(): HandoffBatch[] {
  return readArray<HandoffBatch>(BATCHES_KEY).slice()
}

export function findHandoffBatch(requestId: string): HandoffBatch | undefined {
  const normalized = String(requestId ?? '').trim()
  if (!normalized) return undefined
  return listHandoffBatches().find((batch) => batch.requestId === normalized)
}

export function saveHandoffBatch(batch: HandoffBatch): HandoffBatch {
  const rows = listHandoffBatches()
  const index = rows.findIndex((row) => row.requestId === batch.requestId)
  const next = { ...batch, updatedAt: Date.now() }
  if (index >= 0) rows[index] = next
  else rows.push(next)
  writeArray(BATCHES_KEY, rows)
  return next
}

export function clearHandoffBatches(): void {
  writeArray(BATCHES_KEY, [])
}

export function handoffStorageKeys(): { downloads: string; batches: string } {
  return { downloads: DOWNLOADS_KEY, batches: BATCHES_KEY }
}
