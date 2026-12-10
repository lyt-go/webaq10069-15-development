import { collectBrowserDownloads, createRoundId } from '@/api/browser-downloads'
import { listRows, saveRows } from '@/data/local-store'
import {
  findHandoffBatch,
  listBrowserDownloads,
  listHandoffBatches,
  recordBrowserDownload,
  saveHandoffBatch,
  type BrowserDownload,
  type HandoffBatch,
  type HandoffItem,
  type HandoffRequested,
} from '@/data/handoff-store'
import type { ActionResult, EntryRow } from '@/data/types'
import {
  aggregateSizeRows,
  canonicalChunkName,
  itemVolumeText,
  periodOutputText,
  planHandoff,
  previewHandoff,
  readHandoffScope,
  registrationsForRelease,
  sameRelease,
  type HandoffReadiness,
  type HandoffSelection,
  type VolumeAggregate,
} from '@/domain/handoff'

/** 采集浏览器当前已经取得的分块响应并落盘；不额外发起任何请求。 */
export function captureCurrentBrowserDownloads(options: {
  release: string
  chunkNames?: string[]
  roundId?: string
}): { roundId: string; captured: BrowserDownload[]; available: BrowserDownload[] } {
  const roundId = options.roundId?.trim() || createRoundId()
  const release = options.release.trim()
  const captured = collectBrowserDownloads({
    release,
    chunkNames: options.chunkNames,
    roundId,
  })
  for (const download of captured) recordBrowserDownload(download)
  return { roundId, captured, available: availableDownloads(release) }
}

/** 已采集到、属于本发布的浏览器实际响应。 */
export function availableDownloads(release?: string): BrowserDownload[] {
  const rows = listBrowserDownloads()
  if (!release) return rows
  return rows.filter((row) => sameRelease(row.release, release))
}

/** 兼容其他页面（例如现场路线图册）直接上报的实际响应。 */
export function reportBrowserDownloads(downloads: BrowserDownload[]): number {
  let count = 0
  for (const download of downloads) {
    if (!download?.id || !download.chunkName) continue
    recordBrowserDownload(download)
    count++
  }
  return count
}

/** 已经入过账的登记不再进入新一批：同一发布下一轮只补还没交接的登记。 */
function alreadyHandedOff(selection: HandoffSelection): boolean {
  return listRows('size').some(
    (row) =>
      String(row['交接来源登记'] ?? '') === selection.registrationCode &&
      sameRelease(String(row['生效版本'] ?? ''), selection.release),
  )
}

function selectionsForRelease(
  release: string,
  registrationIds?: number[],
  includeSettled = false,
): HandoffSelection[] {
  const asyncRows = listRows('async_chunk')
  const ids = registrationIds?.map((id) => Number(id)).filter((id) => Number.isFinite(id)) ?? []
  const confirmed = asyncRows.filter((row) => row.status === '已确认')
  const pick = (rows: EntryRow[]) => {
    const found = registrationsForRelease(rows, release).filter(
      (item) => ids.length === 0 || ids.includes(item.registrationId),
    )
    return includeSettled ? found : found.filter((item) => !alreadyHandedOff(item))
  }
  const narrowed = pick(confirmed)
  // 已确认集合为空时退回本发布全部未撤回登记，避免先把登记确认完才能交接的死结。
  if (narrowed.length > 0) return narrowed
  return pick(asyncRows)
}

export type HandoffSubmitResult = ActionResult & {
  requestId: string
  batch?: HandoffBatch
  warnings: string[]
  processed: number
  pending: number
  failed: number
}

function batchStatusOf(batch: HandoffBatch): HandoffBatch['status'] {
  const pending = batch.items.filter((item) => item.status === '待交接' || item.status === '补记中')
  const failed = batch.items.filter((item) => item.status === '失败')
  const missingRequested = batch.requested.filter(
    (requested) => !batch.items.some((item) => item.registrationId === requested.registrationId),
  )
  if (batch.items.length === 0) return '办理中'
  if (pending.length > 0 || failed.length > 0 || missingRequested.length > 0) return '部分完成'
  return '已结清'
}

function syncBatch(batch: HandoffBatch): HandoffBatch {
  const next: HandoffBatch = {
    ...batch,
    status: batchStatusOf(batch),
    updatedAt: Date.now(),
  }
  saveHandoffBatch(next)
  return next
}

/** 原申请的范围必须保留：中断前还没回执的登记，重开后不能被范围重算吞掉。 */
function requestedOf(batch: HandoffBatch): HandoffRequested[] {
  return batch.requested.slice()
}

/**
 * 建立（或恢复）一笔交接申请：固定本申请的发布与轮次，生成待办条目。
 * 不直接写体积统计，真正的入账交给 processHandoffBatch。
 */
