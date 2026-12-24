import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { createEastmoneyMarketDataProvider } from '#core/market-data-eastmoney-provider'
import type { DailyBar, MarketResearchProviders, PythonAnalysisResult } from '#core/market-research-service'
import { createHttpReportProvider } from '#core/report-http-provider'

export const MARKET_RESEARCH_APP_ID = 'market-research'

export type ResearchAgreement = {
  id: string
  text: string
  source: 'human' | 'agent' | 'application'
  createdAt: string
}

export type ResearchGoal = {
  schemaVersion: 1
  goalId: string
  statement: string
  ticker?: string
  reportUrls: string[]
  agreements: ResearchAgreement[]
  revision: number
  updatedAt: string
  updatedBy: 'human' | 'agent' | 'application'
}

export type ResearchPageSpec = {
  pageId: string
  route: string
  title: string
  sections: string[]
}

export type ShapedResearchApplication = {
  schemaVersion: 1
  appId: typeof MARKET_RESEARCH_APP_ID
  name: string
  description: string
  versionId: string
  versionNumber: number
  goalId: string
  goalRevision: number
  pages: ResearchPageSpec[]
  rules: string[]
  schedule: { mode: 'application'; intervalMs: number }
  shapedAt: string
  shapedBy: 'agent'
}

export type ResearchRunTrigger = 'schedule' | 'application' | 'agent' | 'startup'

export type ResearchApplicationRun = {
  runId: string
  trigger: ResearchRunTrigger
  status: 'succeeded' | 'partial'
  startedAt: string
  completedAt: string
  goalId: string
  goalRevision: number
  goalStatement: string
  ticker?: string
  versionId: string
  summary: string
  metrics: Record<string, number | string>
  recommendation: PythonAnalysisResult['recommendation']
  missing: string[]
  pagePath: string
  pageUrl?: string
  pageFileUrl: string
  agreementsApplied: string[]
  rulesApplied: string[]
}

export type ResearchAgentKind = 'missing_data' | 'rule_change' | 'reanalyze' | 'other'

export type ResearchAgentRequest = {
  kind: ResearchAgentKind
  text: string
  goal?: ResearchGoal
  pageUrl?: string
}

export type ResearchAgentResponse = {
  started: boolean
  queued: boolean
  commandId?: string
  detail: string
}

export type MarketResearchLoopView = {
  goal: ResearchGoal | null
  application: Pick<ShapedResearchApplication, 'versionId' | 'versionNumber' | 'name' | 'rules' | 'pages' | 'goalRevision'> | null
  latest: Pick<ResearchApplicationRun, 'runId' | 'status' | 'summary' | 'pageUrl' | 'pageFileUrl' | 'missing' | 'versionId' | 'ticker' | 'completedAt'> | null
  pageUrl?: string
  pageFileUrl?: string
  serving: boolean
}

const DEFAULT_INTERVAL_MS = 15 * 60 * 1000
const applications = new Map<string, MarketResearchApplication>()

function directoryFor(projectPath: string): string {
  return path.join(path.resolve(projectPath), '.capybara', 'applications', 'market-research')
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch {
    return undefined
  }
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  fs.renameSync(temporary, file)
}

function escapeHtml(value: unknown): string {
  return String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;')
}

export function extractTicker(statement: string): string | undefined {
  return statement.match(/(?:^|\D)(\d{6})(?:\D|$)/)?.[1]
}

export function extractReportUrls(statement: string): string[] {
  return [...statement.matchAll(/https?:\/\/\S+/giu)].map((match) => match[0].replace(/[),.;]+$/u, ''))
}

function dateWindow(today: string): { startDate: string; endDate: string } {
  const end = new Date(`${today.slice(0, 10)}T00:00:00.000Z`)
  const start = new Date(end)
  start.setUTCDate(start.getUTCDate() - 29)
  return { startDate: start.toISOString().slice(0, 10), endDate: end.toISOString().slice(0, 10) }
}

export function loadResearchGoal(projectPath: string): ResearchGoal | null {
  const value = readJson<ResearchGoal>(path.join(directoryFor(projectPath), 'goal.json'))
  if (!value || value.schemaVersion !== 1 || typeof value.statement !== 'string') return null
  return value
}

export function researchContextEntryId(projectPath: string): string | undefined {
  return readJson<{ entryId?: string }>(path.join(directoryFor(projectPath), 'context-entry.json'))?.entryId
}

