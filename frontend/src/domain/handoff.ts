import type { BrowserDownload, HandoffBatch, HandoffItem } from '../data/handoff-store'
import type { EntryRow } from '../data/types'

/**
 * 浏览器分片交接的纯计算部分：
 * - 只认浏览器真正取得的响应，按「发布版本 + 分块名称」严格匹配；
 * - 同一轮实际加载的分块共用轮次标识，一批登记只在同一轮里挑选响应；
 * - 同一「下载标识」在年度/当期汇总里只计一次实际传输，但每条登记各自保留一行，
 *   两个办理仍可分别核对。
 */

export type HandoffSelection = {
  registrationId: number
  registrationCode: string
  chunkName: string
  release: string
  owner: string
  registrationStatus: string
}

export type HandoffCandidate = HandoffSelection & {
  download: BrowserDownload | null
  matchMessage?: string
}

export type VolumeAggregate = {
  /** 参与合计的登记条数（含共用同一下载的多条登记）。 */
  registrations: number
  /** 去重后实际用到的浏览器下载次数。 */
  downloads: number
  decodedBytes: number
  transferBytes: number
  savedBytes: number
  entryIds: number[]
  downloadIds: string[]
}

export type HandoffReadiness = {
  release: string
  ready: boolean
  state: '可直接领用' | '等待补记' | '无可领用'
  message: string
  openRequestIds: string[]
  settledRequestIds: string[]
  batches: { requestId: string; status: string; settled: number; pending: number; total: number }[]
  scope: VolumeAggregate
}

export type HandoffPlan = {
  release: string
  requestId: string
  items: HandoffItem[]
  warnings: string[]
}

function parseKb(value: string): number {
  const trimmed = String(value ?? '').trim().toLowerCase()
  const kbMatch = trimmed.match(/^([\d.]+)\s*kb?$/)
  if (kbMatch) return parseFloat(kbMatch[1])
  const mbMatch = trimmed.match(/^([\d.]+)\s*mb?$/)
  if (mbMatch) return parseFloat(mbMatch[1]) * 1024
  const num = Number(trimmed)
  return Number.isFinite(num) && num >= 0 ? num : 0
}

