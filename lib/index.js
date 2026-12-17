/**
 * dsh-interrupted-resume — host half（20261217 起 v0.3.0：只读续跑统计 / 巡检，不再自动续跑）.
 *
 * 背景：DSH 0.3.0 官方已内置实验性「会话续跑」(@deepseek-ai/dsh-session-auto-resume)，
 *   负责恢复被 Host 重启中断的会话并注入继续消息。本插件不再注入任何消息（避免双开重复续跑），
 *   专职做官方不做的观测与兜底巡检：
 *     1. 接入官方 sessionAutoResume.watch() 流（若官方插件已加载）：
 *        记录每次重启的续跑项状态（awaiting-decision / queued / resuming / resumed / failed），
 *        把终态累计进 ledger 做长期统计（官方报告随用户关闭卡片会被删除，这里持久化）；
 *     2. 扫描会话日志（只读）：识别官方续跑消息（user/message data.source.kind==='session-auto-resume'）
 *        计数；巡检仍停在 interrupted / aborted+disposed 的「漏续/待处理」会话（不自动发言）；
 *     3. 保留不兼容会话（启动失败判据）列表与手动归档 API。
 *
 * 为什么用 ctx.get() 现取服务：
 *   cordis 服务激活时机不保证早于本插件 apply()（dsh-postapi-bridge 已踩过坑），
 *   尤其官方 sessionAutoResume 在本插件之后加载 ⇒ 用 2s 轮询接入 watch()。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, readdirSync, statSync } from 'node:fs'
import { join, dirname, basename } from 'node:path'
import { homedir } from 'node:os'
import { zstdDecompressSync } from 'node:zlib'

/** Stable cordis plugin name. */
export const name = 'interrupted-resume'

/**
 * 必需服务。sessionController 用于只读 list()（找候选会话）；
 * webServer 用于挂只读状态 API 与 risky 列表/归档 API。
 * 其余能力（如 sessionAutoResume）一律 ctx.get() 现取，拿不到就降级。
 */
export const inject = ['sessionController', 'webServer']

/** 默认配置。 */
const DEFAULTS = {
  /** 扫描窗口（沿用旧配置名 promptWindowMs，兼容已有 profile 配置）。 */
  promptWindowMs: 12 * 60 * 60 * 1000,
  /** 启动后延迟多久开始首轮只读扫描。 */
  startupDelayMs: 3 * 1000,
  /** 巡检扫描间隔（只读、轻量：每轮最多分析 maxCandidates 个窗口内会话）。 */
  scanIntervalMs: 60 * 1000,
  /** 每轮最多分析多少个候选会话（按日志 mtime 倒序取最近的）。 */
  maxCandidates: 20,
  /** 压缩后超过此大小的会话跳过分析（zstd 需整文件解压，防 OOM）。 */
  maxSessionBytes: 5 * 1024 * 1024,
  enabled: true,
}

function stateDir() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'interrupted-resume')
}

function ledgerPath() {
  return join(stateDir(), 'ledger.json')
}

function logPath() {
  return join(stateDir(), 'resume.log')
}

function emptyOfficial() {
  return {
    /** 累计终态（跨重启保留；官方关闭报告后这里仍是历史） */
    totals: { resumed: 0, failed: 0, items: 0, runs: 0 },
    recentItems: [],
    recentRuns: [],
    seenRunIds: [],
    liveRuns: [],
  }
}

function emptyLogStats() {
  return { sessions: {}, lastScanAt: null }
}

/** 读 ledger；旧版字段（sessions / stats.latencies 等）保留原样不删除，补齐新字段。 */
function readLedger() {
  const p = ledgerPath()
  let parsed = null
  if (existsSync(p)) {
    try { parsed = JSON.parse(readFileSync(p, 'utf8')) } catch { parsed = null }
  }
  const ledger = parsed && typeof parsed === 'object' ? parsed : {}
  if (!ledger.sessions || typeof ledger.sessions !== 'object') ledger.sessions = {}
  if (!ledger.stats || typeof ledger.stats !== 'object') ledger.stats = {}
  const st = ledger.stats
  if (!st.official || typeof st.official !== 'object') st.official = emptyOfficial()
  else {
    const off = st.official
    if (!off.totals || typeof off.totals !== 'object') off.totals = { resumed: 0, failed: 0, items: 0, runs: 0 }
    for (const k of ['resumed', 'failed', 'items', 'runs']) {
      if (typeof off.totals[k] !== 'number') off.totals[k] = 0
    }
    for (const k of ['recentItems', 'recentRuns', 'seenRunIds', 'liveRuns']) {
      if (!Array.isArray(off[k])) off[k] = []
    }
  }
  if (!st.logStats || typeof st.logStats !== 'object') st.logStats = emptyLogStats()
  else {
    if (!st.logStats.sessions || typeof st.logStats.sessions !== 'object') st.logStats.sessions = {}
    if (typeof st.logStats.lastScanAt !== 'number') st.logStats.lastScanAt = null
  }
  if (!st.lastScan || typeof st.lastScan !== 'object') st.lastScan = { at: null, totalSessions: 0, scanned: 0, pending: [] }
  if (!Array.isArray(st.lastScan.pending)) st.lastScan.pending = []
  return ledger
}