export function rememberResearchContextEntry(projectPath: string, entryId: string, sourceId: string): void {
  writeJson(path.join(directoryFor(projectPath), 'context-entry.json'), { entryId, sourceId, updatedAt: new Date().toISOString() })
}

export function setResearchGoal(projectPath: string, input: {
  statement: string
  ticker?: string
  reportUrls?: string[]
  updatedBy: ResearchGoal['updatedBy']
  now?: string
}): ResearchGoal {
  const statement = input.statement.trim()
  if (!statement) throw new Error('research goal statement is required')
  const now = input.now ?? new Date().toISOString()
  const current = loadResearchGoal(projectPath)
  const ticker = input.ticker ?? extractTicker(statement) ?? current?.ticker
  const reportUrls = input.reportUrls ?? (extractReportUrls(statement).length ? extractReportUrls(statement) : current?.reportUrls ?? [])
  const unchanged = current
    && current.statement === statement
    && current.ticker === ticker
    && JSON.stringify(current.reportUrls) === JSON.stringify(reportUrls)
  if (unchanged && current) return current
  const goal: ResearchGoal = {
    schemaVersion: 1,
    goalId: current?.goalId ?? `goal:${randomUUID()}`,
    statement,
    ...(ticker ? { ticker } : {}),
    reportUrls,
    agreements: current?.agreements ?? [],
    revision: (current?.revision ?? 0) + 1,
    updatedAt: now,
    updatedBy: input.updatedBy,
  }
  writeJson(path.join(directoryFor(projectPath), 'goal.json'), goal)
  return goal
}

export function addResearchAgreement(projectPath: string, input: {
  text: string
  source: ResearchAgreement['source']
  now?: string
}): ResearchGoal {
  const text = input.text.trim()
  if (!text) throw new Error('research agreement text is required')
  const current = loadResearchGoal(projectPath)
  if (!current) throw new Error('research goal must exist before an agreement is recorded')
  if (current.agreements.some((item) => item.text === text)) return current
  const now = input.now ?? new Date().toISOString()
  const goal: ResearchGoal = {
    ...current,
    agreements: [...current.agreements, { id: `agreement:${randomUUID()}`, text, source: input.source, createdAt: now }],
    revision: current.revision + 1,
    updatedAt: now,
    updatedBy: input.source,
  }
  writeJson(path.join(directoryFor(projectPath), 'goal.json'), goal)
  return goal
}

export function readMarketResearchLoopView(projectPath: string): MarketResearchLoopView {
  const goal = loadResearchGoal(projectPath)
  const application = loadShapedResearchApplication(projectPath)
  const latest = readJson<ResearchApplicationRun>(path.join(directoryFor(projectPath), 'state', 'latest.json')) ?? null
  return {
    goal,
    application: application ? {
      versionId: application.versionId,
      versionNumber: application.versionNumber,
      name: application.name,
      rules: application.rules,
      pages: application.pages,
      goalRevision: application.goalRevision,
    } : null,
    latest: latest ? {
      runId: latest.runId,
      status: latest.status,
      summary: latest.summary,
      pageUrl: latest.pageUrl,
      pageFileUrl: latest.pageFileUrl,
      missing: latest.missing,
      versionId: latest.versionId,
      ticker: latest.ticker,
      completedAt: latest.completedAt,
    } : null,
    ...(latest?.pageUrl ? { pageUrl: latest.pageUrl } : {}),
    ...(latest?.pageFileUrl ? { pageFileUrl: latest.pageFileUrl } : {}),
    serving: false,
  }
}

export function loadShapedResearchApplication(projectPath: string): ShapedResearchApplication | null {
  const value = readJson<ShapedResearchApplication>(path.join(directoryFor(projectPath), 'application.json'))
  if (!value || value.appId !== MARKET_RESEARCH_APP_ID || !Array.isArray(value.pages)) return null
  return value
}

function defaultPages(goal: ResearchGoal, rules: string[]): ResearchPageSpec[] {
  const sections = ['goal', 'agreements', 'summary', 'data', ...behaviorSections(rules, goal.agreements.map((item) => item.text))]
  return [{
    pageId: 'overview',
    route: '/',
    title: goal.ticker ? `${goal.ticker} 行情研究` : '行情研究',
    sections: [...new Set(sections)],
  }]
}

function behaviorSections(rules: readonly string[], agreements: readonly string[]): string[] {
  const text = [...rules, ...agreements].join('\n')
  const sections: string[] = []
  if (/成交量|volume/iu.test(text)) sections.push('volume')
  if (/下跌|跌幅|drawdown/iu.test(text)) sections.push('decline')
  return sections
}