/** 把 URL、路径或登记里的分块名称归一成可比较的名字。 */
export function canonicalChunkName(value: string): string {
  let name = String(value ?? '').trim().split(/[?#]/)[0]
  const parts = name.split('/')
  name = parts[parts.length - 1] ?? ''
  try {
    name = decodeURIComponent(name)
  } catch {
    /* 保留原样 */
  }
  return name.toLowerCase().replace(/\.(js|mjs|css)$/, '')
}

/**
 * 分块名比对：除了同名，也认构建后追加的哈希后缀
 * （profile.js 与 profile-Ozp2hvNy.js 是同一个分块）。
 * 后缀必须带数字，避免把 settings 和 settings-chunk 这类真正的不同分块并在一起。
 */
export function chunkNamesMatch(left: string, right: string): boolean {
  const a = canonicalChunkName(left)
  const b = canonicalChunkName(right)
  if (!a || !b) return false
  if (a === b) return true
  const longer = a.length >= b.length ? a : b
  const shorter = a.length >= b.length ? b : a
  if (!longer.startsWith(`${shorter}-`)) return false
  const suffix = longer.slice(shorter.length + 1)
  return suffix.length >= 4 && suffix.length <= 20 && /[0-9]/.test(suffix) && /^[a-z0-9-]+$/.test(suffix)
}

/** 版本对比 / 交接登记里的发布版本，允许 v1.2.3 与 1.2.3 互认。 */
export function sameRelease(left: string, right: string): boolean {
  const strip = (value: string) => String(value ?? '').trim().toLowerCase().replace(/^v/, '')
  return strip(left) !== '' && strip(left) === strip(right)
}

export function inferReleaseFromUrl(url: string): string | null {
  const match = String(url ?? '').match(/(?:^|\/)([\d]+(?:\.[\d]+){1,2}(?:-[a-z0-9]+)?)(?:\/|$)/i) ??
    String(url ?? '').match(/[?&]release=([\d]+(?:\.[\d]+){1,2}(?:-[a-z0-9]+)?)/i)
  return match ? match[1] : null
}

function registrationOf(row: EntryRow): HandoffSelection {
  const named =
    String(row['浏览器分块名称'] ?? '').trim() ||
    String(row['分块名称'] ?? '').trim() ||
    String(row['分片编号'] ?? '').trim()
  return {
    registrationId: Number(row.id),
    registrationCode: String(row['登记编号'] ?? ''),
    chunkName: named,
    release: String(row['生效版本'] ?? ''),
    owner: String(row['负责人'] ?? ''),
    registrationStatus: String(row.status ?? ''),
  }
}

/** 只在指定轮次里找本发布、本分块的实际响应。 */
export function selectDownload(
  downloads: BrowserDownload[],
  selection: HandoffSelection,
  roundId?: string,
): HandoffCandidate {
  const chunkName = canonicalChunkName(selection.chunkName)
  if (!chunkName) {
    return { ...selection, download: null, matchMessage: '登记没有可匹配的分块名称' }
  }
  const byReleaseAndName = downloads.filter(
    (download) =>
      sameRelease(download.release, selection.release) &&
      chunkNamesMatch(download.chunkName, selection.chunkName),
  )
  if (byReleaseAndName.length === 0) {
    return {
      ...selection,
      download: null,
      matchMessage: `发布 ${selection.release} 没有浏览器实际取得「${selection.chunkName}」的响应`,
    }
  }
  const inRound = roundId
    ? byReleaseAndName.filter((download) => download.roundId === roundId)
    : byReleaseAndName
  if (roundId && inRound.length === 0) {
    return {
      ...selection,
      download: null,
      matchMessage: `本批次选定的轮次 ${roundId} 里没有「${selection.chunkName}」的实际响应`,
    }
  }
  const sorted = inRound.slice().sort((a, b) => b.capturedAt - a.capturedAt)
  return { ...selection, download: sorted[0] }
}

/**
 * 一批登记必须落在同一轮实际加载：挑能覆盖最多登记的那一轮；
 * 中断后重开时优先沿用原申请已经用过的轮次。
 */
export function chooseHandoffRound(
  downloads: BrowserDownload[],
  selections: HandoffSelection[],
  preferredRoundId?: string,
): string | null {
  const rounds = new Map<string, number>()
  // 按「能覆盖多少条登记」计分：同一分块被两条登记领用时，覆盖它的轮次得两分。
  for (const selection of selections) {
    if (!canonicalChunkName(selection.chunkName)) continue
    const selectionRounds = new Set<string>()
    for (const download of downloads) {
      if (!sameRelease(download.release, selection.release)) continue
      if (!chunkNamesMatch(download.chunkName, selection.chunkName)) continue
      if (selectionRounds.has(download.roundId)) continue
      selectionRounds.add(download.roundId)
      rounds.set(download.roundId, (rounds.get(download.roundId) ?? 0) + 1)
    }
  }
  if (rounds.size === 0) return null
  if (preferredRoundId && rounds.has(preferredRoundId)) return preferredRoundId
  let best: string | null = null
  let bestCount = -1
  for (const [roundId, count] of rounds) {
    if (count > bestCount) {
      best = roundId
      bestCount = count
      continue
    }
    if (count === bestCount && best !== null) {
      const latest = downloads
        .filter((download) => download.roundId === roundId)
        .reduce((max, download) => Math.max(max, download.capturedAt), 0)
      const current = downloads
        .filter((download) => download.roundId === best)
        .reduce((max, download) => Math.max(max, download.capturedAt), 0)
      if (latest > current) best = roundId
    }
  }
  return best
}

/** 交接前预览：本发布、本轮的哪些登记能领用，哪些只能等浏览器回执。 */
export function previewHandoff(
  selections: HandoffSelection[],
  downloads: BrowserDownload[],
  preferredRoundId?: string,
): { roundId: string | null; items: HandoffCandidate[] } {
  const roundId = chooseHandoffRound(downloads, selections, preferredRoundId)
  return {
    roundId,
    items: selections.map((selection) => selectDownload(downloads, selection, roundId ?? undefined)),
  }
}

/** 从异步分块登记里挑出本发布可交接的那几条，别的发布同名分块不在范围内。 */
export function registrationsForRelease(asyncRows: EntryRow[], release: string): HandoffSelection[] {
  return asyncRows
    .filter((row) => row.status !== '已撤回' && sameRelease(String(row['生效版本'] ?? ''), release))
    .map(registrationOf)
}

/** 本次申请真正要落库的条目：同一登记 + 下载 + 发布只生成一条。 */
export function planHandoff(
  release: string,
  requestId: string,
  candidates: HandoffCandidate[],
  previous: HandoffBatch | null = null,
): HandoffPlan {
  const warnings: string[] = []
  const items: HandoffItem[] = []
  const priorByRegistration = new Map<number, HandoffItem>()
  if (previous) {
    // 中断前已经入账 / 已经有回执的条目一律先保留，重开后不会因为范围重算被吞掉。
    // 一条登记只认一条已办条目：A 已入账时不会再给它配第二个下载。
    for (const item of previous.items) {
      items.push(item)
      if (!priorByRegistration.has(item.registrationId)) priorByRegistration.set(item.registrationId, item)
    }
  }
  const planned = new Set(items.map((item) => `${item.registrationId}|${item.downloadId}`))

  for (const candidate of candidates) {
    const prior = priorByRegistration.get(candidate.registrationId)
    if (prior) {
      // 已有回执的登记沿用原条目：不重复入账，也不重新覆盖下载标识。
      continue
    }
    if (candidate.download === null) {
      if (candidate.matchMessage) warnings.push(`登记 ${candidate.registrationCode}：${candidate.matchMessage}`)
      continue
    }
    const key = `${release}|${candidate.registrationId}|${candidate.download.id}`
    const pairKey = `${candidate.registrationId}|${candidate.download.id}`
    if (planned.has(pairKey)) continue
    planned.add(pairKey)
    items.push({
      key,
      registrationId: candidate.registrationId,
      registrationCode: candidate.registrationCode,
      chunkName: candidate.chunkName,
      release: candidate.release,
      downloadId: candidate.download.id,
      roundId: candidate.download.roundId,
      transferBytes: Math.max(0, candidate.download.transferSize),
      decodedBytes: Math.max(0, candidate.download.decodedBodySize),
      status: '待交接',
    })
  }
  return { release, requestId, items, warnings }
}

/** 浏览器实际拿到的字节，换算成体积统计的「压缩前/压缩后」文本（小文件也保留小数）。 */
export function itemVolumeText(item: HandoffItem): { before: string; after: string } {
  const decoded = Math.max(0, item.decodedBytes)
  const transfer = Math.max(0, Math.min(item.transferBytes, decoded))
  const toKb = (bytes: number) => {
    if (bytes <= 0) return '0KB'
    const kb = bytes / 1024
    if (kb >= 100) return `${Math.round(kb)}KB`
    if (kb >= 10) return `${kb.toFixed(1)}KB`
    return `${kb.toFixed(2)}KB`
  }
  return { before: toKb(decoded), after: toKb(transfer) }
}

/** 当期收益：只按去重后的实际传输算，同一下载不会被两条登记重复计入。 */
export function periodOutputText(scope: VolumeAggregate): string {
  const savedKb = scope.savedBytes / 1024
  if (savedKb <= 0) return '0KB'
  const text = savedKb >= 100 ? savedKb.toFixed(0) : savedKb >= 1 ? savedKb.toFixed(1) : savedKb.toFixed(2)
  return `-${text}KB`
}

/** 年度/当期汇总：同一下载标识只算一次实际传输，登记条数照常保留。 */
export function aggregateVolume(items: HandoffItem[]): VolumeAggregate {
  const settled = items.filter((item) => item.status === '已结清')
  const seenDownloads = new Set<string>()
  const seenRegistrations = new Set<string>()
  const entryIds: number[] = []
  let registrations = 0
  let decodedBytes = 0
  let transferBytes = 0
  for (const item of settled) {
    // 同一条登记在两笔申请里各有一条已结清条目时，只算一条登记；
    // 传输仍按下载标识去重，两个办理各自保留自己的体积统计行。
    const registrationKey = `${item.release}|${item.registrationCode}`
    if (!seenRegistrations.has(registrationKey)) {
      seenRegistrations.add(registrationKey)
      registrations++
      if (item.sizeEntryId !== undefined) entryIds.push(item.sizeEntryId)
    }
    if (seenDownloads.has(item.downloadId)) continue
    seenDownloads.add(item.downloadId)
    decodedBytes += Math.max(0, item.decodedBytes)
    transferBytes += Math.max(0, item.transferBytes)
  }
  return {
    registrations,
    downloads: seenDownloads.size,
    decodedBytes,
    transferBytes,
    savedBytes: Math.max(decodedBytes - transferBytes, 0),
    entryIds,
    downloadIds: [...seenDownloads],
  }
}

/**
 * 版本对比读当期输出用：查清本发布是已结清可直接领用，还是还有补记没办完。
 * 别的发布的同名分块不在这个范围内。
 */
export function readHandoffScope(
  release: string,
  batches: HandoffBatch[],
  registrationCodes: string[] = [],
  settledRegistrations: string[] = [],
): HandoffReadiness {
  // 登记只要在体积统计里已有本发布的入账行，就视为已结清：
  // 哪怕它挂在另一笔申请、原申请的回执没来得及写回，也不会让当期输出一直等下去。
  const settledSet = new Set(settledRegistrations)
  const related = batches.filter((batch) => {
    if (sameRelease(batch.release, release)) return true
    return batch.items.some(
      (item) =>
        sameRelease(item.release, release) ||
        registrationCodes.includes(item.registrationCode),
    )
  })
  const settledRequestIds: string[] = []
  const openRequestIds: string[] = []
  const scopeItems: HandoffItem[] = []
  const isSettledItem = (item: HandoffItem) => item.status === '已结清' || settledSet.has(item.registrationCode)
  const summary = related.map((batch) => {
    const settled = batch.items.filter((item) => isSettledItem(item)).length
    const pending = batch.items.filter(
      (item) => !isSettledItem(item) && (item.status === '待交接' || item.status === '补记中'),
    ).length
    const failed = batch.items.filter((item) => !isSettledItem(item) && item.status === '失败').length
    // 中断前的登记还留在 requested 里就算没办完，不会因为 items 里暂时没有回执而漏记。
    const notReceived = batch.requested.filter(
      (requested) =>
        !settledSet.has(requested.registrationCode) &&
        !batch.items.some((item) => item.registrationId === requested.registrationId && item.status === '已结清'),
    ).length
    const open = pending > 0 || failed > 0 || notReceived > 0 || batch.items.length === 0
    if (open) openRequestIds.push(batch.requestId)
    else settledRequestIds.push(batch.requestId)
    scopeItems.push(
      ...batch.items
        .filter((item) => sameRelease(item.release, release))
        .map((item) => (isSettledItem(item) && item.status !== '已结清' ? { ...item, status: '已结清' as const } : item)),
    )
    return {
      requestId: batch.requestId,
      status: batch.status,
      settled,
      pending: pending + failed + notReceived,
      total: Math.max(batch.items.length, batch.requested.length),
    }
  })
  const scope = aggregateVolume(scopeItems)
  let state: HandoffReadiness['state'] = '无可领用'
  if (openRequestIds.length > 0) state = '等待补记'
  else if (settledRequestIds.length > 0) state = '可直接领用'
  const message =
    state === '等待补记'
      ? `发布 ${release} 还有 ${openRequestIds.length} 笔交接未办完，当期输出等待补记，不得重复领用已结清部分`
      : state === '可直接领用'
        ? `发布 ${release} 的 ${settledRequestIds.length} 笔交接已结清，可直接领用已结清范围`
        : `发布 ${release} 还没有浏览器交接记录`
  return {
    release,
    ready: state === '可直接领用',
    state,
    message,
    openRequestIds,
    settledRequestIds,
    batches: summary,
    scope,
  }
}

/**
 * 体积统计行按「发布 + 下载标识」去重一次实际传输；
 * 没有浏览器标识的历史行仍逐行计入，不会被误吞。
 */
export function aggregateSizeRows(rows: EntryRow[]): VolumeAggregate {
  const seenDownloads = new Set<string>()
  let registrations = 0
  let decodedBytes = 0
  let transferBytes = 0
  const entryIds: number[] = []
  for (const row of rows) {
    if (String(row.status ?? '') !== '已确认') continue
    const before = parseKb(String(row['压缩前'] ?? ''))
    const after = parseKb(String(row['压缩后'] ?? ''))
    if (before <= 0 && after <= 0) continue
    registrations++
    entryIds.push(Number(row.id))
    const downloadId = String(row['浏览器下载标识'] ?? '').trim()
    if (downloadId) {
      if (seenDownloads.has(downloadId)) continue
      seenDownloads.add(downloadId)
    }
    decodedBytes += before * 1024
    transferBytes += after * 1024
  }
  return {
    registrations,
    downloads: seenDownloads.size,
    decodedBytes,
    transferBytes,
    savedBytes: Math.max(decodedBytes - transferBytes, 0),
    entryIds,
    downloadIds: [...seenDownloads],
  }
}

/** 从体积统计行里找回交接申请编号。 */
export function handoffRequestOf(row: EntryRow): string {
  return String(row['交接申请编号'] ?? '').trim()
}
