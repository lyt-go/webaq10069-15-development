import { MODULE_BY_KEY } from '@/data/modules'
import { allRows, listRows, resetRows, saveRows } from '@/data/local-store'
import type { ActionResult, EntryRow, ModuleMeta, OverviewResult, PageResult } from '@/data/types'
import { domainFor } from '@/domain'
import { periodOutputText, readHandoffScope } from '@/domain/handoff'
import { listHandoffBatches } from '@/data/handoff-store'

// 会写进数据的「往回走」动作：命中就把这条记录标成异常态，看板上能一眼看出来。
const NEGATIVE_ACTIONS = ['撤回', '撤销', '作废', '拒绝', '驳回', '停用', '忽略', '下线', '回滚']

export function moduleMeta(key: string): ModuleMeta {
  const meta = MODULE_BY_KEY.get(key)
  if (!meta) {
    throw new Error(`没有登记名为 ${key} 的业务模块`)
  }
  return meta
}

export function filterRows(rows: EntryRow[], filters: Record<string, string>): EntryRow[] {
  const pairs = Object.entries(filters).filter(([, value]) => value.trim() !== '')
  if (pairs.length === 0) {
    return rows
  }
  return rows.filter((row) =>
    pairs.every(([field, value]) => String(row[field] ?? '').includes(value.trim())),
  )
}

export function listEntries(key: string, filters: Record<string, string> = {}): PageResult {
  const matched = filterRows(listRows(key), filters)
  return { items: matched, total: matched.length, page: 1, size: matched.length }
}

export function createEntry(key: string, values: Record<string, string>): ActionResult {
  const meta = moduleMeta(key)
  const missing = domainFor(key).validate(values)
  if (missing.length) {
    return { ok: false, message: `缺少必填字段：${missing.join('、')}` }
  }
  const rows = listRows(key)
  const id = Math.max(0, ...rows.map((row) => Number(row.id) || 0)) + 1
  const entry: EntryRow = {
    id,
    ...Object.fromEntries(meta.fields.map((field) => [field, values[field]?.trim() ?? ''])),
    status: meta.statuses[0],
    pending: true,
    abnormal: false,
  }
  saveRows(key, [...rows, entry])
  return { ok: true, message: `${meta.entity}已登记` }
}

export function runAction(key: string, id: number, action: string): ActionResult {
  const meta = moduleMeta(key)
  const target = domainFor(key).actionTarget(action)
  if (!target) {
    return { ok: false, message: `${meta.entity}没有登记「${action}」这个动作` }
  }
  const rows = listRows(key)
  const index = rows.findIndex((row) => Number(row.id) === id)
  if (index < 0) {
    return { ok: false, message: `没有找到编号为 ${id} 的${meta.entity}` }
  }
  const hold = meta.hold
  if (hold && action === hold.action) {
    const link = rows[index][hold.match_field]
    if (!link || listRows(hold.source).some(row => row[hold.match_field] === link && row.status === hold.source_status)) {
      return { ok: false, message: hold.message }
    }
  }
  const lastStatus = meta.statuses[meta.statuses.length - 1]
  const updated: EntryRow = {
    ...rows[index],
    status: target,
    pending: target !== lastStatus && target !== '已确认',
    abnormal: NEGATIVE_ACTIONS.some((verb) => action.startsWith(verb)),
  }
  // 版本对比生成当期收益时，只领用已结清的浏览器实际下载；还有补记就先等这笔办完。
  if (key === 'compare2' && action === '生成对比') {
    const release = String(rows[index]['生效版本'] ?? '').trim()
    const settled = listRows('size')
      .filter((row) => String(row['交接来源登记'] ?? '').trim() !== '' && String(row['生效版本'] ?? '') === release)
      .map((row) => String(row['交接来源登记'] ?? '').trim())
    const scope = readHandoffScope(release, listHandoffBatches(), [], [...new Set(settled)])
    if (scope.state === '等待补记') {
      return { ok: false, message: scope.message }
    }
    if (scope.state === '可直接领用') {
      updated['体积差异'] = periodOutputText(scope.scope)
      updated['数据来源'] = '浏览器实际下载'
      updated['交接申请编号'] = scope.settledRequestIds.join(',')
      updated['交接登记条数'] = scope.scope.registrations
      updated['实际下载次数'] = scope.scope.downloads
    }
  }
  const next = [...rows]
  next[index] = updated
  saveRows(key, next)
  return { ok: true, message: `${meta.entity}已${action}，当前状态「${target}」` }
}

