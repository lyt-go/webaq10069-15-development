<template>
  <section class="page" :data-module="meta.key">
    <header class="page-head">
      <div>
        <h2>{{ meta.name }}</h2>
        <p class="page-desc">{{ meta.desc }}</p>
      </div>
      <div class="page-actions">
        <button class="btn primary" data-testid="open-create" type="button" @click="openCreate">
          登记{{ meta.entity }}
        </button>
        <button class="btn" data-testid="export-csv" type="button" @click="exportRows">
          导出CSV清单
        </button>
        <button class="btn" data-testid="export-json" type="button" @click="exportJSON">
          导出JSON
        </button>
        <button class="btn" data-testid="batch-confirm" type="button" @click="batchConfirmAll" :disabled="batchPending === 0">
          批量确认({{ batchPending }})
        </button>
        <button class="btn ghost" data-testid="batch-rollback" type="button" @click="batchRollbackAll" :disabled="confirmedCount === 0">
          批量撤回({{ confirmedCount }})
        </button>
      </div>
    </header>

    <details class="cross-module-panel" v-if="crossModuleData.length">
      <summary>跨模块关联数据</summary>
      <ul class="cross-list">
        <li v-for="item in crossModuleData" :key="item.label">
          <strong>{{ item.label }}</strong>：{{ item.value }}
        </li>
      </ul>
    </details>

    <div class="stat-row">
      <article v-for="item in stats" :key="item.label" class="stat-card">
        <span class="stat-label">{{ item.label }}</span>
        <strong class="stat-value">{{ item.value }}</strong>
      </article>
    </div>

    <section v-if="meta.key === 'size'" class="handoff-panel" data-testid="handoff-panel">
      <header class="handoff-head">
        <h3>浏览器实际下载交接</h3>
        <p>只认浏览器已经取得的响应：先采集本发布的分片，再把同一轮实际加载里的登记批量交接进体积统计。同一次下载只计一份传输，两条登记各自可核。</p>
      </header>
      <form class="handoff-form" @submit.prevent="captureDownloads">
        <label class="filter-item">
          <span>发布版本</span>
          <input v-model="handoffRelease" data-testid="handoff-release" placeholder="如 1.2.3" />
        </label>
        <label class="filter-item">
          <span>本轮分块（逗号分隔）</span>
          <input v-model="handoffChunks" data-testid="handoff-chunks" placeholder="如 profile.js, profile" />
        </label>
        <button class="btn" data-testid="handoff-capture" type="submit">采集当前下载</button>
      </form>
      <p class="handoff-note" data-testid="handoff-status">{{ handoffStatus }}</p>
      <p v-for="warning in handoffWarnings" :key="warning" class="handoff-warning">{{ warning }}</p>
      <ul v-if="handoffRows.length" class="cross-list" data-testid="handoff-candidates">
        <li v-for="item in handoffRows" :key="item.registrationId">
          <strong>{{ item.registrationCode }}</strong>：{{ item.chunkName }} ·
          {{ item.download ? `实际响应 ${item.download.id}（${item.download.roundId}）` : '尚未取得浏览器响应' }}
        </li>
      </ul>
      <div class="page-actions">
        <button
          class="btn primary"
          data-testid="handoff-begin"
          type="button"
          :disabled="!handoffRelease.trim()"
          @click="beginHandoff"
        >建立交接申请</button>
        <button
          class="btn"
          data-testid="handoff-resume"
          type="button"
          :disabled="!handoffResumeId.trim()"
          @click="resumeHandoff"
        >按申请编号继续办理</button>
        <label class="filter-item">
          <span>申请编号</span>
          <input v-model="handoffResumeId" data-testid="handoff-request-id" placeholder="中断前拿到的申请编号" />
        </label>
      </div>
      <table v-if="handoffBatchRows.length" class="data-table handoff-table">
        <thead>
          <tr><th>申请编号</th><th>登记</th><th>下载标识</th><th>状态</th></tr>
        </thead>
        <tbody>
          <tr v-for="item in handoffBatchRows" :key="item.key" :data-testid="`handoff-item-${item.key}`">
            <td>{{ item.requestId }}</td>
            <td>{{ item.registrationCode }}</td>
            <td>{{ item.downloadId }}</td>
            <td>{{ item.status }}</td>
          </tr>
        </tbody>
      </table>
    </section>

    <section v-if="meta.key === 'compare2'" class="handoff-panel" data-testid="period-panel">
      <header class="handoff-head">
        <h3>当期收益（浏览器实际下载）</h3>
        <p>从同一笔实际办理查清：已结清就直接领用已结清范围，还有补记就等待补记办完。别的发布的同名分块不填给本期。</p>
      </header>
      <form class="handoff-form" @submit.prevent="generatePeriod">
        <label class="filter-item">
          <span>发布版本</span>
          <input v-model="periodRelease" data-testid="period-release" placeholder="如 1.2.3" @change="previewPeriodScope" />
        </label>
        <label class="filter-item">
          <span>基准版本</span>
          <input v-model="periodBaseline" data-testid="period-baseline" placeholder="默认同发布版本" />
        </label>
        <button class="btn primary" data-testid="period-generate" type="submit">生成当期收益</button>
      </form>
      <p class="handoff-note" data-testid="period-status">{{ periodStatus }}</p>
      <ul v-if="periodScope.batches.length" class="cross-list">
        <li v-for="batch in periodScope.batches" :key="batch.requestId">
          <strong>{{ batch.requestId }}</strong>：{{ batch.status }} · 已结清 {{ batch.settled }} / 共 {{ batch.total }}
        </li>
      </ul>
    </section>

    <p class="status-legend">
      <span v-for="item in statusSummary" :key="item.status" class="legend-item">
        {{ item.status }}：{{ item.count }}
      </span>
    </p>

    <form class="filter-bar" @submit.prevent="reload">
      <label v-for="field in filterFields" :key="field" class="filter-item">
        <span>{{ field }}</span>
        <input v-model="filters[field]" :data-testid="`filter-${field}`" :placeholder="`按${field}检索`" />
      </label>
      <button class="btn" data-testid="query" type="submit">查询</button>
      <button class="btn ghost" data-testid="reset" type="button" @click="resetFilters">重置条件</button>
    </form>

    <div class="table-scroll"><table class="data-table">
      <thead>
        <tr>
          <th v-for="column in meta.fields" :key="column">{{ column }}</th>
          <th>当前状态</th>
          <th>可执行动作</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="row in rows" :key="String(row.id)" :data-testid="`row-${row.id}`" :data-status="String(row.status)">
          <td v-for="column in meta.fields" :key="column">{{ row[column] ?? '—' }}</td>
          <td>{{ row.status }}</td>
          <td class="row-actions">
            <button
              v-for="action in meta.actions"
              :key="action"
              class="link"
              type="button"
              :data-testid="`action-${row.id}-${action}`"
              @click="runAction(action, row)"
            >
              {{ action }}
            </button>
          </td>
        </tr>
        <tr v-if="!rows.length">
          <td :colspan="meta.fields.length + 2" class="empty-state">
            暂无{{ meta.name }}数据，可先登记{{ meta.entity }}
          </td>
        </tr>
      </tbody>
    </table></div>

    <div v-if="showCreate" class="modal-backdrop" data-testid="create-modal">
      <form class="modal" @submit.prevent="submitCreate">
        <h3>登记{{ meta.entity }}</h3>
        <label v-for="field in meta.fields" :key="field" class="create-field">
          <span>{{ field }}</span>
          <input v-model="createValues[field]" :data-testid="`create-${field}`" :required="meta.fields.slice(0, 3).includes(field)" />
        </label>
        <div class="page-actions">
          <button class="btn" type="button" @click="showCreate = false">取消</button>
          <button class="btn primary" data-testid="submit-create" type="submit" :disabled="creating">
            {{ creating ? '提交中…' : '确认登记' }}
          </button>
        </div>
      </form>
    </div>

    <footer class="page-foot">
      <span>共 {{ total }} 条{{ meta.name }}记录</span>
      <span v-if="errorMessage" class="error-text">{{ errorMessage }}</span>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'