export function beginHandoffBatch(params: {
  release: string
  requestId?: string
  registrationIds?: number[]
  roundId?: string
}): HandoffSubmitResult {
  const release = String(params.release ?? '').trim()
  if (!release) return { ok: false, message: '交接必须指定发布版本', requestId: '', warnings: [], processed: 0, pending: 0, failed: 0 }
  const requestId = params.requestId?.trim() || `HOFF-${release}-${Date.now().toString(36)}`
  const previous = findHandoffBatch(requestId) ?? null
  const selections = previous ? requestedOf(previous).map((requested) => ({
    registrationId: requested.registrationId,
    registrationCode: requested.registrationCode,
    chunkName: requested.chunkName,
    release: requested.release,
    owner: '',
    registrationStatus: '',
  })) : selectionsForRelease(release, params.registrationIds)
  if (selections.length === 0) {
    return { ok: false, message: `发布 ${release} 没有可交接的已确认分块登记`, requestId, warnings: [], processed: 0, pending: 0, failed: 0 }
  }
  const downloads = listBrowserDownloads()
  const preview = previewHandoff(selections, downloads, previous?.roundId ?? params.roundId)
  const plan = planHandoff(release, requestId, preview.items, previous)
  const requested: HandoffRequested[] = selections.map((selection) => ({
    registrationId: selection.registrationId,
    registrationCode: selection.registrationCode,
    chunkName: selection.chunkName,
    release: selection.release,
  }))
  const batch: HandoffBatch = {
    requestId,
    release,
    roundId: preview.roundId,
    requested,
    createdAt: previous?.createdAt ?? Date.now(),
    updatedAt: Date.now(),
    status: '办理中',
    items: plan.items,
  }
  const saved = syncBatch(batch)
  const missingReceipt = requested.filter(
    (entry) => !saved.items.some((item) => item.registrationId === entry.registrationId),
  ).length
  const pending = saved.items.filter((item) => item.status !== '已结清').length + missingReceipt
  return {
    ok: true,
    message: `交接申请 ${requestId} 已建立：${saved.items.length} 条，待办理 ${pending} 条`,
    requestId,
    batch: saved,
    warnings: plan.warnings,
    processed: 0,
    pending,
    failed: 0,
  }
}

function nextSizeCode(rows: EntryRow[]): string {
  let max = 0
  for (const row of rows) {
    for (const value of [row['分片编号'], row['登记编号']]) {
      const match = String(value ?? '').match(/SIZE-(\d{4})/)
      if (match) max = Math.max(max, Number(match[1]))
    }
  }
  return `SIZE-${String(max + 1).padStart(4, '0')}`
}

// 同一发布、同一条登记、同一次实际下载无论来自哪笔申请都只落一行；
export function existingSizeRow(item: HandoffItem): EntryRow | undefined {
  // 中断后重开、甚至换了申请编号再次提交，都只会补回执，不会多记一份传输。
  return listRows('size').find(
    (row) =>
      String(row['浏览器下载标识'] ?? '') === item.downloadId &&
      String(row['交接来源登记'] ?? '') === item.registrationCode &&
      sameRelease(String(row['生效版本'] ?? ''), item.release),
  )
}

/** 单条入账：先查重，再写体积统计，最后才把回执记到申请上。 */
export function processHandoffItem(requestId: string, itemKey: string): ActionResult & { entryId?: number } {
  const batch = findHandoffBatch(requestId)
  if (!batch) return { ok: false, message: `没有找到交接申请 ${requestId}` }
  const index = batch.items.findIndex((item) => item.key === itemKey)
  if (index < 0) return { ok: false, message: '本申请没有这条待办' }
  const item = batch.items[index]
  if (item.status === '已结清' && item.sizeEntryId !== undefined) {
    return { ok: true, message: `登记 ${item.registrationCode} 已结清，不重复入账`, entryId: item.sizeEntryId }
  }
  const existing = existingSizeRow(item)
  if (existing) {
    // 上一次已经写好体积统计但没来得及回执（或别的申请已经入过账），这里只补回执。
    const updated: HandoffItem = { ...item, status: '已结清', sizeEntryId: Number(existing.id), message: '沿用已入账记录' }
    const items = batch.items.slice()
    items[index] = updated
    syncBatch({ ...batch, items })
    return { ok: true, message: `登记 ${item.registrationCode} 沿用已入账记录`, entryId: Number(existing.id) }
  }
  const volume = itemVolumeText(item)
  const sizeRows = listRows('size')
  const registration = listRows('async_chunk').find(
    (row) => String(row['登记编号'] ?? '') === item.registrationCode,
  )
  const owner = String(registration?.['负责人'] ?? '')
  const code = nextSizeCode(sizeRows)
  const metaFields: EntryRow = {
    id: Math.max(0, ...sizeRows.map((row) => Number(row.id) || 0)) + 1,
    status: '已确认',
    pending: false,
    abnormal: false,
    '分片编号': code,
    '压缩前': volume.before,
    '压缩后': volume.after,
    '登记编号': code,
    '负责人': owner,
    '生效版本': item.release,
    '附注': `由交接申请 ${requestId} 从浏览器实际下载入账（${item.chunkName}，来源登记 ${item.registrationCode}）`,
    '浏览器下载标识': item.downloadId,
    '浏览器分块名称': item.chunkName,
    '交接轮次': item.roundId,
    '交接申请编号': requestId,
    '交接来源登记': item.registrationCode,
    '交接状态': '已结清',
  }
  saveRows('size', [...sizeRows, metaFields])
  const updated: HandoffItem = { ...item, status: '已结清', sizeEntryId: metaFields.id, message: '已入账' }
  const items = batch.items.slice()
  items[index] = updated
  syncBatch({ ...batch, items })
  return { ok: true, message: `登记 ${item.registrationCode} 已入账到体积统计 ${code}`, entryId: metaFields.id }
}