export function resetModule(key: string): PageResult {
  resetRows(key)
  return listEntries(key)
}

function csvCell(value: unknown): string {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=+@-]/.test(text)) text = `'${text}`
  return `"${text.replace(/"/g, '""')}"`
}

export function exportEntries(
  key: string,
  filters: Record<string, string> = {},
): { filename: string; content: string } {
  const meta = moduleMeta(key)
  const header = ['id', ...meta.fields, 'status']
  const lines = [header.map(csvCell).join(',')]
  for (const row of filterRows(listRows(key), filters)) {
    lines.push([row.id, ...meta.fields.map((field) => row[field] ?? ''), row.status].map(csvCell).join(','))
  }
  return { filename: `${meta.key}.csv`, content: `\uFEFF${lines.join('\n')}` }
}

export function downloadEntries(key: string, filters: Record<string, string> = {}): void {
  const { filename, content } = exportEntries(key, filters)
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

export function loadOverview(): OverviewResult {
  const rows = allRows()
  const modules = [...MODULE_BY_KEY.values()].map((meta) => {
    const entries = rows[meta.key] ?? []
    return {
      name: meta.name,
      created: entries.length,
      pending: entries.filter((row) => row.pending).length,
      abnormal: entries.filter((row) => row.abnormal).length,
    }
  })
  const cards = [
    { label: '业务模块', value: modules.length },
    { label: '登记总量', value: modules.reduce((sum, item) => sum + item.created, 0) },
    { label: '待处理', value: modules.reduce((sum, item) => sum + item.pending, 0) },
    { label: '异常量', value: modules.reduce((sum, item) => sum + item.abnormal, 0) },
  ]
  return { cards, modules }
}

// ===== JSON 导出与导入 =====

export function exportAllToJSON(): string {
  const rows = allRows()
  const exportData: Record<string, unknown[]> = {}
  for (const [key, entries] of Object.entries(rows)) {
    exportData[key] = entries
  }
  return JSON.stringify(exportData, null, 2)
}

export function downloadAllJSON(): void {
  const content = exportAllToJSON()
  const blob = new Blob([content], { type: 'application/json;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = 'chunk-station-export.json'
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

export type ImportResult = { ok: boolean; message: string; imported: number; skipped: number }

export function importFromJSON(jsonString: string, overwrite = false): ImportResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonString)
  } catch {
    return { ok: false, message: 'JSON 解析失败，请检查格式', imported: 0, skipped: 0 }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, message: 'JSON 格式不符合预期', imported: 0, skipped: 0 }
  }
  const data = parsed as Record<string, unknown[]>
  let imported = 0
  let skipped = 0
  for (const [key, entries] of Object.entries(data)) {
    if (!MODULE_BY_KEY.has(key)) {
      skipped += (entries as unknown[]).length
      continue
    }
    if (!Array.isArray(entries)) {
      skipped += 1
      continue
    }
    const existing = overwrite ? [] : listRows(key)
    const validEntries: EntryRow[] = []
    for (const entry of entries) {
      if (entry && typeof entry === 'object' && 'id' in entry) {
        validEntries.push(entry as EntryRow)
        imported++
      } else {
        skipped++
      }
    }
    saveRows(key, overwrite ? validEntries : [...existing, ...validEntries])
  }
  return { ok: true, message: `导入成功：${imported}条记录，跳过${skipped}条`, imported, skipped }
}