export function shapeResearchApplication(projectPath: string, input: {
  name?: string
  description?: string
  pages?: ResearchPageSpec[]
  rules?: string[]
  intervalMs?: number
  now?: string
} = {}): ShapedResearchApplication {
  const goal = loadResearchGoal(projectPath)
  if (!goal) throw new Error('research goal must exist before the application is shaped')
  const previous = loadShapedResearchApplication(projectPath)
  const rules = input.rules ?? previous?.rules ?? []
  const pages = input.pages?.length ? input.pages : (previous?.pages.length ? previous.pages : defaultPages(goal, rules))
  const versionNumber = (previous?.versionNumber ?? 0) + 1
  const shaped: ShapedResearchApplication = {
    schemaVersion: 1,
    appId: MARKET_RESEARCH_APP_ID,
    name: input.name?.trim() || previous?.name || (goal.ticker ? `${goal.ticker} 行情研究` : '行情研究'),
    description: input.description?.trim() || `由 Agent 按研究目标「${goal.statement}」维护的项目应用。`,
    versionId: `v${versionNumber}`,
    versionNumber,
    goalId: goal.goalId,
    goalRevision: goal.revision,
    pages: pages.map((page) => ({
      pageId: page.pageId,
      route: page.route || '/',
      title: page.title,
      sections: page.sections?.length ? [...page.sections] : ['goal', 'summary'],
    })),
    rules,
    schedule: { mode: 'application', intervalMs: input.intervalMs ?? previous?.schedule.intervalMs ?? DEFAULT_INTERVAL_MS },
    shapedAt: input.now ?? new Date().toISOString(),
    shapedBy: 'agent',
  }
  writeJson(path.join(directoryFor(projectPath), 'application.json'), shaped)
  return shaped
}

export function researchContextBody(goal: ResearchGoal, run?: Pick<ResearchApplicationRun, 'summary' | 'pageUrl' | 'pageFileUrl' | 'versionId' | 'missing'>): string {
  const agreements = goal.agreements.length ? goal.agreements.map((item) => `- ${item.text}`).join('\n') : '- （尚无额外约定）'
  const outcome = run
    ? `最近结果（${run.versionId}）：${run.summary}${run.missing.length ? `；待处理：${run.missing.join(', ')}` : ''}\n页面：${run.pageUrl ?? run.pageFileUrl}`
    : '最近结果：应用尚未完成本轮产出。'
  return [
    `研究目标（修订 ${goal.revision}）：${goal.statement}`,
    goal.ticker ? `标的：${goal.ticker}` : '标的：尚未指定',
    '约定：',
    agreements,
    outcome,
  ].join('\n')
}

export function declineDays(bars: readonly DailyBar[]): Array<{ date: string; previousClose: number; close: number }> {
  const days: Array<{ date: string; previousClose: number; close: number }> = []
  for (let index = 1; index < bars.length; index += 1) {
    const previous = bars[index - 1]!
    const current = bars[index]!
    if (Number.isFinite(previous.close) && Number.isFinite(current.close) && current.close < previous.close) {
      days.push({ date: current.date, previousClose: previous.close, close: current.close })
    }
  }
  return days
}

export function researchAgreementClauses(statement: string): string[] {
  return statement.split(/[，,。；;\n]/u).map((part) => part.trim()).filter((part) => /下跌时|约定/u.test(part))
}