/**
 * 把这笔申请里所有待办办完。重复调用是安全的：
 * 已结清的不再写第二笔，中断前已写好体积统计的只补回执。
 */
export function processHandoffBatch(requestId: string): HandoffSubmitResult {
  const batch = findHandoffBatch(requestId)
  if (!batch) return { ok: false, message: `没有找到交接申请 ${requestId}`, requestId, warnings: [], processed: 0, pending: 0, failed: 0 }
  let processed = 0
  let failed = 0
  const warnings: string[] = []
  const pendingItems = batch.items.filter((item) => item.status !== '已结清')
  for (const item of pendingItems) {
    const result = processHandoffItem(requestId, item.key)
    if (result.ok) processed++
    else {
      failed++
      warnings.push(`登记 ${item.registrationCode}：${result.message}`)
      const current = findHandoffBatch(requestId)
      if (current) {
        const items = current.items.map((entry) =>
          entry.key === item.key ? { ...entry, status: '失败' as const, message: result.message } : entry,
        )
        syncBatch({ ...current, items })
      }
    }
  }
  const saved = syncBatch(findHandoffBatch(requestId) ?? batch)
  const merged = warnings.length > 0 ? warnings : undefined
  const missingReceipt = saved.requested.filter(
    (requested) => !saved.items.some((item) => item.registrationId === requested.registrationId),
  ).length
  const nowPending = saved.items.filter((item) => item.status !== '已结清').length + missingReceipt
  return {
    ok: failed === 0 && nowPending === 0,
    message:
      nowPending === 0
        ? `交接申请 ${requestId} 已结清：${saved.items.length} 条登记，实际下载 ${new Set(saved.items.map((item) => item.downloadId)).size} 次`
        : `交接申请 ${requestId} 已处理 ${processed} 条，仍有 ${nowPending} 条等待浏览器回执`,
    requestId,
    batch: saved,
    warnings: merged ?? [],
    processed,
    pending: nowPending,
    failed,
  }
}

/** 建立并立即办理；接班人重开后用同一 requestId 再调即可补记。 */
export function submitHandoffRequest(params: {
  release: string
  requestId?: string
  registrationIds?: number[]
  roundId?: string
}): HandoffSubmitResult {
  const begun = beginHandoffBatch(params)
  if (!begun.ok || !begun.requestId) return begun
  const processed = processHandoffBatch(begun.requestId)
  return { ...processed, warnings: [...begun.warnings, ...processed.warnings] }
}

export function handoffBatch(requestId: string): HandoffBatch | undefined {
  return findHandoffBatch(requestId)
}

export function listHandoffRequests(release?: string): HandoffBatch[] {
  const batches = listHandoffBatches()
  return release ? batches.filter((batch) => sameRelease(batch.release, release)) : batches
}

/** 体重统计里已经有本发布入账行的来源登记。 */
function settledRegistrationCodes(release: string): string[] {
  const codes = listRows('size')
    .filter(
      (row) =>
        String(row['交接来源登记'] ?? '').trim() !== '' &&
        sameRelease(String(row['生效版本'] ?? ''), release),
    )
    .map((row) => String(row['交接来源登记'] ?? '').trim())
  return [...new Set(codes)]
}

/** 版本对比用：这笔发布是可直接领用已结清范围，还是还要等待补记。 */
export function handoffReadiness(release: string): HandoffReadiness {
  return readHandoffScope(release, listHandoffBatches(), [], settledRegistrationCodes(release))
}