// ===== 跨模块操作 =====

// 确认"异步分块"后提示该登记能否从浏览器实际下载交接进体积统计。
// 这里不再用「SIZE-CHUNK-<名称>」这类估算编号去匹配体积统计：
// 体积统计只认浏览器真正取得的分片响应，交接入口在体积统计页。
export function confirmAsyncChunkAndUpdateSize(chunkId: number): ActionResult {
  const actionResult = runAction('async_chunk', chunkId, '确认分块')
  if (!actionResult.ok) return actionResult
  const chunk = listRows('async_chunk').find(r => Number(r.id) === chunkId)
  if (!chunk) return { ok: false, message: '未找到对应异步分块' }
  const chunkName = String(chunk['分块名称'] ?? '')
  const release = String(chunk['生效版本'] ?? '')
  const sizeRows = listRows('size')
  const handed = sizeRows.some(
    r => String(r['浏览器分块名称'] ?? '') === chunkName && String(r['生效版本'] ?? '') === release,
  )
  if (handed) {
    return { ok: true, message: `异步分块已确认，${release} 的 ${chunkName} 已有浏览器实际下载入账` }
  }
  return {
    ok: true,
    message: `异步分块已确认；${release} 的 ${chunkName} 还没有浏览器实际下载回执，请到体积统计页交接`,
  }
}

// 批量确认指定模块所有待确认记录
export function batchConfirm(key: string): { processed: number; failed: number; errors: string[] } {
  const rows = listRows(key).filter(r => r.status === '待确认')
  let processed = 0
  let failed = 0
  const errors: string[] = []
  for (const row of rows) {
    const result = runAction(key, Number(row.id), '提交确认')
    if (result.ok) processed++
    else { failed++; errors.push(`ID ${row.id}: ${result.message}`) }
  }
  return { processed, failed, errors }
}

// 批量撤回指定模块所有已确认记录
export function batchRollback(key: string): { processed: number; failed: number; errors: string[] } {
  const rows = listRows(key).filter(r => r.status === '已确认')
  let processed = 0
  let failed = 0
  const errors: string[] = []
  for (const row of rows) {
    const result = runAction(key, Number(row.id), '撤回记录')
    if (result.ok) processed++
    else { failed++; errors.push(`ID ${row.id}: ${result.message}`) }
  }
  return { processed, failed, errors }
}

// ===== 跨模块关联分析 =====

export type CrossModuleReport = {
  moduleStats: { key: string; name: string; total: number; confirmed: number; pending: number; abnormal: number }[]
  totalEntries: number
  totalConfirmed: number
  totalPending: number
  totalAbnormal: number
  overallHealth: string
}

export function generateCrossModuleReport(): CrossModuleReport {
  const rows = allRows()
  const moduleStats: CrossModuleReport['moduleStats'] = []
  let totalEntries = 0, totalConfirmed = 0, totalPending = 0, totalAbnormal = 0

  for (const [, meta] of MODULE_BY_KEY) {
    const entries = rows[meta.key] ?? []
    const confirmed = entries.filter(r => r.status === '已确认').length
    totalEntries += entries.length
    totalConfirmed += confirmed
    totalPending += entries.filter(r => r.pending).length
    totalAbnormal += entries.filter(r => r.abnormal).length
    moduleStats.push({
      key: meta.key,
      name: meta.name,
      total: entries.length,
      confirmed,
      pending: entries.filter(r => r.pending).length,
      abnormal: entries.filter(r => r.abnormal).length,
    })
  }

  const confirmRate = totalEntries > 0 ? totalConfirmed / totalEntries : 0
  const abnormalRate = totalEntries > 0 ? totalAbnormal / totalEntries : 0
  let overallHealth = '良好'
  if (abnormalRate > 0.2) overallHealth = '严重异常'
  else if (abnormalRate > 0.1 || confirmRate < 0.5) overallHealth = '需关注'
  else if (confirmRate < 0.8) overallHealth = '一般'

  return {
    moduleStats,
    totalEntries,
    totalConfirmed,
    totalPending,
    totalAbnormal,
    overallHealth,
  }
}