import {
  createEntry,
  downloadEntries,
  downloadAllJSON,
  listEntries,
  moduleMeta,
  runAction as applyAction,
  batchConfirm,
  batchRollback,
  exportAllToJSON,
} from '@/api/local-service'
import {
  beginHandoffBatch,
  annualVolumeSummary,
  availableDownloads,
  captureCurrentBrowserDownloads,
  generatePeriodComparison,
  handoffBatch,
  handoffCandidates,
  handoffReadiness,
  processHandoffBatch,
  submitHandoffRequest,
} from '@/api/handoff-service'
import { previewHandoff } from '@/domain/handoff'
import type { HandoffBatch, HandoffItem } from '@/data/handoff-store'
import { domainFor } from '@/domain'
import { listRows } from '@/data/local-store'
import type { EntryRow } from '@/data/types'

const props = defineProps<{ moduleKey: string }>()
const meta = moduleMeta(props.moduleKey)
const rows = ref<EntryRow[]>([])
const total = ref(0)
const errorMessage = ref('')
const filters = ref<Record<string, string>>({})
const filterFields = meta.fields.slice(0, 3)
const showCreate = ref(false)
const creating = ref(false)
const createValues = ref<Record<string, string>>({})
const stats = computed(() => [
  { label: meta.metrics[0], value: total.value },
  { label: meta.metrics[1], value: rows.value.filter((row) => row.status === meta.statuses[1]).length },
  {
    label: meta.metrics[2],
    value: rows.value.filter((row) => row.status === (meta.statuses.includes('已确认') ? '已确认' : meta.statuses[meta.statuses.length - 1])).length,
  },
])
const statusSummary = computed(() =>
  meta.statuses.map((status) => ({
    status,
    count: rows.value.filter((row) => String(row.status) === status).length,
  })),
)
const confirmedCount = computed(() => rows.value.filter(r => r.status === '已确认').length)
const batchPending = computed(() => rows.value.filter(r => r.status === '待确认').length)