/** 年度体积：按下载标识去重，同一次实际下载只计一份传输。 */
export function annualVolumeSummary(release?: string): VolumeAggregate {
  const rows = listRows('size')
  const scoped = release ? rows.filter((row) => sameRelease(String(row['生效版本'] ?? ''), release)) : rows
  return aggregateSizeRows(scoped)
}

export type PeriodComparisonResult = ActionResult & {
  readiness: HandoffReadiness
  delta: string
  entryId?: number
}

/**
 * 版本对比里实际生成一次当期收益。
 * 还有补记没办完时不写入任何对比记录；别的发布的同名分块也不在本期范围里。
 */
export function generatePeriodComparison(params: {
  release: string
  baselineVersion?: string
  compareVersion?: string
  owner?: string
}): PeriodComparisonResult {
  const release = String(params.release ?? '').trim()
  const readiness = handoffReadiness(release)
  if (readiness.state === '等待补记') {
    return {
      ok: false,
      message: readiness.message,
      readiness,
      delta: '0KB',
    }
  }
  if (readiness.state === '无可领用') {
    return {
      ok: false,
      message: readiness.message,
      readiness,
      delta: '0KB',
    }
  }
  const delta = periodOutputText(readiness.scope)
  const compareRows = listRows('compare2')
  // 同一发布只保留一份当期收益：重复调用就地把原记录更新成最新已结清范围，
  // 既不会追加第二份字节，也不会让已经入账的登记在输出里再计一次传输。
  const existing = compareRows.find(
    (row) =>
      sameRelease(String(row['生效版本'] ?? ''), release) &&
      String(row['数据来源'] ?? '') === '浏览器实际下载',
  )
  if (existing) {
    const updated: EntryRow = {
      ...existing,
      '体积差异': delta,
      '基准版本': params.baselineVersion?.trim() || String(existing['基准版本'] ?? release),
      '对比版本': params.compareVersion?.trim() || String(existing['对比版本'] ?? `${release}-period`),
      '交接申请编号': readiness.settledRequestIds.join(','),
      '交接登记条数': readiness.scope.registrations,
      '实际下载次数': readiness.scope.downloads,
      '附注': `当期收益由交接申请 ${readiness.settledRequestIds.join('、')} 的实际下载生成，${readiness.scope.registrations} 条登记、${readiness.scope.downloads} 次实际下载`,
    }
    saveRows('compare2', compareRows.map((row) => (row.id === existing.id ? updated : row)))
    return {
      ok: true,
      message: `发布 ${release} 的当期收益沿用 ${String(existing['登记编号'] ?? '')} 并更新为 ${delta}`,
      readiness,
      delta,
      entryId: Number(existing.id),
    }
  }
  let max = 0
  for (const row of compareRows) {
    const match = String(row['登记编号'] ?? '').match(/COMP-(\d{4})/)
    if (match) max = Math.max(max, Number(match[1]))
  }
  const code = `COMP-${String(max + 1).padStart(4, '0')}`
  const baseline = params.baselineVersion?.trim() || release
  const compare = params.compareVersion?.trim() || `${release}-period`
  const entry: EntryRow = {
    id: Math.max(0, ...compareRows.map((row) => Number(row.id) || 0)) + 1,
    status: '已确认',
    pending: false,
    abnormal: false,
    '基准版本': baseline,
    '对比版本': compare,
    '体积差异': delta,
    '登记编号': code,
    '负责人': params.owner?.trim() || '统计人',
    '生效版本': release,
    '附注': `当期收益由交接申请 ${readiness.settledRequestIds.join('、')} 的实际下载生成，${readiness.scope.registrations} 条登记、${readiness.scope.downloads} 次实际下载`,
    '交接申请编号': readiness.settledRequestIds.join(','),
    '交接登记条数': readiness.scope.registrations,
    '实际下载次数': readiness.scope.downloads,
    '数据来源': '浏览器实际下载',
  }
  saveRows('compare2', [...compareRows, entry])
  return {
    ok: true,
    message: `发布 ${release} 已生成当期收益 ${delta}，实际下载 ${readiness.scope.downloads} 次`,
    readiness,
    delta,
    entryId: entry.id,
  }
}

/** 交接面板用的登记候选：只列本发布的已确认分块。 */
export function handoffCandidates(release: string, includeSettled = false): HandoffSelection[] {
  return selectionsForRelease(release, undefined, includeSettled)
}

/** 采集回执的分块名称归一，供 UI 对照展示。 */
export function normalizedChunkName(value: string): string {
  return canonicalChunkName(value)
}
