// local-usage — dsh-go 合并「用量」面板：把 App 自带的「用量」弹层和
// 三方「用量与费用」插件合成一个界面。数据全部来自引擎已有服务，不重算。
//
//   本会话估算    — foldSession 按峰谷计价
//   预计下次请求  — tokenMeter.contextPressure
//   系统/工具/消息 — sessionProjections 的 contextBreakdown
//   本对话累计     — 会话事件累计 + 轮数
//   模型分项/峰谷 — foldSession
//   余额          — deepseekAccount.getBalance
export const name = 'dsh-go-usage-panel'

const TICK_MS = 3000
const BALANCE_TTL_MS = 5 * 60 * 1000
const RATES = { input: 2, cacheRead: 0.04, output: 8 } // CNY / 1M peak tokens
const HALF = 0.5

function service(ctx, key) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(key, false) : undefined
  } catch {
    return undefined
  }
}

const num = (value) => {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : 0
}

const totalOf = (b) => b.uncachedInput + b.cacheRead + b.cacheWrite + b.output

/** 北京高峰：工作日 09–12、14–18，其余半价。 */
function tierAt(time) {
  const t = typeof time === 'number' && Number.isFinite(time) ? time : Date.now()
  const d = new Date(t + 8 * 60 * 60 * 1000)
  const day = d.getUTCDay()
  if (day === 0 || day === 6) return 'off'
  const minutes = d.getUTCHours() * 60 + d.getUTCMinutes()
  const peak = (minutes >= 9 * 60 && minutes < 12 * 60) || (minutes >= 14 * 60 && minutes < 18 * 60)
  return peak ? 'peak' : 'off'
}

function streamUsage(stream) {
  if (!Array.isArray(stream)) return null
  for (let i = stream.length - 1; i >= 0; i -= 1) {
    const r = stream[i]
    if (r?.type === 'chunk' && r.chunk?.type === 'usage' && r.chunk.usage) return r.chunk.usage
  }
  return null
}

function usageOf(event) {
  if (event === null || typeof event !== 'object') return null
  const data = event.data ?? {}
  if (event.type === 'assistant/chunk') {
    const chunk = data.chunk
    if (!chunk || chunk.type !== 'usage' || !chunk.usage) return null
    return { turn: data.turn, step: data.step, time: event.time, usage: chunk.usage }
  }
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return null
  const usage = data.usage ?? streamUsage(data.stream)
  if (!usage) return null
  return { turn: data.turn, step: data.step, time: event.time, usage }
}

const bucketsOf = (usage) => ({
  uncachedInput: num(usage.inputTokens ?? usage.uncachedInputTokens),
  cacheRead: num(usage.cacheReadTokens),
  cacheWrite: num(usage.cacheWriteTokens),
  output: num(usage.outputTokens)
})

function addTotals(totals, b, sign) {
  totals.uncachedInput = Math.max(0, totals.uncachedInput + sign * b.uncachedInput)
  totals.cacheRead = Math.max(0, totals.cacheRead + sign * b.cacheRead)
  totals.cacheWrite = Math.max(0, totals.cacheWrite + sign * b.cacheWrite)
  totals.output = Math.max(0, totals.output + sign * b.output)
  totals.requests = Math.max(0, totals.requests + sign)
}

const bucketKey = (rec) => `${rec.provider ?? ''}\u0000${rec.model ?? ''}\u0000${rec.tier}`

function addBucket(map, rec, sign) {
  const key = bucketKey(rec)
  const prev = map.get(key)
  const next = {
    provider: rec.provider ?? null,
    model: rec.model ?? null,
    tier: rec.tier,
    uncachedInput: Math.max(0, (prev?.uncachedInput ?? 0) + sign * rec.uncachedInput),
    cacheRead: Math.max(0, (prev?.cacheRead ?? 0) + sign * rec.cacheRead),
    cacheWrite: Math.max(0, (prev?.cacheWrite ?? 0) + sign * rec.cacheWrite),
    output: Math.max(0, (prev?.output ?? 0) + sign * rec.output)
  }
  if (totalOf(next) === 0) map.delete(key)
  else map.set(key, next)
}

function costOfBucket(b) {
  const factor = b.tier === 'off' ? HALF : 1
  const input = (b.uncachedInput + b.cacheWrite) * RATES.input
  const cacheRead = b.cacheRead * RATES.cacheRead
  const output = b.output * RATES.output
  return ((input + cacheRead + output) / 1e6) * factor
}

function savedOfBucket(b) {
  const factor = b.tier === 'off' ? HALF : 1
  return Math.max(0, b.cacheRead * (RATES.input - RATES.cacheRead)) / 1e6 * factor
}