// ===== 体积统计：浏览器实际下载交接 =====
const handoffRelease = ref('')
const handoffChunks = ref('')
const handoffStatus = ref('')
const handoffWarnings = ref<string[]>([])
const handoffRows = ref<import('@/domain/handoff').HandoffCandidate[]>([])
const handoffRoundId = ref('')
const handoffResumeId = ref('')
const handoffBatchView = ref<HandoffBatch | null>(null)
const handoffBatchRows = computed<({ requestId: string } & HandoffItem)[]>(() =>
  handoffBatchView.value
    ? handoffBatchView.value.items.map((item) => ({ ...item, requestId: handoffBatchView.value!.requestId }))
    : [],
)

function handoffChunkNames(): string[] {
  return handoffChunks.value
    .split(/[,，;；\s]+/)
    .map((name) => name.trim())
    .filter(Boolean)
}

async function captureDownloads() {
  handoffWarnings.value = []
  handoffBatchView.value = null
  try {
    const chunkNames = handoffChunkNames()
    const result = captureCurrentBrowserDownloads({ release: handoffRelease.value, chunkNames })
    handoffRoundId.value = result.roundId
    const candidates = handoffCandidates(handoffRelease.value)
    const preview = previewHandoff(candidates, availableDownloads(handoffRelease.value), result.roundId)
    handoffRows.value = preview.items
    handoffStatus.value = result.captured.length
      ? `已采集本轮 ${result.roundId}：${result.captured.map((item) => item.chunkName).join('、')}`
      : `本轮 ${result.roundId} 浏览器还没有取得新的分片响应；已保留可用的历史回执 ${result.available.length} 条`
  } catch (error) {
    handoffStatus.value = error instanceof Error ? error.message : '采集浏览器下载失败'
  }
}

async function beginHandoff() {
  handoffWarnings.value = []
  try {
    const result = beginHandoffBatch({
      release: handoffRelease.value,
      ...(handoffRoundId.value ? { roundId: handoffRoundId.value } : {}),
    })
    handoffWarnings.value = result.warnings
    handoffStatus.value = result.message
    if (result.batch) {
      handoffBatchView.value = result.batch
      handoffResumeId.value = result.requestId
    }
  } catch (error) {
    handoffStatus.value = error instanceof Error ? error.message : '建立交接申请失败'
  }
}

async function resumeHandoff() {
  handoffWarnings.value = []
  try {
    const result = submitHandoffRequest({ release: handoffRelease.value, requestId: handoffResumeId.value.trim() })
    handoffWarnings.value = result.warnings
    handoffStatus.value = result.message
    handoffBatchView.value = handoffBatch(result.requestId) ?? null
    await reload()
  } catch (error) {
    handoffStatus.value = error instanceof Error ? error.message : '继续办理失败'
  }
}

// ===== 版本对比：当期收益 =====
const periodRelease = ref('')
const periodBaseline = ref('')
const periodStatus = ref('')
const periodScope = ref<ReturnType<typeof handoffReadiness>>({
  release: '',
  ready: false,
  state: '无可领用',
  message: '',
  openRequestIds: [],
  settledRequestIds: [],
  batches: [],
  scope: { registrations: 0, downloads: 0, decodedBytes: 0, transferBytes: 0, savedBytes: 0, entryIds: [], downloadIds: [] },
})

function previewPeriodScope() {
  periodScope.value = handoffReadiness(periodRelease.value)
}

async function generatePeriod() {
  try {
    const result = generatePeriodComparison({
      release: periodRelease.value,
      baselineVersion: periodBaseline.value,
      owner: '统计人',
    })
    periodScope.value = result.readiness
    periodStatus.value = result.message
    await reload()
  } catch (error) {
    periodStatus.value = error instanceof Error ? error.message : '生成当期收益失败'
  }
}