function writeLedger(ledger) {
  try {
    const p = ledgerPath()
    const dir = dirname(p)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = p + '.tmp'
    writeFileSync(tmp, JSON.stringify(ledger, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, p)
  } catch {
    // 账本不可写只影响统计持久化，不影响主流程
  }
}

function appendLog(line) {
  try {
    const p = logPath()
    const dir = dirname(p)
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(p, '[' + new Date().toISOString() + '] ' + line + '\n', { flag: 'a', encoding: 'utf8' })
  } catch {
    // 日志失败不影响主流程
  }
}

/** 安全取服务：未激活时返 undefined 而非 throw。 */
function serviceOf(ctx, key) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get(key) : undefined
  } catch {
    return undefined
  }
}

function recentLogLines(limit) {
  const p = logPath()
  if (!existsSync(p)) return []
  try {
    const lines = readFileSync(p, 'utf8').split('\n').filter((l) => l.trim().length > 0)
    return lines.slice(-limit)
  } catch {
    return []
  }
}

function beginRun(bootAt) {
  const ledger = readLedger()
  ledger.stats.current = {
    bootAt,
    readyAt: null,
    readyMs: null,
    probeAttempts: 0,
    fallbackUsed: false,
    scanRounds: 0,
    lastScanAt: null,
    officialAvailable: false,
    officialConnected: false,
  }
  writeLedger(ledger)
}

function setStat(key, value) {
  const ledger = readLedger()
  if (!ledger.stats.current || typeof ledger.stats.current !== 'object') return
  ledger.stats.current[key] = value
  writeLedger(ledger)
}

// ============================================================================
// 官方 sessionAutoResume.watch() 接入与统计（只读）
// ============================================================================

/** 内存里的最新官方 view（buildStatus 直接读取；不每次落盘）。 */
let latestOfficialView = null
let officialAvailable = false
let officialConnected = false
let officialUpdates = 0

function normalizeItem(it) {
  const out = {
    sessionId: String(it?.sessionId ?? ''),
    status: String(it?.status ?? ''),
  }
  if (typeof it?.title === 'string') out.title = it.title
  if (typeof it?.error === 'string') out.error = it.error
  if (typeof it?.errorCode === 'string') out.errorCode = it.errorCode
  return out
}

function countByStatus(items) {
  const c = { total: 0, awaitingDecision: 0, queued: 0, resuming: 0, resumed: 0, failed: 0 }
  for (const it of items) {
    c.total++
    if (it.status === 'awaiting-decision') c.awaitingDecision++
    else if (it.status === 'queued') c.queued++
    else if (it.status === 'resuming') c.resuming++
    else if (it.status === 'resumed') c.resumed++
    else if (it.status === 'failed') c.failed++
  }
  return c
}

/**
 * 吸收一帧官方 view：更新内存快照；把终态一次性累计进 ledger。
 * 去重：
 *   - 当前 run 的终态按 sessionId+status 记在 liveRuns[bootAt] 里；
 *   - earlierRuns 按 runId 只处理一次；若该 run 的终态已在 liveRuns 记过（bootAt 与
 *     startedAt 相差 <= 3 分钟），则不重复计入 totals。
 */