export function analyzeResearchSeries(input: {
  ticker?: string
  bars: DailyBar[]
  rules: readonly string[]
  agreements: readonly string[]
  goalStatement?: string
}): { summary: string; metrics: Record<string, number | string>; recommendation: PythonAnalysisResult['recommendation']; sections: string[]; declineDays: Array<{ date: string; previousClose: number; close: number }> } {
  const closes = input.bars.map((bar) => bar.close).filter((value) => Number.isFinite(value))
  const volumes = input.bars.map((bar) => bar.volume).filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
  const periodReturn = closes.length >= 2 && closes[0] !== 0 ? (closes.at(-1)! - closes[0]!) / closes[0]! : undefined
  const volumeChange = volumes.length >= 2 && volumes[0] !== 0 ? (volumes.at(-1)! - volumes[0]!) / volumes[0]! : undefined
  const sections = behaviorSections(input.rules, [...input.agreements, input.goalStatement ?? ''])
  const markedDeclines = declineDays(input.bars)
  const declining = markedDeclines.length > 0 || (periodReturn !== undefined && periodReturn < 0)
  const stance: PythonAnalysisResult['recommendation']['stance'] = input.bars.length === 0
    ? 'insufficient_evidence'
    : sections.includes('decline') && declining
      ? 'negative'
      : 'neutral'
  const metrics: Record<string, number | string> = { barCount: input.bars.length }
  if (periodReturn !== undefined) metrics.periodReturn = `${(periodReturn * 100).toFixed(2)}%`
  if (volumeChange !== undefined) metrics.volumeChange = `${(volumeChange * 100).toFixed(2)}%`
  const rationale = [
    input.ticker ? `标的 ${input.ticker} 的页面由应用自己写出。` : '研究目标还没有证券代码。',
    periodReturn === undefined ? '日线不足以计算区间涨跌。' : `区间涨跌 ${metrics.periodReturn}。`,
  ]
  if (sections.includes('volume')) rationale.push(volumeChange === undefined ? '约定要求关注成交量，但序列里没有可比较的成交量。' : `约定要求关注成交量，区间成交量变化 ${metrics.volumeChange}。`)
  if (sections.includes('decline')) {
    rationale.push(markedDeclines.length
      ? `约定要求下跌时在页面标注下跌。下跌日：${markedDeclines.map((day) => `${day.date} 收盘 ${day.close}，低于前收 ${day.previousClose}`).join('；')}。`
      : declining ? '约定要求下跌时在页面标注下跌。' : '约定要求下跌时标注，本段没有下跌。')
  }
  if (markedDeclines.length) metrics.declineDays = markedDeclines.length
  return {
    summary: rationale.join(''),
    metrics,
    sections,
    declineDays: markedDeclines,
    recommendation: {
      disposition: 'for_review',
      stance,
      rationale,
      risks: ['页面结论只供人工复核。'],
      uncertainties: input.bars.length ? ['行情源覆盖与复权方式未在本页展开。'] : ['缺少可用日线。'],
    },
  }
}