// 跨模块关联数据展示
const crossModuleData = computed(() => {
  const items: { label: string; value: string }[] = []

  try {
    if (meta.key === 'module') {
      const importRows = listRows('imports')
      const refCount = importRows.filter(r =>
        String(r['源模块'] ?? '') === rows.value[0]?.['模块路径'] ||
        String(r['目标模块'] ?? '') === rows.value[0]?.['模块路径']
      ).length
      items.push({ label: '导入关系数', value: String(importRows.length) })
      items.push({ label: '首模块引用关联数', value: String(refCount) })
    }
    if (meta.key === 'size') {
      const domain = domainFor('size') as { totalVolumeSaved: (rows: EntryRow[]) => number }
      const saved = domain.totalVolumeSaved(rows.value)
      items.push({ label: '总体积节省', value: `${saved}KB` })
      // 年度体积按下载标识去重：同一次实际下载只计一份传输，登记条数照常可核。
      const annual = annualVolumeSummary()
      items.push({
        label: '年度体积（登记/实际下载）',
        value: `${annual.registrations} 条 / ${annual.downloads} 次 / ${(annual.transferBytes / 1024).toFixed(2)}KB`,
      })
    }
    if (meta.key === 'cycled') {
      const moduleRows = listRows('module')
      items.push({ label: '已登记模块数', value: String(moduleRows.length) })
    }
    if (meta.key === 'runtime') {
      const deadRows = listRows('dead')
      items.push({ label: '已标记死码数', value: String(deadRows.length) })
    }
    if (meta.key === 'imports') {
      const moduleRows = listRows('module')
      items.push({ label: '模块登记数', value: String(moduleRows.length) })
    }
    if (meta.key === 'compare2') {
      const sizeRows = listRows('size')
      items.push({ label: '体积统计数', value: String(sizeRows.length) })
    }
    if (meta.key === 'brotli') {
      const sizeRows = listRows('size')
      items.push({ label: '体积统计数', value: String(sizeRows.length) })
    }
  } catch { /* ignore cross-module lookup errors */ }
  return items
})

function resetFilters() {
  filters.value = {}
  void reload()
}

async function exportRows() {
  errorMessage.value = ''
  try {
    await downloadEntries(meta.key, filters.value)
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '导出失败'
  }
}

function exportJSON() {
  errorMessage.value = ''
  try {
    downloadAllJSON()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : 'JSON导出失败'
  }
}

async function batchConfirmAll() {
  errorMessage.value = ''
  try {
    const result = batchConfirm(meta.key)
    if (!result.errors.length) {
      errorMessage.value = `批量确认完成：处理${result.processed}条`
    } else {
      errorMessage.value = `批量确认：成功${result.processed}条，失败${result.failed}条 - ${result.errors[0]}`
    }
    await reload()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '批量确认失败'
  }
}

async function batchRollbackAll() {
  errorMessage.value = ''
  try {
    const result = batchRollback(meta.key)
    if (!result.errors.length) {
      errorMessage.value = `批量撤回完成：处理${result.processed}条`
    } else {
      errorMessage.value = `批量撤回：成功${result.processed}条，失败${result.failed}条`
    }
    await reload()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '批量撤回失败'
  }
}

function openCreate() {
  createValues.value = Object.fromEntries(meta.fields.map((field) => [field, '']))
  errorMessage.value = ''
  showCreate.value = true
}

async function submitCreate() {
  creating.value = true
  errorMessage.value = ''
  try {
    const result = await createEntry(meta.key, createValues.value)
    if (!result.ok) throw new Error(result.message)
    showCreate.value = false
    await reload()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '登记失败'
  } finally {
    creating.value = false
  }
}

async function runAction(action: string, row: EntryRow) {
  errorMessage.value = ''
  try {
    const result = await applyAction(meta.key, Number(row.id), action)
    if (!result.ok) throw new Error(result.message)
    await reload()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '操作失败'
  }
}

let requestNumber = 0
async function reload() {
  const current = ++requestNumber
  errorMessage.value = ''
  try {
    const payload = await listEntries(meta.key, filters.value)
    if (current !== requestNumber) return
    rows.value = payload.items
    total.value = payload.total
  } catch (error) {
    if (current === requestNumber) errorMessage.value = error instanceof Error ? error.message : '业务列表读取失败'
  }
}

onMounted(() => {
  void reload()
  if (meta.key === 'size') {
    const releases = [...new Set(listRows('async_chunk').map((row) => String(row['生效版本'] ?? '')))]
    handoffRelease.value = releases[0] ?? ''
  }
  if (meta.key === 'compare2') {
    periodRelease.value = String(rows.value[0]?.['生效版本'] ?? '') || '1.2.3'
    periodScope.value = handoffReadiness(periodRelease.value)
  }
})
</script>
