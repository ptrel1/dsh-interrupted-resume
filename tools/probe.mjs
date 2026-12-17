/**
 * 离线探针：不启动 dsh，直接对真实 ~/.dsh/sessions 跑只读分析（与 host 同一套函数）。
 * 用法：node tools/probe.mjs            —— 扫描窗口内会话，统计官方续跑消息 + 待处理中断
 *       node tools/probe.mjs --inspect  —— 额外打印明细
 */
import { DEFAULTS, analyzeSessionLog, isInterruptedTail, findSessionLog } from '../lib/index.js'
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'

const HOME = process.env.DSH_HOME && process.env.DSH_HOME.length > 0 ? process.env.DSH_HOME : join(homedir(), '.dsh')
const SESSIONS = join(HOME, 'sessions')
const now = Date.now()
const WINDOW = Number(process.env.PROBE_WINDOW_MS ?? DEFAULTS.promptWindowMs)
const INSPECT = process.argv.includes('--inspect')

function walkDirs(dir) {
  const out = []
  for (const name of readdirSync(dir)) {
    const p = join(dir, name)
    let st
    try { st = statSync(p) } catch { continue }
    if (!st.isDirectory()) continue
    if (name.startsWith('session-')) out.push(name)
    else out.push(...walkDirs(p))
  }
  return out
}

const sessionIds = existsSync(SESSIONS) ? walkDirs(SESSIONS) : []
let scanned = 0
let officialSessions = 0
let officialTotal = 0
const pending = []
const officialHits = []

for (const sessionId of sessionIds) {
  const file = findSessionLog(sessionId)
  if (file === undefined) continue
  let size = 0
  let mtime = 0
  try { size = statSync(file).size; mtime = statSync(file).mtimeMs } catch { continue }
  if (size > DEFAULTS.maxSessionBytes) continue
  // 窗口：用日志 mtime 近似（list().updatedAt 需要 sessionController）
  if (now - mtime > WINDOW) continue
  const a = analyzeSessionLog(file)
  if (a === undefined) continue
  scanned++
  if (a.officialCount > 0) {
    officialSessions++
    officialTotal += a.officialCount
    officialHits.push({ sessionId, count: a.officialCount, lastAt: a.officialLastAt })
  }
  if (a.tail && isInterruptedTail(a.tail)) {
    pending.push({ sessionId, turn: a.tail.turn, kind: a.tail.kind, innerKind: a.tail.innerKind, time: a.tail.time, size })
  }
}

console.log('DSH_HOME     =', HOME)
console.log('window(ms)   =', WINDOW, '(' + (WINDOW / 3600000).toFixed(1) + 'h)')
console.log('sessions     =', sessionIds.length)
console.log('scanned      =', scanned)
console.log('official resumes seen in logs =', officialTotal, 'in', officialSessions, 'session(s)')
console.log('pending interrupted           =', pending.length)
if (INSPECT) {
  for (const h of officialHits.slice(0, 20)) console.log('  [official]', h.sessionId, 'x' + h.count, new Date(h.lastAt).toISOString())
  for (const p of pending.slice(0, 20)) console.log('  [pending] ', p.sessionId, 'turn', p.turn, p.kind, p.innerKind)
}