export function renderResearchPage(input: {
  goal: ResearchGoal
  application: ShapedResearchApplication
  run: ResearchApplicationRun
  bars: DailyBar[]
}): string {
  const analysis = analyzeResearchSeries({
    ticker: input.goal.ticker,
    bars: input.bars,
    rules: input.application.rules,
    agreements: input.goal.agreements.map((item) => item.text),
    goalStatement: input.goal.statement,
  })
  const requested = new Set(input.application.pages.flatMap((page) => page.sections))
  const rows = input.bars.slice(-30).map((bar) => `<tr><td>${escapeHtml(bar.date)}</td><td>${bar.open}</td><td>${bar.high}</td><td>${bar.low}</td><td>${bar.close}</td><td>${bar.volume ?? ''}</td></tr>`).join('')
  const agreements = input.goal.agreements.map((item) => `<li>${escapeHtml(item.text)}</li>`).join('') || '<li>尚无额外约定</li>'
  const pages = input.application.pages.map((page) => `<li>${escapeHtml(page.title)} <small>${page.sections.map((section) => escapeHtml(section)).join(' / ')}</small></li>`).join('')
  const volumeBlock = requested.has('volume') || analysis.sections.includes('volume')
    ? `<section id="section-volume" class="card"><h2>成交量</h2><p>${escapeHtml(analysis.metrics.volumeChange ?? '没有可比较的成交量')}</p></section>`
    : ''
  const declineBlock = requested.has('decline') || analysis.sections.includes('decline')
    ? `<section id="section-decline" class="card"><h2>下跌标注</h2><p>${analysis.declineDays.length ? '下跌' : analysis.recommendation.stance === 'negative' ? '下跌' : '本段未标注下跌'}</p>${analysis.declineDays.length ? `<ul>${analysis.declineDays.map((day) => `<li>${escapeHtml(day.date)} 收盘 ${day.close}，低于前收 ${day.previousClose}</li>`).join('')}</ul>` : ''}</section>`
    : ''
  const missing = input.run.missing.length ? `<p class="missing">待处理：${escapeHtml(input.run.missing.join('、'))}</p>` : ''
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(input.application.name)}</title><style>body{font-family:Segoe UI,Microsoft YaHei,sans-serif;margin:0;background:#eef3f3;color:#18383e}main{max-width:980px;margin:0 auto;padding:28px}header,.card{background:#fff;border:1px solid #d5e1e2;border-radius:10px;padding:18px;margin-bottom:14px}h1{margin:4px 0;font-size:26px}.eyebrow{color:#0c766e;font-size:12px;font-weight:700}.muted{color:#6d7c80;font-size:12px}table{width:100%;border-collapse:collapse;font-size:12px}td,th{padding:6px;border-bottom:1px solid #edf1f1;text-align:right}td:first-child,th:first-child{text-align:left}button{margin:0 8px 8px 0;padding:8px 12px;border-radius:8px;border:1px solid #0c766e;background:#0c766e;color:#fff;cursor:pointer}textarea{width:100%;min-height:72px;box-sizing:border-box}#agent-status{min-height:1.2em}</style></head><body data-app="${MARKET_RESEARCH_APP_ID}" data-goal-revision="${input.goal.revision}" data-version="${escapeHtml(input.application.versionId)}"><main><header><div class="eyebrow">项目应用 · ${escapeHtml(input.application.versionId)} · 应用自行产出</div><h1>${escapeHtml(input.application.name)}</h1><p>${escapeHtml(input.goal.statement)}</p><p class="muted">人从这一页看结果。聊天只负责调整目标。</p></header><section id="section-goal" class="card"><h2>研究目标</h2><p data-goal>${escapeHtml(input.goal.statement)}</p>${input.goal.ticker ? `<p>标的 ${escapeHtml(input.goal.ticker)}</p>` : '<p>尚未指定证券代码</p>'}${missing}</section><section id="section-agreements" class="card"><h2>约定</h2><ul>${agreements}</ul></section><section id="section-summary" class="card"><h2>分析</h2><p data-summary>${escapeHtml(input.run.summary)}</p><p>立场：${escapeHtml(analysis.recommendation.stance)}（待人工复核）</p><ul>${input.application.pages.length ? pages : ''}</ul></section>${volumeBlock}${declineBlock}<section id="section-data" class="card"><h2>日线</h2>${rows ? `<table><thead><tr><th>日期</th><th>开盘</th><th>最高</th><th>最低</th><th>收盘</th><th>成交量</th></tr></thead><tbody>${rows}</tbody></table>` : '<p>这一轮没有写入日线。</p>'}</section><section class="card"><h2>交给应用 / 呼叫 Agent</h2><p class="muted">下面的动作由应用页面发起，不是宿主上的一次性研究按钮。</p><button type="button" id="run-again">再跑一轮</button><button type="button" id="call-missing">缺数据，呼叫 Agent</button><button type="button" id="call-rule">要改规则，呼叫 Agent</button><button type="button" id="call-again">请 Agent 再分析</button><textarea id="call-text" placeholder="补充要 Agent 处理的说明"></textarea><p id="agent-status"></p></section></main><script>const status=document.querySelector('#agent-status');async function readState(){const response=await fetch('/api/state',{cache:'no-store'});return response.ok?response.json():{}}async function post(url,body){status.textContent='处理中…';const before=await readState();const response=await fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});const payload=await response.json().catch(()=>({}));if(!response.ok){status.textContent=payload.error||('请求失败 '+response.status);return}if(url.endsWith('/api/run')){location.reload();return}status.textContent=payload.detail||(payload.started?'Agent 运行已启动':'应用已记下请求');if(!url.endsWith('/api/call-agent'))return;const started=Date.now();while(Date.now()-started<30000){await new Promise((resolve)=>setTimeout(resolve,400));const state=await readState();if(state&&(state.goal?.revision!==before.goal?.revision||state.latest?.runId!==before.latest?.runId||state.application?.versionId!==before.application?.versionId)){location.reload();return}}status.textContent=(payload.detail||'Agent 运行已启动')+'。页面还没有看到写回结果，请稍后刷新。'}</script><script>document.querySelector('#run-again').onclick=()=>post('/api/run',{trigger:'application'});document.querySelector('#call-missing').onclick=()=>post('/api/call-agent',{kind:'missing_data',text:document.querySelector('#call-text').value||'缺少完成这一页所需的数据'});document.querySelector('#call-rule').onclick=()=>post('/api/call-agent',{kind:'rule_change',text:document.querySelector('#call-text').value||'请按页面说明调整研究规则'});document.querySelector('#call-again').onclick=()=>post('/api/call-agent',{kind:'reanalyze',text:document.querySelector('#call-text').value||'请按当前约定再分析一次'});</script></body></html>`
}

function defaultProviders(projectPath: string): MarketResearchProviders {
  return {
    marketData: createEastmoneyMarketDataProvider(),
    reports: createHttpReportProvider({
      projectRoot: projectPath,
      quarantineRoot: path.join(projectPath, '.capybara', 'runtime', 'research', 'market-research-application'),
    }),
  }
}