function ingestOfficialView(view, bootAt) {
  if (!view || typeof view !== 'object') return
  officialUpdates++
  const items = Array.isArray(view.items) ? view.items.map(normalizeItem) : []
  const earlierRuns = Array.isArray(view.earlierRuns)
    ? view.earlierRuns.map((run) => ({
        runId: String(run?.runId ?? ''),
        startedAt: Number(run?.startedAt ?? 0),
        items: Array.isArray(run?.items) ? run.items.map(normalizeItem) : [],
      }))
    : []
  latestOfficialView = {
    previousRun: view.previousRun === 'unsettled' ? 'unsettled' : 'settled',
    selectionLimit: Number(view.selectionLimit ?? 0),
    items,
    earlierRuns,
    updatedAt: Date.now(),
  }
  try {
    const ledger = readLedger()
    const off = ledger.stats.official
    let changed = false
    // 1) 当前 run（本次 boot）里进入终态的项
    let liveRun = off.liveRuns.find((r) => r && Number(r.bootAt) === bootAt)
    if (!liveRun) {
      liveRun = { bootAt, items: [] }
      off.liveRuns.push(liveRun)
      changed = true
    }
    for (const it of items) {
      if (it.status !== 'resumed' && it.status !== 'failed') continue
      if (!it.sessionId) continue
      if (liveRun.items.some((x) => x.sessionId === it.sessionId && x.status === it.status)) continue
      const at = Date.now()
      liveRun.items.push({ sessionId: it.sessionId, status: it.status, errorCode: it.errorCode, error: it.error, at })
      off.totals[it.status] = (Number(off.totals[it.status]) || 0) + 1
      off.totals.items = (Number(off.totals.items) || 0) + 1
      off.recentItems.push({ at, sessionId: it.sessionId, title: it.title, status: it.status, errorCode: it.errorCode, error: it.error, source: 'live' })
      changed = true
    }
    off.liveRuns = off.liveRuns.slice(-10)
    // 2) 更早运行的报告（官方关闭卡片后会删，这里见到就留存）
    const seen = new Set(off.seenRunIds)
    for (const run of earlierRuns) {
      if (!run.runId || seen.has(run.runId)) continue
      seen.add(run.runId)
      const matched = off.liveRuns.find((r) => r && Math.abs(Number(r.bootAt) - run.startedAt) <= 180000)
      const liveItems = matched ? matched.items : []
      let resumed = 0
      let failed = 0
      for (const it of run.items) {
        if (it.status !== 'resumed' && it.status !== 'failed') continue
        if (it.status === 'resumed') resumed++
        else failed++
        if (liveItems.some((x) => x.sessionId === it.sessionId && x.status === it.status)) continue
        off.totals[it.status] = (Number(off.totals[it.status]) || 0) + 1
        off.totals.items = (Number(off.totals.items) || 0) + 1
        off.recentItems.push({ at: run.startedAt, sessionId: it.sessionId, title: it.title, status: it.status, errorCode: it.errorCode, error: it.error, source: 'earlierRun', runId: run.runId })
      }
      off.totals.runs = (Number(off.totals.runs) || 0) + 1
      off.recentRuns.push({ runId: run.runId, startedAt: run.startedAt, resumed, failed })
      changed = true
    }
    off.seenRunIds = [...seen].slice(-100)
    off.recentItems = off.recentItems.slice(-40)
    off.recentRuns = off.recentRuns.slice(-20)
    if (changed) writeLedger(ledger)
  } catch (error) {
    appendLog('ingest official view failed: ' + String(error))
  }
}

/** 接入官方 sessionAutoResume.watch() 流；服务晚到/未启用时 2s 轮询等它出现。 */
function startOfficialWatch(ctx, bootAt) {
  return ctx.effect(() => {
    let stopped = false
    let retryTimer = null
    const ac = new AbortController()
    const connect = async () => {
      if (stopped) return
      const svc = serviceOf(ctx, 'sessionAutoResume')
      if (svc === undefined || typeof svc.watch !== 'function') {
        retryTimer = setTimeout(() => { void connect() }, 2000)
        if (typeof retryTimer.unref === 'function') retryTimer.unref()
        return
      }
      officialAvailable = true
      officialConnected = true
      setStat('officialAvailable', true)
      setStat('officialConnected', true)
      appendLog('official sessionAutoResume detected, subscribing watch()')
      try {
        for await (const view of svc.watch(ac.signal)) {
          if (stopped) break
          ingestOfficialView(view, bootAt)
        }
      } catch (error) {
        if (!stopped) appendLog('official watch error: ' + String(error))
      }
      if (!stopped) {
        officialConnected = false
        setStat('officialConnected', false)
        retryTimer = setTimeout(() => { void connect() }, 5000)
        if (typeof retryTimer.unref === 'function') retryTimer.unref()
      }
    }
    void connect()
    return () => {
      stopped = true
      officialConnected = false
      ac.abort()
      if (retryTimer !== null) clearTimeout(retryTimer)
    }
  }, 'interrupted-resume: official watch')
}

// ============================================================================
// 会话日志只读分析（官方续跑消息识别 + 最后一条 turn/end）
// ============================================================================