function foldSession(session) {
  const out = {
    uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, requests: 0,
    tokens: 0, cost: 0, saved: 0, cacheHit: null, turns: 0,
    peakTokens: 0, offTokens: 0, models: []
  }
  if (!session || typeof session.snapshotEvents !== 'function') return out

  let events
  try {
    events = session.snapshotEvents()
  } catch {
    return out
  }
  if (!Array.isArray(events)) return out

  const totals = { uncachedInput: 0, cacheRead: 0, cacheWrite: 0, output: 0, requests: 0 }
  const buckets = new Map()
  const turns = new Set()
  let last = null
  let origin = null
  let contextWindow = null
  let lastPrompt = null

  for (const event of events) {
    try {
      if (Number.isInteger(event?.data?.turn)) turns.add(event.data.turn)
      if (event.type === 'request/header') {
        const config = event.data?.header?.config
        if (config && typeof config.model === 'string' && config.model !== '') {
          origin = { provider: config.provider ?? null, model: config.model }
        }
        continue
      }
      if (event.type === 'request/context') {
        const data = event.data ?? {}
        if (typeof data.contextWindow === 'number' && data.contextWindow > 0) contextWindow = data.contextWindow
        if (typeof data.model === 'string' && data.model !== '') {
          origin = { provider: data.provider ?? null, model: data.model }
        }
        continue
      }
      if (event.type === 'llm/retry-started') {
        if (last && last.turn === event.data?.turn && last.step === event.data?.step) last = null
        continue
      }
      const sample = usageOf(event)
      if (!sample) continue
      if (!Number.isInteger(sample.turn) || !Number.isInteger(sample.step)) continue
      const b = bucketsOf(sample.usage)
      if (totalOf(b) === 0) continue
      const rec = {
        turn: sample.turn, step: sample.step,
        time: typeof sample.time === 'number' ? sample.time : null,
        provider: origin?.provider ?? null, model: origin?.model ?? null,
        tier: tierAt(typeof sample.time === 'number' ? sample.time : Date.now()),
        ...b
      }
      if (last && last.turn === rec.turn && last.step === rec.step) {
        addTotals(totals, last, -1); addBucket(buckets, last, -1)
      }
      addTotals(totals, rec, 1); addBucket(buckets, rec, 1)
      last = rec
      lastPrompt = b.uncachedInput + b.cacheRead + b.cacheWrite
    } catch {
      /* malformed event must never break the panel */
    }
  }

  out.uncachedInput = totals.uncachedInput
  out.cacheRead = totals.cacheRead
  out.cacheWrite = totals.cacheWrite
  out.output = totals.output
  out.requests = totals.requests
  out.tokens = totalOf(totals)
  out.turns = turns.size
  out.contextWindow = contextWindow
  out.lastPrompt = lastPrompt

  const inputBase = totals.uncachedInput + totals.cacheRead + totals.cacheWrite
  out.cacheHit = inputBase > 0 ? (totals.cacheRead / inputBase) * 100 : null

  const models = new Map()
  for (const bucket of buckets.values()) {
    out.cost += costOfBucket(bucket)
    out.saved += savedOfBucket(bucket)
    if (bucket.tier === 'off') out.offTokens += totalOf(bucket)
    else out.peakTokens += totalOf(bucket)
    const name = bucket.model ?? '未知模型'
    const m = models.get(name) ?? { name, tokens: 0, cost: 0 }
    m.tokens += totalOf(bucket)
    m.cost += costOfBucket(bucket)
    models.set(name, m)
  }
  out.models = [...models.values()].sort((a, b) => b.cost - a.cost)
  return out
}

// ── engine-provided context: pressure + 系统/工具/消息 breakdown ─────────────
function contextPressure(ctx, session) {
  const tm = service(ctx, 'tokenMeter')
  if (tm && typeof tm.contextPressure === 'function') {
    try {
      return tm.contextPressure(session) ?? {}
    } catch {}
  }
  return {}
}

function contextBreakdown(ctx, session) {
  const sp = service(ctx, 'sessionProjections')
  if (sp && typeof sp.stateOf === 'function') {
    try {
      return sp.stateOf(session, 'contextBreakdown')?.breakdown ?? {}
    } catch {}
  }
  // 回退：sessionProjections 老 API 或缺失时为空，不影响其余分项
  return {}
}