export class MarketResearchApplication {
  private providers: MarketResearchProviders
  private onAgentRequest?: (request: ResearchAgentRequest) => Promise<ResearchAgentResponse>
  private now: () => string
  private server?: http.Server
  private pageUrl?: string
  private timer?: NodeJS.Timeout
  private runCount = 0
  private latestBars: DailyBar[] = []

  constructor(readonly projectPath: string, options: {
    providers?: MarketResearchProviders
    onAgentRequest?: (request: ResearchAgentRequest) => Promise<ResearchAgentResponse>
    now?: () => string
  } = {}) {
    this.providers = options.providers ?? defaultProviders(projectPath)
    this.onAgentRequest = options.onAgentRequest
    this.now = options.now ?? (() => new Date().toISOString())
  }

  configure(options: {
    providers?: MarketResearchProviders
    onAgentRequest?: (request: ResearchAgentRequest) => Promise<ResearchAgentResponse>
    now?: () => string
  }): void {
    if (options.providers) this.providers = { ...this.providers, ...options.providers }
    if (options.onAgentRequest) this.onAgentRequest = options.onAgentRequest
    if (options.now) this.now = options.now
  }

  get runs(): number { return this.runCount }

  view(): MarketResearchLoopView {
    const goal = loadResearchGoal(this.projectPath)
    const application = loadShapedResearchApplication(this.projectPath)
    const latest = readJson<ResearchApplicationRun>(path.join(directoryFor(this.projectPath), 'state', 'latest.json')) ?? null
    const pageFileUrl = latest?.pageFileUrl
    const pageUrl = this.pageUrl ?? latest?.pageUrl
    return {
      goal,
      application: application ? {
        versionId: application.versionId,
        versionNumber: application.versionNumber,
        name: application.name,
        rules: application.rules,
        pages: application.pages,
        goalRevision: application.goalRevision,
      } : null,
      latest: latest ? {
        runId: latest.runId,
        status: latest.status,
        summary: latest.summary,
        pageUrl: pageUrl,
        pageFileUrl: latest.pageFileUrl,
        missing: latest.missing,
        versionId: latest.versionId,
        ticker: latest.ticker,
        completedAt: latest.completedAt,
      } : null,
      ...(pageUrl ? { pageUrl } : {}),
      ...(pageFileUrl ? { pageFileUrl } : {}),
      serving: Boolean(this.server),
    }
  }

  /** Rewrite the page from the bars already stored for this project. */
  rewriteFromStoredBars(): ResearchApplicationRun | null {
    const goal = loadResearchGoal(this.projectPath)
    const application = loadShapedResearchApplication(this.projectPath)
    if (!goal || !application) return null
    const stored = readJson<DailyBar[]>(path.join(directoryFor(this.projectPath), 'state', 'bars.json'))
    const bars = this.latestBars.length ? this.latestBars : Array.isArray(stored) ? stored : []
    this.latestBars = bars
    const analysis = analyzeResearchSeries({
      ticker: goal.ticker,
      bars,
      rules: application.rules,
      agreements: goal.agreements.map((item) => item.text),
      goalStatement: goal.statement,
    })
    const previous = readJson<ResearchApplicationRun>(path.join(directoryFor(this.projectPath), 'state', 'latest.json'))
    const pagePath = path.join(directoryFor(this.projectPath), 'pages', 'index.html')
    const run: ResearchApplicationRun = {
      runId: previous?.runId ?? `run:${randomUUID()}`,
      trigger: 'agent',
      status: bars.length ? 'succeeded' : 'partial',
      startedAt: previous?.startedAt ?? this.now(),
      completedAt: this.now(),
      goalId: goal.goalId,
      goalRevision: goal.revision,
      goalStatement: goal.statement,
      ...(goal.ticker ? { ticker: goal.ticker } : {}),
      versionId: application.versionId,
      summary: analysis.summary,
      metrics: analysis.metrics,
      recommendation: analysis.recommendation,
      missing: bars.length ? [] : ['market_data'],
      pagePath,
      ...(this.pageUrl ? { pageUrl: this.pageUrl } : previous?.pageUrl ? { pageUrl: previous.pageUrl } : {}),
      pageFileUrl: pathToFileURL(pagePath).href,
      agreementsApplied: goal.agreements.map((item) => item.text),
      rulesApplied: [...application.rules],
    }
    fs.mkdirSync(path.dirname(pagePath), { recursive: true })
    fs.writeFileSync(pagePath, renderResearchPage({ goal, application, run, bars }), 'utf8')
    writeJson(path.join(directoryFor(this.projectPath), 'state', 'latest.json'), run)
    return run
  }