const LOG_FILE_CANDIDATES = ['session.v4.jsonl.zstd', 'session.v3.jsonl.zstd', 'session.jsonl.zstd']
const LOG_FILE_CANDIDATES_FOR_SCAN = ['session.v4.jsonl.zstd', 'session.v3.jsonl.zstd', 'session.jsonl.zstd']

/** 会话日志所在根目录（跟随 DSH_HOME）。 */
function sessionsRoot() {
  const home = process.env.DSH_HOME && process.env.DSH_HOME.length > 0
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
  return join(home, 'sessions')
}

/**
 * 在 <sessions>/<workspace>/<sessionId>/ 下找到实际的日志文件。
 * 不缓存目录列表：会话随时新增，缓存会漏掉刚建的那个。
 */
function findSessionLog(sessionId) {
  if (!sessionId) return undefined
  const root = sessionsRoot()
  let workspaces
  try {
    workspaces = readdirSync(root, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const ws of workspaces) {
    if (!ws.isDirectory()) continue
    const dir = join(root, ws.name, sessionId)
    for (const name of LOG_FILE_CANDIDATES) {
      const candidate = join(dir, name)
      if (existsSync(candidate)) return candidate
    }
  }
  return undefined
}

function sessionLogSizeBytes(sessionId) {
  const file = findSessionLog(sessionId)
  if (file === undefined) return 0
  try {
    return statSync(file).size
  } catch {
    return 0
  }
}

function sessionLogMtimeMs(sessionId) {
  const file = findSessionLog(sessionId)
  if (file === undefined) return 0
  try {
    return statSync(file).mtimeMs
  } catch {
    return 0
  }
}

/**
 * 判断 turn/end 是否表示「被重启/进程退出打断」。
 * DSH 0.3.0 起有两种表示：
 *   ① reason.kind === 'interrupted'                              （冷读 repair 合成）
 *   ② reason.kind === 'aborted' && reason.reason.kind === 'disposed'（0.3.0 进程 dispose 时写入）
 * 官方 dsh-session-auto-resume 用同一判据。
 * 'aborted' + 'user'/'parent'/'hook' 是正常停止，不算。
 */
function isInterruptedTail(tail) {
  if (tail === undefined || tail === null) return false
  if (tail.kind === 'interrupted') return true
  return tail.kind === 'aborted' && tail.innerKind === 'disposed'
}

/**
 * 只读分析一份会话日志（zstd 一次解压）：
 *   - tail：最后一条 turn/end（同 tailTurnEnd 语义）
 *   - officialCount / officialLastAt：官方续跑消息数（user/message source.kind === 'session-auto-resume'）
 * 说明：zstd 不能随机访问，需要整份解压；调用方用 maxSessionBytes 限制文件大小。
 */
function analyzeSessionLog(filePath) {
  if (!existsSync(filePath)) return undefined
  let raw
  try {
    raw = zstdDecompressSync(readFileSync(filePath)).toString('utf8')
  } catch {
    return undefined
  }
  // 1) 从后往前最多解析 80 行，找到最后一条 turn/end
  let tail
  let i = raw.length - 1
  while (i >= 0 && raw.charCodeAt(i) === 10) i--
  let parsedLines = 0
  while (i >= 0 && parsedLines < 80) {
    const end = i + 1
    let start = raw.lastIndexOf(String.fromCharCode(10), i - 1)
    if (start < 0) start = 0
    else start += 1
    const line = raw.slice(start, end)
    i = start - 1
    parsedLines++
    if (!line || line.trim().length === 0) continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (event?.type === 'turn/end') {
      const reason = event?.data?.reason
      tail = {
        kind: String(reason?.kind ?? ''),
        innerKind: String(reason?.reason?.kind ?? ''),
        time: Number(event.time ?? 0),
        turn: Number(event?.data?.turn ?? -1),
      }
      break
    }
  }
  // 2) 统计官方续跑消息（先精确按 JSON source.kind 找，再兜底按续跑文本前缀找一次）
  let officialCount = 0
  let officialLastAt = 0
  const needle = '"session-auto-resume"'
  let idx = 0
  while ((idx = raw.indexOf(needle, idx)) !== -1) {
    const lineStart = raw.lastIndexOf(String.fromCharCode(10), idx) + 1
    let lineEnd = raw.indexOf(String.fromCharCode(10), idx)
    if (lineEnd < 0) lineEnd = raw.length
    const line = raw.slice(lineStart, lineEnd)
    try {
      const ev = JSON.parse(line)
      if (ev?.type === 'user/message' && ev?.data?.source?.kind === 'session-auto-resume') {
        officialCount++
        officialLastAt = Math.max(officialLastAt, Number(ev.time ?? 0))
      }
    } catch { /* 非事件行忽略 */ }
    idx += needle.length
  }
  if (officialCount === 0) {
    // 兜底：万一官方改了 source.kind，用续跑文本前缀识别
    const textNeedle = 'The Harness was restarted while you were working'
    let tidx = 0
    while ((tidx = raw.indexOf(textNeedle, tidx)) !== -1) {
      const lineStart = raw.lastIndexOf(String.fromCharCode(10), tidx) + 1
      let lineEnd = raw.indexOf(String.fromCharCode(10), tidx)
      if (lineEnd < 0) lineEnd = raw.length
      const line = raw.slice(lineStart, lineEnd)
      try {
        const ev = JSON.parse(line)
        if (ev?.type === 'user/message') {
          officialCount++
          officialLastAt = Math.max(officialLastAt, Number(ev.time ?? 0))
        }
      } catch { /* ignore */ }
      tidx += textNeedle.length
    }
  }
  return { tail, officialCount, officialLastAt }
}

/**
 * 12h 窗口（沿用旧 updatedAt 判据）：
 * updatedAt = max(createdAt, lastPromptAt)，lastPromptAt 只统计 source.kind==='user'。
 */
function withinWindow(summary, now, windowMs) {
  const updatedAt = Number(summary?.updatedAt ?? 0)
  if (!Number.isFinite(updatedAt) || updatedAt <= 0) return false
  return now - updatedAt <= windowMs
}

// ============================================================================
// 只读巡检扫描（不注入任何消息）
// ============================================================================

/**
 * 扫描最近窗口内的会话（只读）：
 *   - 日志里识别官方续跑消息并计数（lastScan 时更新）；
 *   - 列出最后 turn/end 仍为 interrupted / disposed 的「待处理/漏续」会话。
 * 不再调用 prompt()/followup()，不修改任何会话。
 */
async function scanOnce(ctx, config, prefetched, bootAt) {
  const now = Date.now()
  const controller = serviceOf(ctx, 'sessionController')
  if (controller === undefined || typeof controller.list !== 'function') {
    appendLog('skip scan: sessionController unavailable')
    return
  }
  let summaryList = Array.isArray(prefetched) ? prefetched : null
  if (summaryList === null) {
    try {
      const listed = await controller.list({}, new AbortController().signal)
      summaryList = Array.isArray(listed?.items) ? listed.items : []
    } catch (error) {
      appendLog('list failed: ' + String(error))
      return
    }
  }
  const maxCandidates = Number(config.maxCandidates ?? 20)
  const ordered = summaryList
    .filter((sm) => sm?.origin !== 'subagent' && sm?.blank !== true && sm?.running !== true)
    .filter((sm) => withinWindow(sm, now, config.promptWindowMs))
    .map((sm) => ({ sm, mtime: sessionLogMtimeMs(String(sm?.sessionId ?? '')) }))
    .sort((a, b) => b.mtime - a.mtime)
    .slice(0, maxCandidates)
    .map((x) => x.sm)

  const ledger = readLedger()
  const pending = []
  let scanned = 0
  for (const summary of ordered) {
    const sessionId = String(summary?.sessionId ?? '')
    if (!sessionId) continue
    const logFile = findSessionLog(sessionId)
    if (logFile === undefined) continue
    let size = 0
    try { size = statSync(logFile).size } catch { size = 0 }
    if (size > Number(config.maxSessionBytes ?? 0)) {
      appendLog('skip ' + sessionId + ': too large (' + Math.round(size / 1024 / 1024) + 'MB > '
        + Math.round(Number(config.maxSessionBytes) / 1024 / 1024) + 'MB)')
      continue
    }
    const analysis = analyzeSessionLog(logFile)
    if (analysis === undefined) continue
    scanned++
    ledger.stats.logStats.sessions[sessionId] = {
      count: analysis.officialCount,
      lastAt: analysis.officialLastAt,
      updatedAt: now,
    }
    if (analysis.tail !== undefined && isInterruptedTail(analysis.tail)) {
      pending.push({
        sessionId,
        turn: analysis.tail.turn,
        kind: analysis.tail.kind,
        innerKind: analysis.tail.innerKind,
        time: analysis.tail.time,
        size,
      })
    }
  }
  // 保留最近 200 个会话的识别记录
  const entries = Object.entries(ledger.stats.logStats.sessions)
    .sort((a, b) => Number(b[1]?.updatedAt ?? 0) - Number(a[1]?.updatedAt ?? 0))
    .slice(0, 200)
  ledger.stats.logStats.sessions = Object.fromEntries(entries)
  ledger.stats.logStats.lastScanAt = now
  ledger.stats.lastScan = { at: now, totalSessions: summaryList.length, scanned, pending }
  if (ledger.stats.current && typeof ledger.stats.current === 'object') {
    ledger.stats.current.scanRounds = (Number(ledger.stats.current.scanRounds) || 0) + 1
    ledger.stats.current.lastScanAt = now
  }
  writeLedger(ledger)
  appendLog('monitor scan: ' + summaryList.length + ' sessions, ' + scanned + ' analysed, ' + pending.length + ' interrupted pending')
  return undefined
}

// ============================================================================
// 不兼容会话（启动失败判据）列表 + 手动归档（沿用 20261024 实现）
// ============================================================================

/**
 * 判断一个会话是否命中「会导致启动失败」的判据。
 * 源自一次真实故障（20261024）：dsh 启动恢复会话时抛
 *   fatal load failure: agent "..." cannot read inbox state:
 *   its projection registration is not active
 * 实测命中的会话特征：旧格式（v3/legacy）+ 有 agent/inbox/spliced 事件 + 最后一条是
 * 「canceled 且 inserted 为空」的 splice。
 */
function riskySessionReason(filePath) {
  const fmt = basename(filePath)
  if (fmt === 'session.v4.jsonl.zstd') return undefined
  let lines
  try {
    lines = zstdDecompressSync(readFileSync(filePath)).toString('utf8').split('\n').filter(Boolean)
  } catch {
    return undefined
  }
  if (lines.length < 2) return undefined
  let events
  try {
    events = lines.slice(1).map((l) => JSON.parse(l))
  } catch {
    return undefined
  }
  const splices = events.filter((e) => e?.type === 'agent/inbox/spliced')
  if (splices.length === 0) return undefined
  const last = events[events.length - 1]
  const isCanceledTail = last?.type === 'agent/inbox/spliced'
    && last?.data?.outcome === 'canceled'
    && Array.isArray(last?.data?.inserted)
    && last.data.inserted.length === 0
  if (!isCanceledTail) return undefined
  let header = {}
  try { header = JSON.parse(lines[0]) } catch { /* ignore */ }
  return {
    format: fmt,
    origin: header?.origin ?? 'main',
    createdAt: Number(header?.createdAt ?? 0),
    splicedCount: splices.length,
  }
}

/** 扫描全部会话，列出命中「会导致启动失败」判据的会话。只读，不改任何文件。 */
function scanRiskySessions() {
  const root = sessionsRoot()
  const out = []
  let workspaces
  try {
    workspaces = readdirSync(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const ws of workspaces) {
    if (!ws.isDirectory()) continue
    let entries
    try { entries = readdirSync(join(root, ws.name), { withFileTypes: true }) } catch { continue }
    for (const e of entries) {
      if (!e.isDirectory()) continue
      const dir = join(root, ws.name, e.name)
      const file = LOG_FILE_CANDIDATES_FOR_SCAN.map((n) => join(dir, n)).find((p) => existsSync(p))
      if (file === undefined) continue
      const reason = riskySessionReason(file)
      if (reason === undefined) continue
      out.push({ sessionId: e.name, workspace: ws.name, dir, ...reason })
    }
  }
  out.sort((a, b) => a.createdAt - b.createdAt)
  return out
}

function archiveRoot() {
  return join(stateDir(), 'archived-sessions')
}

/**
 * 归档一个「会导致启动失败」的会话。只归档，不删除。
 *   ① 注册表知道的会话 → workspaceRegistry.archiveSession()（官方路径）；
 *   ② 注册表不认识的（裸 UUID 子代理）→ 把整个会话目录移到 archived-sessions/。
 */
async function archiveRiskySession(ctx, item) {
  const registry = serviceOf(ctx, 'workspaceRegistry')
  if (registry !== undefined && typeof registry.archiveSession === 'function') {
    try {
      await registry.archiveSession(item.sessionId, {})
      return { ok: true, method: 'registry' }
    } catch (error) {
      const msg = String(error)
      if (!/not-found|unknown/i.test(msg)) return { ok: false, method: 'registry', error: msg }
    }
  }
  try {
    const target = join(archiveRoot(), item.workspace, item.sessionId)
    mkdirSync(dirname(target), { recursive: true })
    if (existsSync(target)) return { ok: false, method: 'move', error: 'target already exists' }
    renameSync(item.dir, target)
    return { ok: true, method: 'move' }
  } catch (error) {
    return { ok: false, method: 'move', error: String(error) }
  }
}

const STATUS_API_PATH = '/api/interrupted-resume/status'
const RISKY_API_PATH = '/api/interrupted-resume/risky'
const ARCHIVE_API_PATH = '/api/interrupted-resume/archive'

// ============================================================================
// 状态汇总（全部只读）
// ============================================================================

function buildStatus(config) {
  const ledger = readLedger()
  const off = ledger.stats.official
  const live = latestOfficialView
  const logSessions = Object.entries(ledger.stats.logStats.sessions ?? {})
    .map(([sessionId, v]) => ({
      sessionId,
      count: Number(v?.count ?? 0),
      lastAt: Number(v?.lastAt ?? 0),
      updatedAt: Number(v?.updatedAt ?? 0),
    }))
    .sort((a, b) => b.updatedAt - a.updatedAt)
  const logTotal = logSessions.reduce((n, x) => n + x.count, 0)
  const scan = ledger.stats.lastScan ?? { at: null, totalSessions: 0, scanned: 0, pending: [] }
  const liveItems = live ? live.items : []
  const pendingItems = (Array.isArray(scan.pending) ? scan.pending : []).map((p) => {
    const hit = liveItems.find((it) => it.sessionId === p.sessionId)
    return {
      ...p,
      officialStatus: hit ? hit.status : null,
      title: hit?.title,
    }
  })
  return {
    ok: true,
    mode: 'monitor',
    config: {
      enabled: config.enabled === true,
      promptWindowMs: config.promptWindowMs,
      startupDelayMs: config.startupDelayMs,
      scanIntervalMs: config.scanIntervalMs,
      maxCandidates: config.maxCandidates,
      maxSessionBytes: config.maxSessionBytes,
    },
    stateDir: stateDir(),
    official: {
      available: officialAvailable,
      connected: officialConnected,
      updates: officialUpdates,
      previousRun: live ? live.previousRun : null,
      selectionLimit: live ? live.selectionLimit : null,
      items: liveItems,
      counts: live ? countByStatus(liveItems) : null,
      updatedAt: live ? live.updatedAt : null,
      totals: {
        resumed: Number(off.totals?.resumed ?? 0),
        failed: Number(off.totals?.failed ?? 0),
        items: Number(off.totals?.items ?? 0),
        runs: Number(off.totals?.runs ?? 0),
      },
      recentItems: (off.recentItems ?? []).slice(-15).reverse(),
      recentRuns: (off.recentRuns ?? []).slice(-10).reverse(),
    },
    logStats: {
      continuations: logTotal,
      sessions: logSessions.filter((x) => x.count > 0).slice(0, 15),
      lastScanAt: ledger.stats.logStats.lastScanAt ?? null,
    },
    pending: {
      at: scan.at ?? null,
      totalSessions: scan.totalSessions ?? 0,
      scanned: scan.scanned ?? 0,
      items: pendingItems,
    },
    current: ledger.stats.current ?? null,
    recentLog: recentLogLines(20),
  }
}

/**
 * @param ctx - cordis 上下文
 * @param config - 可覆盖配置（缺省取 DEFAULTS）
 */
export function apply(ctx, config) {
  const merged = { ...DEFAULTS, ...(config && typeof config === 'object' ? config : {}) }
  if (merged.enabled !== true) {
    appendLog('disabled by config')
    return
  }
  const bootAt = Date.now()
  latestOfficialView = null
  officialAvailable = false
  officialConnected = false
  officialUpdates = 0
  beginRun(bootAt)

  // 1) 接入官方续跑 watch()（只读观察；不调用 decide()，不改官方状态）
  startOfficialWatch(ctx, bootAt)

  // 2) 只读巡检：启动后先探测就绪再扫；之后按 scanIntervalMs 周期扫。
  ctx.effect(() => {
    let timer = null
    let stopped = false
    const tick = async () => {
      if (stopped) return
      try {
        const controller = serviceOf(ctx, 'sessionController')
        if (controller === undefined || typeof controller.list !== 'function') {
          appendLog('skip scan: sessionController unavailable')
        } else {
          // 探测就绪（最多约 15s，300ms 一次）：数据没就绪时 list 可能为空/抛错
          let items = null
          let attempts = 0
          while (!stopped && attempts < 50) {
            attempts++
            const c = serviceOf(ctx, 'sessionController')
            if (c !== undefined && typeof c.list === 'function') {
              try {
                const listed = await c.list({}, new AbortController().signal)
                if (Array.isArray(listed?.items)) { items = listed.items; break }
              } catch { /* not ready */ }
            }
            if (stopped) return
            await new Promise((resolve) => setTimeout(resolve, 300))
          }
          if (stopped) return
          if (items !== null) {
            setStat('probeAttempts', attempts)
            setStat('readyAt', Date.now())
            setStat('readyMs', Date.now() - bootAt)
            setStat('fallbackUsed', false)
            await scanOnce(ctx, merged, items, bootAt)
          } else {
            setStat('fallbackUsed', true)
            setStat('probeAttempts', attempts)
            await scanOnce(ctx, merged, undefined, bootAt)
          }
        }
      } catch (error) {
        appendLog('monitor scan crashed: ' + String(error))
      }
      if (stopped) return
      timer = setTimeout(() => { void tick() }, Math.max(5000, Number(merged.scanIntervalMs) || 60000))
      if (typeof timer.unref === 'function') timer.unref()
    }
    timer = setTimeout(() => { void tick() }, Math.max(0, Number(merged.startupDelayMs) || 0))
    if (typeof timer.unref === 'function') timer.unref()
    return () => {
      stopped = true
      if (timer !== null) clearTimeout(timer)
    }
  }, 'interrupted-resume: monitor scan')

  // 只读状态 API（设置页/右侧栏读取）
  ctx.effect(() => {
    const server = serviceOf(ctx, 'webServer')
    if (server === undefined || typeof server.register !== 'function') return
    const handler = async (req, res) => {
      try {
        if ((req.method || 'GET').toUpperCase() !== 'GET') {
          res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: 'read-only endpoint' }))
          return
        }
        const payload = buildStatus(merged)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify(payload))
      } catch (error) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
        res.end(JSON.stringify({ ok: false, error: String(error) }))
      }
    }
    return server.register({ kind: 'exact', path: STATUS_API_PATH, handler })
  }, 'interrupted-resume: status API')

  // 不兼容会话的「列出 + 归档」API（手动触发）
  ctx.effect(() => {
    const server = serviceOf(ctx, 'webServer')
    if (server === undefined || typeof server.register !== 'function') return
    const disposers = []
    const listHandler = async (req, res) => {
      const reply = (code, body) => {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify(body))
      }
      try {
        if ((req.method || 'GET').toUpperCase() !== 'GET') return reply(405, { ok: false, error: 'use GET' })
        reply(200, { ok: true, items: scanRiskySessions(), archiveRoot: archiveRoot() })
      } catch (error) {
        reply(500, { ok: false, error: String(error) })
      }
    }
    const archiveHandler = async (req, res) => {
      const reply = (code, body) => {
        res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify(body))
      }
      try {
        if ((req.method || 'GET').toUpperCase() !== 'POST') return reply(405, { ok: false, error: 'use POST' })
        const raw = await new Promise((resolve, reject) => {
          let size = 0
          const chunks = []
          req.on('data', (c) => {
            size += c.length
            if (size > 65536) { reject(new Error('body too large')); req.destroy(); return }
            chunks.push(c)
          })
          req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
          req.on('error', reject)
        })
        let ids = []
        if (raw.trim().length > 0) {
          const parsed = JSON.parse(raw)
          if (Array.isArray(parsed?.sessionIds)) ids = parsed.sessionIds.map(String)
        }
        const all = scanRiskySessions()
        const targets = ids.length === 0 ? all : all.filter((x) => ids.includes(x.sessionId))
        const results = []
        for (const item of targets) {
          const r = await archiveRiskySession(ctx, item)
          results.push({ sessionId: item.sessionId, workspace: item.workspace, ...r })
          appendLog('archive ' + item.sessionId + ': ' + (r.ok ? 'ok via ' + r.method : 'FAILED ' + r.error))
        }
        reply(200, { ok: true, archived: results.filter((r) => r.ok).length, results })
      } catch (error) {
        reply(500, { ok: false, error: String(error) })
      }
    }
    disposers.push(server.register({ kind: 'exact', path: RISKY_API_PATH, handler: listHandler }))
    disposers.push(server.register({ kind: 'exact', path: ARCHIVE_API_PATH, handler: archiveHandler }))
    return () => { for (const d of disposers) { if (typeof d === 'function') d() } }
  }, 'interrupted-resume: risky session API')

  return {
    scanNow: () => scanOnce(ctx, merged),
    config: merged,
  }
}

export {
  scanOnce, analyzeSessionLog, withinWindow, isInterruptedTail, DEFAULTS, stateDir, buildStatus,
  STATUS_API_PATH, findSessionLog, sessionLogSizeBytes, sessionLogMtimeMs,
  scanRiskySessions, riskySessionReason, archiveRoot, RISKY_API_PATH, ARCHIVE_API_PATH,
}