// ── formatting ───────────────────────────────────────────────────────────────
function fmtMoney(value) {
  const n = Number(value) || 0
  if (n === 0) return '¥0.00'
  if (n < 0.01) return '¥' + n.toFixed(4)
  if (n < 1) return '¥' + n.toFixed(3)
  return '¥' + n.toFixed(2)
}
function fmtCostShort(value) {
  const n = Number(value) || 0
  if (n === 0) return '¥0'
  if (n < 0.01) return '¥' + n.toFixed(3)
  return '¥' + n.toFixed(2)
}
function fmtTokens(value) {
  const n = Number(value) || 0
  if (n >= 1e6) return (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, '') + 'M'
  if (n >= 1e3) return (n / 1e3).toFixed(n >= 1e5 ? 0 : 1).replace(/\.0$/, '') + 'K'
  return String(Math.round(n))
}
function fmtExact(value) {
  return Math.round(Number(value) || 0).toLocaleString('en-US')
}
function fmtPct(value) {
  if (value === null || value === undefined) return '—'
  const n = Number(value) || 0
  return (n >= 10 ? n.toFixed(0) : n.toFixed(1)) + '%'
}
function fmtBalance(amount, currency) {
  const symbol = currency === 'USD' ? '$' : currency === 'CNY' || !currency ? '¥' : currency + ' '
  const n = Math.abs(Number(amount) || 0)
  const text = n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
  return (Number(amount) < 0 ? '-' : '') + symbol + text
}
function fmtBalanceShort(amount, currency) {
  const symbol = currency === 'USD' ? '$' : '¥'
  const n = Math.abs(Number(amount) || 0)
  if (n >= 10) return symbol + n.toFixed(0)
  if (n >= 1) return symbol + n.toFixed(1)
  return symbol + n.toFixed(2)
}

// ── account balance ─────────────────────────────────────────────────────────
const balanceState = { at: 0, text: '—', amount: null, currency: 'CNY', tone: undefined }
let balanceInflight = null

function normalizeBalance(value) {
  if (!value || value.status !== 'ready' || !Array.isArray(value.value)) return null
  const wallets = value.value
    .map((w) => ({ currency: w?.currency, amount: Number(w?.balance) }))
    .filter((w) => Number.isFinite(w.amount))
  if (wallets.length === 0) return null
  const chosen = wallets.find((w) => w.currency === 'CNY') ?? wallets[0]
  const gift = (Array.isArray(value.bonusWallets) ? value.bonusWallets : [])
    .filter((w) => w?.currency === chosen.currency)
    .reduce((sum, w) => sum + (Number(w?.balance) || 0), 0)
  return { amount: chosen.amount + gift, currency: chosen.currency }
}

function refreshBalance(ctx, caps) {
  const account = service(ctx, 'deepseekAccount')
  if (!account || typeof account.getBalance !== 'function') return Promise.resolve()
  if (Date.now() - balanceState.at < BALANCE_TTL_MS) return Promise.resolve()
  if (balanceInflight) return balanceInflight
  const client = {
    version: '0.2.1',
    locale: caps?.locale || 'zh-CN',
    timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60
  }
  balanceInflight = Promise.resolve(account.getBalance(client))
    .then((value) => {
      const picked = normalizeBalance(value)
      balanceState.at = Date.now()
      if (picked === null) return
      balanceState.amount = picked.amount
      balanceState.currency = picked.currency
      balanceState.text = fmtBalance(picked.amount, picked.currency)
      balanceState.tone = picked.amount < 1 ? 'bad' : picked.amount < 5 ? 'warn' : undefined
    })
    .catch(() => { balanceState.at = Date.now() })
    .finally(() => { balanceInflight = null })
  return balanceInflight
}

// ── data assembly ───────────────────────────────────────────────────────────
let usageCache = { sessionId: null, at: 0, value: null, ctx: null }

function compute(ctx, sessionId) {
  const now = Date.now()
  if (usageCache.sessionId === sessionId && usageCache.ctx === ctx && now - usageCache.at < 1000) return usageCache.value
  const sessions = service(ctx, 'sessions')
  const session = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined
  const usage = foldSession(session)
  const pressure = contextPressure(ctx, session)
  const breakdown = contextBreakdown(ctx, session)
  const value = { usage, session, pressure, breakdown }
  usageCache = { sessionId, at: now, value, ctx }
  return value
}