// ===== 运行时块跨模块清理操作 =====

// 确认"运行时块"后检查并移除已标记的死码
export function confirmRuntimeAndCleanDead(runtimeId: number): ActionResult {
  const result = runAction('runtime', runtimeId, '确认块')
  if (!result.ok) return result
  const runtimeRows = listRows('runtime')
  const rt = runtimeRows.find(r => Number(r.id) === runtimeId)
  if (!rt) return { ok: true, message: '运行时块已确认' }
  const manifest = String(rt['包含清单'] ?? '')
  const manifestModules = manifest.split(/[,，;；\s]+/).filter(Boolean)
  const deadRows = listRows('dead')
  let cleaned = 0
  for (const deadRow of deadRows) {
    const fileName = String(deadRow['文件路径'] ?? '')
    if (manifestModules.some(m => fileName.includes(m)) && deadRow.status !== '已撤回') {
      const next = deadRows.map(r => r.id === deadRow.id ? { ...r, status: '已撤回', abnormal: true, pending: false } : r)
      saveRows('dead', next)
      cleaned++
    }
  }
  return { ok: true, message: `运行时块已确认，自动清理了 ${cleaned} 条关联死码` }
}

// ===== 体积关联导出 =====

// 按版本导出体积统计汇总
export function exportVolumeByVersion(): { filename: string; content: string } {
  const { volumeByVersion } = domainFor('size') as { volumeByVersion: (rows: EntryRow[]) => Record<string, { before: number; after: number }> }
  const sizeRows = listRows('size')
  const dist = volumeByVersion(sizeRows)
  const lines = ['版本,压缩前(KB),压缩后(KB),节省(KB),节省率']
  for (const [version, { before, after }] of Object.entries(dist)) {
    const saved = before - after
    const rate = before > 0 ? ((saved / before) * 100).toFixed(1) : '0'
    lines.push(`${version},${before},${after},${saved},${rate}%`)
  }
  return { filename: 'volume-by-version.csv', content: `\uFEFF${lines.join('\n')}` }
}

export function downloadVolumeByVersion(): void {
  const { filename, content } = exportVolumeByVersion()
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  document.body.appendChild(anchor)
  anchor.click()
  document.body.removeChild(anchor)
  URL.revokeObjectURL(url)
}

// ===== 数据清洗操作 =====

// 移除所有草稿且7天前的记录（简化版：移除所有草稿）
export function cleanDrafts(key: string): { removed: number; remaining: number } {
  const rows = listRows(key)
  const drafts = rows.filter(r => r.status === '草稿')
  const remaining = rows.filter(r => r.status !== '草稿')
  saveRows(key, remaining)
  return { removed: drafts.length, remaining: remaining.length }
}

// 将所有异常记录重置为草稿
export function resetAbnormalToDraft(key: string): { reset: number } {
  const rows = listRows(key)
  let reset = 0
  const updated = rows.map(r => {
    if (r.abnormal) { reset++; return { ...r, status: '草稿', pending: true, abnormal: false } }
    return r
  })
  saveRows(key, updated)
  return { reset }
}

// 获取目录结构概览（用于前端扩展面板）
export function getModuleDirectoryTree(): { modules: string[]; imports: { src: string; tgt: string }[] } {
  const moduleRows = listRows('module')
  const importRows = listRows('imports')
  const modules = moduleRows.map(r => String(r['模块路径'] ?? ''))
  const imports = importRows.map(r => ({
    src: String(r['源模块'] ?? ''),
    tgt: String(r['目标模块'] ?? ''),
  }))
  return { modules, imports }
}