  async ensureServing(): Promise<void> {
    if (!loadShapedResearchApplication(this.projectPath)) return
    await this.ensureServer()
    this.startSchedule()
  }

  startSchedule(): void {
    if (this.timer) return
    const intervalMs = loadShapedResearchApplication(this.projectPath)?.schedule.intervalMs ?? DEFAULT_INTERVAL_MS
    this.timer = setInterval(() => { void this.runCycle('schedule') }, intervalMs)
    this.timer.unref?.()
  }

  async runCycle(trigger: ResearchRunTrigger): Promise<ResearchApplicationRun> {
    const goal = loadResearchGoal(this.projectPath)
    if (!goal) throw new Error('research goal must exist before the application runs')
    let application = loadShapedResearchApplication(this.projectPath)
    if (!application) application = shapeResearchApplication(this.projectPath, { now: this.now() })
    const startedAt = this.now()
    const missing: string[] = []
    let bars: DailyBar[] = []
    if (!goal.ticker) missing.push('ticker')
    else if (!this.providers.marketData) missing.push('market_data')
    else {
      try {
        const window = dateWindow(startedAt)
        const fetched = await this.providers.marketData.fetchDailySeries({
          ticker: goal.ticker,
          startDate: window.startDate,
          endDate: window.endDate,
          runId: `market-research-app:${randomUUID()}`,
        })
        if (fetched.status === 'succeeded' && fetched.value) bars = fetched.value.bars
        else missing.push('market_data')
      } catch {
        missing.push('market_data')
      }
    }
    if (goal.reportUrls.length && this.providers.reports) {
      try {
        const reports = await this.providers.reports.downloadReports({
          ticker: goal.ticker ?? '000000',
          reportUrls: goal.reportUrls,
          runId: `market-research-app:${randomUUID()}`,
        })
        if (reports.status !== 'succeeded') missing.push('reports')
      } catch {
        missing.push('reports')
      }
    }
    this.latestBars = bars
    writeJson(path.join(directoryFor(this.projectPath), 'state', 'bars.json'), bars)
    const analysis = analyzeResearchSeries({
      ticker: goal.ticker,
      bars,
      rules: application.rules,
      agreements: goal.agreements.map((item) => item.text),
      goalStatement: goal.statement,
    })
    const runId = `run:${randomUUID()}`
    const pagePath = path.join(directoryFor(this.projectPath), 'pages', 'index.html')
    const draft: ResearchApplicationRun = {
      runId,
      trigger,
      status: missing.length ? 'partial' : 'succeeded',
      startedAt,
      completedAt: this.now(),
      goalId: goal.goalId,
      goalRevision: goal.revision,
      goalStatement: goal.statement,
      ...(goal.ticker ? { ticker: goal.ticker } : {}),
      versionId: application.versionId,
      summary: analysis.summary,
      metrics: analysis.metrics,
      recommendation: analysis.recommendation,
      missing,
      pagePath,
      ...(this.pageUrl ? { pageUrl: this.pageUrl } : {}),
      pageFileUrl: pathToFileURL(pagePath).href,
      agreementsApplied: goal.agreements.map((item) => item.text),
      rulesApplied: [...application.rules],
    }
    const html = renderResearchPage({ goal, application, run: draft, bars })
    fs.mkdirSync(path.dirname(pagePath), { recursive: true })
    fs.writeFileSync(pagePath, html, 'utf8')
    writeJson(path.join(directoryFor(this.projectPath), 'state', 'latest.json'), draft)
    this.runCount += 1
    await this.ensureServer()
    if (this.pageUrl && draft.pageUrl !== this.pageUrl) {
      draft.pageUrl = this.pageUrl
      writeJson(path.join(directoryFor(this.projectPath), 'state', 'latest.json'), draft)
    }
    return draft
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    const server = this.server
    this.server = undefined
    this.pageUrl = undefined
    if (!server) return
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  private async ensureServer(): Promise<void> {
    if (this.server && this.pageUrl) return
    const server = http.createServer((request, response) => { void this.handle(request, response) })
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    server.unref()
    const address = server.address() as AddressInfo
    this.server = server
    this.pageUrl = `http://127.0.0.1:${address.port}/`
    const latestFile = path.join(directoryFor(this.projectPath), 'state', 'latest.json')
    const latest = readJson<ResearchApplicationRun>(latestFile)
    if (latest) writeJson(latestFile, { ...latest, pageUrl: this.pageUrl })
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    try {
      const route = (request.url ?? '/').split('?')[0] || '/'
      if (request.method === 'GET' && (route === '/' || route === '/index.html' || route === '/pages/index.html')) {
        const file = path.join(directoryFor(this.projectPath), 'pages', 'index.html')
        if (!fs.existsSync(file)) {
          response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
          response.end('应用还没有写出页面')
          return
        }
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        response.end(fs.readFileSync(file))
        return
      }
      if (request.method === 'GET' && route === '/api/state') {
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        response.end(JSON.stringify(this.view()))
        return
      }
      if (request.method === 'POST' && route === '/api/run') {
        const run = await this.runCycle('application')
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8' })
        response.end(JSON.stringify({ ok: true, runId: run.runId, status: run.status, pageUrl: run.pageUrl }))
        return
      }
      if (request.method === 'POST' && route === '/api/call-agent') {
        const body = await readBody(request)
        const kind = isAgentKind(body.kind) ? body.kind : 'other'
        const text = typeof body.text === 'string' && body.text.trim() ? body.text.trim() : '应用请求 Agent 处理当前研究页面'
        if (!this.onAgentRequest) {
          response.writeHead(503, { 'content-type': 'application/json; charset=utf-8' })
          response.end(JSON.stringify({ ok: false, error: '应用还没有接到 Agent 运行入口' }))
          return
        }
        const result = await this.onAgentRequest({ kind, text, goal: loadResearchGoal(this.projectPath) ?? undefined, pageUrl: this.pageUrl })
        if (!result.started && !result.queued) {
          response.writeHead(502, { 'content-type': 'application/json; charset=utf-8' })
          response.end(JSON.stringify({ ok: false, error: result.detail || 'Agent 运行没有启动' }))
          return
        }
        response.writeHead(202, { 'content-type': 'application/json; charset=utf-8' })
        response.end(JSON.stringify({ ok: true, ...result }))
        return
      }
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
      response.end('Not Found')
    } catch (error) {
      response.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
      response.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }))
    }
  }
}