function panelData(computed) {
  const u = computed.usage
  // 预计下次请求：优先 tokenMeter 的 pressure，回退到 lastPrompt/contextWindow
  const window0 = Number(u?.contextWindow) > 0 ? u.contextWindow : (computed.pressure?.contextWindow ?? null)
  const prompt0 = Number(computed.pressure?.pressureTokens) > 0
    ? computed.pressure.pressureTokens
    : (Number(u?.lastPrompt) > 0 ? u.lastPrompt : null)
  const pct = (prompt0 !== null && window0) ? Math.min(100, (prompt0 / window0) * 100) : null
  const b = computed.breakdown
  const sysT = Number(b?.systemTokens) > 0 ? b.systemTokens : 0
  const toolT = Number(b?.toolsTokens) > 0 ? b.toolsTokens : 0
  const msgT = Number(b?.messageTokens) > 0 ? b.messageTokens : 0

  const inputTotal = (u?.uncachedInput ?? 0) + (u?.cacheRead ?? 0) + (u?.cacheWrite ?? 0)
  const contextBreakdownRows = [
    ['系统', fmtTokens(sysT)],
    ['工具', fmtTokens(toolT)],
    ['消息', fmtTokens(msgT)]
  ]

  return {
    cost: fmtMoney(u?.cost ?? 0),
    contextPct: pct === null ? 0 : Math.round(pct),
    contextText: (prompt0 !== null && window0)
      ? `${fmtTokens(prompt0)} / ${fmtTokens(window0)}`
      : '等待请求',
    contextTone: pct === null ? 'info' : pct >= 85 ? 'bad' : pct >= 60 ? 'warn' : 'good',
    contextBreakdown: contextBreakdownRows,
    inputTokens: fmtTokens(inputTotal),
    outputTokens: fmtTokens(u?.output ?? 0),
    cacheHit: fmtPct(u?.cacheHit ?? null),
    turns: String(u?.turns ?? 0),
    breakdown: [
      ['未缓存输入', fmtExact(u?.uncachedInput ?? 0)],
      ['缓存读取', fmtExact(u?.cacheRead ?? 0)],
      ['缓存写入', fmtExact(u?.cacheWrite ?? 0)],
      ['输出', fmtExact(u?.output ?? 0)]
    ],
    modelRows: (u?.models?.length === 0)
      ? [['暂无模型', '—', '—']]
      : (u?.models ?? []).slice(0, 8).map((m) => [m.name, fmtTokens(m.tokens), fmtMoney(m.cost)]),
    tiers: [
      ['高峰 tokens', fmtTokens(u?.peakTokens ?? 0)],
      ['空闲 tokens', fmtTokens(u?.offTokens ?? 0)],
      ['计费请求', `${u?.requests ?? 0} 次`],
      ['缓存节省', fmtMoney(u?.saved ?? 0)]
    ],
    balance: balanceState.text,
    balanceTone: balanceState.tone
  }
}

function summaryText(computed) {
  const d = panelData(computed)
  const lines = [
    '用量（合并）',
    `费用：${d.cost} CNY`,
    `上下文：${d.contextText}（${d.contextPct}%）`,
    `累计输入：${d.inputTokens} · 输出：${d.outputTokens} · 缓存命中：${d.cacheHit} · 共 ${d.turns} 轮`,
    `账户余额：${d.balance}`,
    '估算值，以官方账单为准。'
  ]
  return lines.join('\n')
}

const VIEW = {
  type: 'stack',
  title: '用量',
  children: [
    {
      type: 'metric',
      label: '本会话估算',
      value: { $: 'data.cost' },
      caption: 'CNY · 以官方账单为准'
    },
    {
      type: 'progress',
      label: '预计下次请求',
      value: { $: 'data.contextPct' },
      max: 100,
      caption: { $: 'data.contextText' },
      tone: { $: 'data.contextTone' }
    },
    { type: 'keyValue', items: { $: 'data.contextBreakdown' } },
    {
      type: 'row',
      children: [
        { type: 'metric', label: '累计输入', value: { $: 'data.inputTokens' } },
        { type: 'metric', label: '输出', value: { $: 'data.outputTokens' } },
        { type: 'metric', label: '缓存命中', value: { $: 'data.cacheHit' } },
        { type: 'metric', label: '轮次', value: { $: 'data.turns' } }
      ]
    },
    { type: 'keyValue', items: { $: 'data.breakdown' } },
    {
      type: 'table',
      columns: ['模型', 'tokens', '费用'],
      rows: { $: 'data.modelRows' }
    },
    { type: 'keyValue', items: { $: 'data.tiers' } },
    {
      type: 'metric',
      label: '账户余额',
      value: { $: 'data.balance' },
      tone: { $: 'data.balanceTone' }
    },
    {
      type: 'callout',
      text: '估算值，以官方账单为准；空闲时段按高峰价 50% 计。「去充值 / 低余额提醒」在 App 用量面板里设置。',
      tone: 'info'
    }
  ]
}

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.panel('usage', {
      view: () => VIEW,
      data: (scope, emit, caps) => {
        let stopped = false
        const push = () => {
          if (stopped) return
          emit(panelData(compute(ctx, scope.sessionId)))
        }
        const tick = () => {
          push()
          void refreshBalance(ctx, caps).then(push)
        }
        tick()
        const timer = setInterval(tick, TICK_MS)
        return () => { stopped = true; clearInterval(timer) }
      }
    })
  })
}