function isAgentKind(value: unknown): value is ResearchAgentKind {
  return value === 'missing_data' || value === 'rule_change' || value === 'reanalyze' || value === 'other'
}

function readBody(request: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > 16_384) {
        reject(new Error('application request body is too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) { resolve({}); return }
      try {
        const value = JSON.parse(raw) as unknown
        resolve(value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {})
      } catch {
        reject(new Error('application request body must be JSON'))
      }
    })
    request.on('error', reject)
  })
}

export function marketResearchApplicationFor(projectPath: string, options: {
  providers?: MarketResearchProviders
  onAgentRequest?: (request: ResearchAgentRequest) => Promise<ResearchAgentResponse>
  now?: () => string
} = {}): MarketResearchApplication {
  const key = path.resolve(projectPath)
  const existing = applications.get(key)
  if (existing) {
    existing.configure(options)
    return existing
  }
  const created = new MarketResearchApplication(key, options)
  applications.set(key, created)
  return created
}

export async function closeMarketResearchApplication(projectPath: string): Promise<void> {
  const key = path.resolve(projectPath)
  const existing = applications.get(key)
  if (!existing) return
  applications.delete(key)
  await existing.close()
}

export async function closeMarketResearchApplications(): Promise<void> {
  const open = [...applications.values()]
  applications.clear()
  await Promise.all(open.map((application) => application.close()))
}

export function researchAgentInstruction(request: ResearchAgentRequest): string {
  const goal = request.goal
  return [
    '应用回叫 Agent。这是一次真实运行，不要只回复已收到。',
    '请根据请求调整持久的研究目标或应用规则，调用 update_research_application 创建或更新行情应用，让应用自己拉数、分析并写出页面，并把约定写入项目上下文。页面请求已经写在下面，不要再请人复述页面说明。',
    `回叫类型：${request.kind}`,
    `应用请求：${request.text}`,
    goal ? `当前研究目标（修订 ${goal.revision}）：${goal.statement}` : '当前还没有研究目标。',
    goal?.agreements.length ? `已有约定：${goal.agreements.map((item) => item.text).join('；')}` : '已有约定：无',
    request.pageUrl ? `应用页面：${request.pageUrl}` : '应用页面尚未分配地址。',
  ].join('\n')
}
