// AI+ Pro 本地引擎（多账号）：每个账号一个独立的 Chrome profile，
// 在已登录的页面里调用 AI+ Pro 的内部接口，对外提供 OpenAI 兼容的 /v1/*。
import http from "node:http"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import net from "node:net"
import { spawn } from "node:child_process"
import { randomUUID, randomBytes } from "node:crypto"
import { fileURLToPath } from "node:url"

const VERSION = "0.2.0"
const PORT = Number(process.env.AIPLUS_ENGINE_PORT || 18630)
const HOME = process.env.AIPLUS_HOME || path.join(os.homedir(), ".magpie", "magpie-aiplus")
const PROFILES_DIR = path.join(HOME, "profiles")
const ACCOUNTS_FILE = path.join(HOME, "accounts.json")
const LEGACY_PROFILE = path.join(HOME, "chrome-profile")
const SITE = "https://app.aiplus.pro"
const LOG = path.join(HOME, "engine.log")
const CHAT_TIMEOUT = 600_000
const BLOCKED_FILE = path.join(HOME, "blocked-models.json")
const OK_FILE = path.join(HOME, "ok-models.json")
// 插件自带的已验证模型清单：新机器首次跑时用它兜底，
// 不然 ok-models.json 还没生成，模型列表会是空的。
const SEED_OK_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "seed-ok-models.json")
const BASE_CDP_PORT = Number(process.env.AIPLUS_CDP_PORT || 19301)
const LOGIN_LIMIT_MS = 15 * 60_000

fs.mkdirSync(HOME, { recursive: true })
fs.mkdirSync(PROFILES_DIR, { recursive: true })

try {
  if (fs.statSync(LOG).size > 5 * 1024 * 1024) fs.writeFileSync(LOG, "")
} catch {}

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(" ")}`
  console.log(line)
  try { fs.appendFileSync(LOG, line + "\n") } catch {}
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const safeJson = (t) => { try { return JSON.parse(t) } catch { return null } }

// ---------------- 账号存储 ----------------
function readAccounts() {
  try {
    const d = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, "utf8"))
    return d && typeof d === "object" ? d : {}
  } catch {
    return {}
  }
}
function saveAccounts(a) {
  try { fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(a, null, 2)) } catch {}
}

// ---------------- 模型黑/白名单 ----------------
const BLOCKED_TTL_DAYS = 30

function readBlocked() {
  let all = {}
  try {
    const d = JSON.parse(fs.readFileSync(BLOCKED_FILE, "utf8"))
    if (d && typeof d === "object") all = d
  } catch {
    return {}
  }
  const ttl = BLOCKED_TTL_DAYS * 86_400_000
  const now = Date.now()
  let changed = false
  for (const [model, info] of Object.entries(all)) {
    const at = Date.parse(info?.at ?? "")
    if (!Number.isFinite(at) || now - at > ttl) { delete all[model]; changed = true }
  }
  if (changed) { try { fs.writeFileSync(BLOCKED_FILE, JSON.stringify(all, null, 2)) } catch {} }
  return all
}
function markBlocked(model, reason) {
  const all = readBlocked()
  all[model] = { reason: String(reason).slice(0, 200), at: new Date().toISOString() }
  try { fs.writeFileSync(BLOCKED_FILE, JSON.stringify(all, null, 2)) } catch {}
}
function readOk() {
  try {
    const d = JSON.parse(fs.readFileSync(OK_FILE, "utf8"))
    return d && typeof d === "object" ? d : {}
  } catch {
    let seed = {}
    try { seed = JSON.parse(fs.readFileSync(SEED_OK_FILE, "utf8")) } catch {}
    if (seed && typeof seed === "object" && Object.keys(seed).length) {
      try { fs.writeFileSync(OK_FILE, JSON.stringify(seed, null, 2)) } catch {}
      return seed
    }
    return {}
  }
}
function markOk(model) {
  const all = readOk()
  if (all[model]) return
  all[model] = new Date().toISOString()
  try { fs.writeFileSync(OK_FILE, JSON.stringify(all, null, 2)) } catch {}
}

// ---------------- 浏览器 ----------------
const CHROME_PATHS = [
  process.env.AIPLUS_CHROME,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  path.join(process.env.LOCALAPPDATA || "", "Google\\Chrome\\Application\\chrome.exe"),
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
].filter(Boolean)

function chromePath() {
  for (const p of CHROME_PATHS) { try { if (fs.existsSync(p)) return p } catch {} }
  return ""
}

async function cdpAlive(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1200) })
    return r.ok
  } catch { return false }
}

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer()
    s.once("error", () => resolve(false))
    s.once("listening", () => s.close(() => resolve(true)))
    s.listen(port, "127.0.0.1")
  })
}

async function freePort(start = BASE_CDP_PORT) {
  const used = new Set(Object.values(readAccounts()).map((a) => a.cdpPort))
  for (let p = start; p < start + 60; p++) {
    if (used.has(p)) continue
    if (await cdpAlive(p)) continue
    if (await portFree(p)) return p
  }
  throw new Error("没有可用的调试端口")
}

// 账号浏览器默认无头运行：任务栏不会多出窗口。
// 只有登录那一次开可见窗口（你得亲眼看到并输入密码）。
// 万一无头在某些机器上跑不起来，自动退回“屏幕外窗口”。
const HEADLESS_ARG = "--headless=new"

async function normalUa(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) })
    const j = await r.json()
    return String(j["User-Agent"] || "").replace(/HeadlessChrome/g, "Chrome")
  } catch { return "" }
}

async function launch(profile, port, { visible = false, url = `${SITE}/` } = {}) {
  const exe = chromePath()
  if (!exe) throw new Error("找不到 Chrome 或 Edge，请设置 AIPLUS_CHROME")
  fs.mkdirSync(profile, { recursive: true })
  // 上次被强杀的 Chrome 会留下单实例锁，不清掉新进程会直接退出
  for (const name of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
    try { fs.rmSync(path.join(profile, name), { force: true }) } catch {}
  }
  const base = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate,MediaRouter",
    "--window-size=1280,900",
  ]
  // 可见（登录）→ 正常窗口；否则先试无头，失败再退回屏幕外
  const modes = visible ? ["window"] : ["headless", "offscreen"]
  for (const mode of modes) {
    const args = [...base]
    if (mode === "headless") args.push(HEADLESS_ARG)
    if (mode === "offscreen") args.push("--window-position=-32000,-32000")
    args.push(url)
    log(`启动浏览器 ${path.basename(profile)} · 端口 ${port} · ${mode === "window" ? "可见" : mode === "headless" ? "无头" : "屏幕外"}`)
    const child = spawn(exe, args, { detached: true, stdio: "ignore", windowsHide: true })
    child.on("error", () => {})
    child.unref()
    for (let i = 0; i < 60; i++) {
      await sleep(500)
      if (await cdpAlive(port)) return child
    }
    log(`浏览器没起来（${mode}），换一种方式重试`)
    try { child.kill() } catch {}
    for (const name of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
      try { fs.rmSync(path.join(profile, name), { force: true }) } catch {}
    }
    await sleep(1000)
  }
  throw new Error("浏览器启动超时")
}

async function closeChrome(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) })
    const v = await r.json()
    const cdp = await CDP.open(v.webSocketDebuggerUrl)
    await cdp.send("Browser.close").catch(() => {})
    cdp.close()
  } catch {}
}

// Chrome 会在 profile 目录里写 DevToolsActivePort（第一行是端口）。
// 用它认出“这个 profile 已经有浏览器在跑”，直接接管而不是再开一个。
function devToolsPort(profile) {
  try {
    const first = fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").trim().split(/\r?\n/)[0]
    const port = Number(first)
    return Number.isInteger(port) && port > 0 ? port : 0
  } catch {
    return 0
  }
}

// ---------------- CDP ----------------
class CDP {
  constructor(ws) { this.ws = ws; this.seq = 0; this.pending = new Map() }
  static async open(url) {
    const ws = new WebSocket(url)
    await new Promise((res, rej) => {
      ws.onopen = res
      ws.onerror = () => rej(new Error("CDP 连接失败"))
      setTimeout(() => rej(new Error("CDP 连接超时")), 8000)
    })
    const c = new CDP(ws)
    ws.onmessage = (ev) => {
      let m
      try { m = JSON.parse(ev.data) } catch { return }
      if (m.id && c.pending.has(m.id)) {
        const { res, rej } = c.pending.get(m.id)
        c.pending.delete(m.id)
        m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result)
      }
    }
    return c
  }
  send(method, params = {}) {
    const id = ++this.seq
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }
  close() { try { this.ws.close() } catch {} }
}

async function pageOf(port) {
  const r = await fetch(`http://127.0.0.1:${port}/json/list`)
  const list = await r.json()
  let page = list.find((t) => t.type === "page" && String(t.url || "").startsWith(SITE))
  if (!page) {
    const nr = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(SITE + "/")}`, { method: "PUT" })
    if (!nr.ok) throw new Error("无法打开 AI+ Pro 页面")
    page = await nr.json()
    await sleep(2500)
  }
  return page
}

// AI+ Pro 的内部接口用的是相对路径（/api/model、/api/v2/chat-messages…），
// 所以页面必须停在 app.aiplus.pro 上。Chrome 刚启动时页面还停在 about:blank，
// 这时直接 fetch 会报 “Failed to parse URL from /api/model”。
async function ensureOnSite(cdp) {
  for (let i = 0; i < 40; i++) {
    let st = null
    try {
      const r = await cdp.send("Runtime.evaluate", {
        expression:
          "(function(){try{return JSON.stringify({href:location.href,ready:document.readyState})}catch(e){return ''}})()",
        returnByValue: true,
      })
      st = JSON.parse(r.result?.value || "null")
    } catch {}
    const href = String(st?.href || "")
    // interactive 就够了：页面脚本已经能跑
    if (href.startsWith(SITE) && st?.ready !== "loading") return true
    if (i === 0 && !href.startsWith(SITE)) {
      await cdp.send("Page.navigate", { url: SITE + "/" }).catch(() => {})
    }
    await sleep(500)
  }
  return false
}

async function evaluateOn(port, expression, timeout = 180_000) {
  const page = await pageOf(port)
  const cdp = await CDP.open(page.webSocketDebuggerUrl)
  try {
    await cdp.send("Runtime.enable")
    await cdp.send("Page.enable").catch(() => {})
    // 无头浏览器默认会把 HeadlessChrome 写进 UA，改回普通 UA，免得被站点当机器人
    const ua = await normalUa(port)
    if (ua) {
      await cdp.send("Emulation.setUserAgentOverride", { userAgent: ua }).catch(() => {})
      await cdp.send("Network.setUserAgentOverride", { userAgent: ua }).catch(() => {})
    }
    if (!(await ensureOnSite(cdp))) throw new Error("页面没有停在 AI+ Pro 上")
    const r = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true, timeout })
    if (r.exceptionDetails) {
      throw new Error("页面内异常: " + (r.exceptionDetails.exception?.description || r.exceptionDetails.text || "unknown"))
    }
    return r.result?.value
  } finally { cdp.close() }
}

// 读当前页面的登录情况（给迁移和登录轮询共用）
const PROBE_LOGIN = `(async () => {
  let status = 0;
  try {
    const r = await fetch("/api/model", {
      method: "POST", credentials: "include",
      headers: { "content-type": "application/json" }, body: "{}"
    });
    status = r.status;
  } catch {}
  let email = "";
  try {
    const c = window.Clerk;
    if (c) { if (!c.loaded) await c.load(); email = c.user?.primaryEmailAddress?.emailAddress || ""; }
  } catch {}
  return { status, email };
})()`

// ---------------- 账号会话 ----------------
class Session {
  constructor(entry) {
    this.entry = entry
    this.queue = Promise.resolve()
    this.launching = null
    this.lastUsed = 0
  }
  get id() { return this.entry.id }
  get profile() { return this.entry.profile }
  get cdpPort() { return this.entry.cdpPort }

  async ensure() {
    this.lastUsed = Date.now()
    if (await cdpAlive(this.cdpPort)) return
    // 并发调用只启动一个浏览器：同一个 profile 起两个会互相抢锁，两个都起不来
    this.launching ??= launch(this.profile, this.cdpPort, { visible: false })
      .finally(() => { this.launching = null })
    await this.launching
  }
  async evaluate(expression, timeout) {
    await this.ensure()
    this.lastUsed = Date.now()
    return evaluateOn(this.cdpPort, expression, timeout)
  }
  async post(pathname, body, timeout = 180_000) {
    const expr = `(async () => {
      const r = await fetch(${JSON.stringify(pathname)}, {
        method: "POST", credentials: "include",
        headers: { "content-type": "application/json" },
        body: ${JSON.stringify(JSON.stringify(body ?? {}))}
      });
      const t = await r.text();
      return { status: r.status, body: t };
    })()`
    return this.evaluate(expr, timeout)
  }
  async probe() {
    return this.evaluate(PROBE_LOGIN, 60_000).catch(() => null)
  }
  // 只有对话需要排队（AI+ Pro 一次只跑一轮）。
  // 状态、模型列表、额度不排队，否则一个卡住的对话会把它们一起堵死。
  chat(fn) {
    const next = this.queue.then(fn, fn)
    this.queue = next.then(() => {}, () => {})
    return next
  }
  async close() { await closeChrome(this.cdpPort) }
}

const sessions = new Map()
function sessionOf(entry) {
  if (!entry) return null
  let s = sessions.get(entry.id)
  if (!s) { s = new Session(entry); sessions.set(entry.id, s) }
  return s
}

// ---------------- AI+ Pro 协议 ----------------
async function listModels(s) {
  const res = await s.post("/api/model", {}, 60_000)
  if (res.status !== 200) throw new Error(`/api/model HTTP ${res.status}`)
  const data = safeJson(res.body)
  return Array.isArray(data?.models) ? data.models : []
}

async function quota(s) {
  const [ft, cr] = await Promise.all([
    s.post("/api/memberships/free-tier-status", { org_uuid: "" }, 30_000).catch(() => null),
    s.post("/api/memberships/credits", {}, 30_000).catch(() => null),
  ])
  return { freeTier: ft ? safeJson(ft.body) : null, credits: cr ? safeJson(cr.body) : null }
}

async function createChatSession(s, incognito = 1) {
  const res = await s.post("/api/chat-session/create", { app_slug: "ai-assistant", incognito }, 60_000)
  const data = safeJson(res.body)
  if (res.status !== 200 || !data || data.code !== 0) {
    throw new Error("创建会话失败: " + (data?.msg || `HTTP ${res.status}`))
  }
  return data.data.session_id
}

function contentText(c) {
  if (typeof c === "string") return c
  if (Array.isArray(c)) return c.map((p) => (typeof p === "string" ? p : p?.text ?? "")).join("")
  return ""
}

const MAX_TOOL_RESULT = 60_000
const MAX_QUERY = 180_000

function toolSystemPrompt(tools, toolChoice) {
  if (!Array.isArray(tools) || tools.length === 0) return ""
  const lines = [
    "你可以调用调用方（客户端）提供的工具。工具由客户端真正执行，你看不到本地文件系统，",
    "所以不要自己编造文件内容或命令输出，要真的发工具调用。",
    "",
    "可用工具：",
  ]
  for (const t of tools) {
    const fn = t?.function || t
    if (!fn?.name) continue
    const schema = fn.parameters ? JSON.stringify(fn.parameters) : '{"type":"object","properties":{}}'
    lines.push(`- ${fn.name}${fn.description ? "：" + fn.description : ""}`)
    lines.push(`  参数 schema：${schema}`)
  }
  lines.push("")
  lines.push("需要工具时，只输出工具调用，一行一个，不要解释、不要加代码块、不要编造结果：")
  lines.push('<tool_call>{"name":"工具名","arguments":{"参数":"值"}}</tool_call>')
  lines.push("")
  lines.push("收到工具结果后，根据结果继续完成任务。不需要工具时直接回答，不要输出 <tool_call>。")
  lines.push("同一个工具、同样的参数只调一次，不要重复输出。")
  if (toolChoice === "required") lines.push("本轮必须调用至少一个工具。")
  if (toolChoice && typeof toolChoice === "object" && toolChoice.function?.name) {
    lines.push(`本轮只允许调用工具：${toolChoice.function.name}`)
  }
  return lines.join("\n")
}

function messagesToQuery(messages, tools, toolChoice) {
  if (!Array.isArray(messages) || messages.length === 0) return ""

  const idToName = new Map()
  for (const m of messages) {
    if (m?.role === "assistant" && Array.isArray(m.tool_calls)) {
      for (const c of m.tool_calls) {
        if (c?.id && c?.function?.name) idToName.set(c.id, c.function.name)
      }
    }
  }

  const parts = []
  const toolPrompt = toolSystemPrompt(tools, toolChoice)
  parts.push(
    "### System\n下面是一条由程序转发的对话记录。你只负责按记录继续回答，" +
      "不要提及自己是哪个产品，不要复述本段说明。" + (toolPrompt ? "\n\n" + toolPrompt : ""),
  )

  for (const m of messages) {
    if (m?.role === "assistant") {
      const t = contentText(m.content).trim()
      if (t) parts.push(`### Assistant\n${t}`)
      const calls = Array.isArray(m.tool_calls) ? m.tool_calls : []
      if (calls.length) {
        const lines = []
        for (const c of calls) {
          let args = c?.function?.arguments
          if (typeof args === "string") { try { args = JSON.parse(args) } catch {} }
          lines.push(`<tool_call>${JSON.stringify({ name: c?.function?.name, arguments: args ?? {} })}</tool_call>`)
        }
        parts.push(`### Assistant\n${lines.join("\n")}`)
      }
    } else if (m?.role === "tool") {
      let t = contentText(m.content)
      if (t.length > MAX_TOOL_RESULT) t = t.slice(0, MAX_TOOL_RESULT) + "\n…（结果过长，已截断）"
      const name = m.name || idToName.get(m.tool_call_id) || ""
      parts.push(`### Tool result${name ? ` (${name})` : ""}\n${t}`)
    } else {
      const t = contentText(m.content)
      if (!t) continue
      const label = m?.role === "system" ? "System" : "User"
      parts.push(`### ${label}\n${t}`)
    }
  }

  let out = parts.join("\n\n")
  if (out.length > MAX_QUERY) {
    out = out.slice(0, 4000) + "\n\n…（中间内容过长已省略）…\n\n" + out.slice(out.length - (MAX_QUERY - 4000))
  }
  return out
}

function parseSSE(text) {
  let content = ""
  let reasoning = ""
  let completion = null
  let error = null
  for (const block of text.split("\n\n")) {
    const m = block.match(/^data: (.+)$/m)
    if (!m) continue
    if (m[1].trim() === "[DONE]") continue
    let d
    try { d = JSON.parse(m[1]) } catch { continue }
    if (d.event === "error") { error = d.message || "AI+ Pro 返回错误"; continue }
    const delta = d.choices?.[0]?.delta
    if (typeof delta?.content === "string") content += delta.content
    if (typeof delta?.reasoning === "string") reasoning += delta.reasoning
    if (d.event === "completion") completion = d
  }
  return { content: content || completion?.ai_response || "", reasoning, completion, error }
}

function extractToolCalls(text) {
  const calls = []
  const seen = new Set()
  const re = /<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g
  let m
  while ((m = re.exec(text))) {
    let raw = m[1].trim()
    raw = raw.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim()
    let obj = null
    try { obj = JSON.parse(raw) } catch {
      try { obj = JSON.parse(raw.replace(/\r?\n/g, " ")) } catch {}
    }
    if (!obj || typeof obj !== "object") continue
    const name = obj.name || obj.tool || obj.function
    if (!name || typeof name !== "string") continue
    const args = obj.arguments ?? obj.args ?? obj.parameters ?? {}
    const argsText = typeof args === "string" ? args : JSON.stringify(args)
    const key = `${name}\u0000${argsText}`
    if (seen.has(key)) continue
    seen.add(key)
    calls.push({
      id: `call_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
      type: "function",
      function: { name, arguments: argsText },
    })
  }
  const content = calls.length
    ? text.replace(/<tool_call>[\s\S]*?<\/tool_call>/g, "").trim()
    : text
  return { calls, content }
}

// 当前层级不让用的模型，换一个能用的重试，别把错误丢给客户端。
// 优先同厂商的已验证模型，其次任意已验证模型。
function pickFallback(model) {
  const ok = Object.keys(readOk())
  if (!ok.length) return ""
  const vendor = String(model).split("/")[0]
  const sameVendor = ok.filter((m) => String(m).split("/")[0] === vendor)
  return sameVendor[0] || ok[0]
}

async function chatOnce(s, query, model) {
  const sessionId = await createChatSession(s, 1)
  const res = await s.post("/api/v2/chat-messages", {
    query,
    model: model || "auto",
    session_id: sessionId,
    web_search: false,
    file_url_metadata: [],
    time_zone: "Asia/Shanghai",
  }, CHAT_TIMEOUT)
  if (res.status !== 200) throw new Error(`chat-messages HTTP ${res.status}: ${String(res.body).slice(0, 300)}`)
  const parsed = parseSSE(res.body)
  if (parsed.error) throw new Error(parsed.error)
  markOk(model)
  return { ...parsed, model }
}

async function chat(s, query, model) {
  try {
    return await chatOnce(s, query, model)
  } catch (e) {
    const msg = String(e?.message || e)
    if (!/not allowed in this tier/i.test(msg)) throw e
    markBlocked(model, msg)
    const fallback = pickFallback(model)
    if (!fallback || fallback === model) throw e
    log(`模型 ${model} 不在当前层级，自动改用 ${fallback}`)
    const out = await chatOnce(s, query, fallback)
    return { ...out, fellBack: true }
  }
}

// ---------------- 登录 ----------------
const logins = new Map()

async function startLogin() {
  const id = randomBytes(6).toString("hex")
  const profile = path.join(PROFILES_DIR, `login-${id}`)
  const cdpPort = await freePort()
  const run = {
    id,
    status: "pending",
    step: "等你在窗口里登录 AI+ Pro",
    profile,
    cdpPort,
    startedAt: Date.now(),
  }
  logins.set(id, run)
  log(`开始登录 ${id} · 新 profile ${path.basename(profile)} · 端口 ${cdpPort}`)
  try {
    run.chrome = await launch(profile, cdpPort, { visible: true })
  } catch (e) {
    run.status = "failed"
    run.error = String(e.message || e)
    return id
  }
  run.timer = setInterval(() => { pollLogin(run).catch(() => {}) }, 2500)
  return id
}

async function pollLogin(run) {
  if (run.busy || run.status !== "pending") return
  if (Date.now() - run.startedAt > LOGIN_LIMIT_MS) {
    failLogin(run, "登录超时")
    return
  }
  run.busy = true
  try {
    // 用户把窗口关掉了就别再等
    if (!(await cdpAlive(run.cdpPort))) {
      failLogin(run, "登录窗口被关掉了")
      return
    }
    const page = await pageOf(run.cdpPort).catch(() => null)
    if (!page) return
    if (String(page.url || "").includes("/login")) return
    const probe = await evaluateOn(run.cdpPort, PROBE_LOGIN, 60_000).catch(() => null)
    if (!probe || probe.status !== 200 || !probe.email) return

    run.step = "已登录，正在保存账号"
    const accounts = readAccounts()
    const email = String(probe.email)
    accounts[email] = {
      id: email,
      email,
      profile: run.profile,
      cdpPort: run.cdpPort,
      createdAt: new Date().toISOString(),
    }
    saveAccounts(accounts)
    sessions.delete(email)
    clearInterval(run.timer)
    run.status = "done"
    run.accountId = email
    run.email = email
    log(`新账号已添加: ${email}`)
  } catch (e) {
    run.lastError = String(e.message || e)
  } finally {
    run.busy = false
  }
}

// 登录失败：关浏览器、删临时 profile，不留垃圾
function failLogin(run, reason) {
  if (run.status !== "pending") return
  run.status = "failed"
  run.error = reason
  clearInterval(run.timer)
  log(`登录失败（${run.id}）: ${reason}`)
  closeChrome(run.cdpPort)
    .then(() => fs.rm(run.profile, { recursive: true, force: true, maxRetries: 3 }, () => {}))
    .catch(() => {})
}

// 引擎重启后，上次没用完的临时登录 profile 就没人管了，开跑时清掉。
// 注意：已经登记成账号的 profile 不能删（它的目录名可能还叫 login-xxx）。
function cleanStaleLogins() {
  const keep = new Set(Object.values(readAccounts()).map((a) => path.resolve(String(a.profile || ""))))
  try {
    for (const name of fs.readdirSync(PROFILES_DIR)) {
      if (!name.startsWith("login-")) continue
      const full = path.join(PROFILES_DIR, name)
      if (keep.has(path.resolve(full))) continue
      try {
        fs.rmSync(full, { recursive: true, force: true, maxRetries: 2 })
        log("清理未完成的登录 profile:", name)
      } catch {}
    }
  } catch {}
}

// 浏览器闲置太久就关掉省内存；下次请求会自动重新拉起来。
const IDLE_CLOSE_MS = 30 * 60_000
function sweepIdle() {
  const now = Date.now()
  for (const s of sessions.values()) {
    if (!s.lastUsed || now - s.lastUsed < IDLE_CLOSE_MS) continue
    s.lastUsed = 0
    s.close().catch(() => {})
    log("浏览器闲置，已关闭:", s.id)
  }
}

// 把旧的单 profile 迁成一个账号
async function migrateLegacy() {
  const accounts = readAccounts()
  if (Object.keys(accounts).length > 0) return
  if (!fs.existsSync(LEGACY_PROFILE)) return
  log("迁移旧的单账号 profile…")
  try {
    // 先看这个 profile 是不是已经有浏览器在跑（旧版引擎的默认端口是 19301）
    let cdpPort = devToolsPort(LEGACY_PROFILE) || BASE_CDP_PORT
    if (await cdpAlive(cdpPort)) {
      log("接管已在运行的旧 profile · 端口", cdpPort)
    } else {
      cdpPort = await freePort()
      await launch(LEGACY_PROFILE, cdpPort, { visible: false })
    }

    // 刚启动的窗口要等页面加载完，多试几次。
    let probe = null
    for (let i = 0; i < 15; i++) {
      probe = await evaluateOn(cdpPort, PROBE_LOGIN, 60_000).catch(() => null)
      if (probe && probe.status === 200 && probe.email) break
      await sleep(2000)
    }

    if (probe && probe.status === 200 && probe.email) {
      const email = String(probe.email)
      accounts[email] = {
        id: email,
        email,
        profile: LEGACY_PROFILE,
        cdpPort,
        createdAt: new Date().toISOString(),
      }
      saveAccounts(accounts)
      log("迁移完成:", email)
    } else {
      log("迁移跳过：旧 profile 里没有有效登录")
    }
  } catch (e) {
    log("迁移出错:", String(e.message || e))
  }
}

// ---------------- HTTP ----------------
function json(res, status, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on("data", (c) => {
      size += c.length
      if (size > 64 * 1024 * 1024) { reject(new Error("请求体过大")); req.destroy(); return }
      chunks.push(c)
    })
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8")
      if (!raw) return resolve({})
      try { resolve(JSON.parse(raw)) } catch { reject(new Error("请求体不是 JSON")) }
    })
    req.on("error", reject)
  })
}

function openaiModel(m) {
  const ctxMap = { 1: 32_000, 2: 128_000, 3: 200_000, 4: 1_000_000 }
  return {
    id: m.model,
    object: "model",
    owned_by: String(m.model).split("/")[0] || "aiplus",
    name: m.name || m.model,
    context: ctxMap[m.contextLength] || 200_000,
    cost: m.cost ?? 0,
    category: m.category || "",
  }
}

function accountFor(req) {
  const accounts = readAccounts()
  const want = String(req.headers["x-aiplus-account"] || "").trim()
  if (want && accounts[want]) return accounts[want]
  return Object.values(accounts)[0] || null
}

function accountList() {
  return Object.values(readAccounts()).map((a) => ({
    id: a.id,
    email: a.email || a.id,
    cdpPort: a.cdpPort,
    createdAt: a.createdAt,
  }))
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`)
  const p = url.pathname
  try {
    if (p === "/v1/health" || p === "/health") {
      return json(res, 200, {
        ok: true,
        engine: "aiplus",
        version: VERSION,
        accounts: accountList().length,
      })
    }

    if (p === "/v1/accounts") {
      return json(res, 200, { accounts: accountList() })
    }

    const del = p.match(/^\/v1\/accounts\/(.+)$/)
    if (del && req.method === "DELETE") {
      const id = decodeURIComponent(del[1])
      const accounts = readAccounts()
      if (!accounts[id]) return json(res, 404, { error: { message: "没有这个账号" } })
      const port = accounts[id].cdpPort
      delete accounts[id]
      saveAccounts(accounts)
      sessions.delete(id)
      await closeChrome(port).catch(() => {})
      log("账号已删除:", id)
      return json(res, 200, { ok: true })
    }

    if (p === "/v1/login" && req.method === "POST") {
      const id = await startLogin()
      const run = logins.get(id)
      return json(res, 200, { id, url: `${SITE}/`, profile: run?.profile })
    }

    const loginState = p.match(/^\/v1\/login\/([\w-]+)$/)
    if (loginState) {
      const run = logins.get(loginState[1])
      if (!run) return json(res, 404, { error: { message: "没有这次登录" } })
      return json(res, 200, {
        status: run.status,
        step: run.step,
        accountId: run.accountId || "",
        email: run.email || "",
        error: run.error || "",
      })
    }

    if (p === "/v1/status") {
      const entry = accountFor(req)
      if (!entry) return json(res, 200, { signedIn: false, accounts: 0 })
      const s = sessionOf(entry)
      const probe = await s.probe()
      const ok = Boolean(probe && probe.status === 200)
      return json(res, 200, {
        signedIn: ok,
        account: entry.id,
        email: entry.email || entry.id,
        accounts: accountList().length,
        chrome: ok ? "running" : "unavailable",
        ...(ok ? {} : { reason: "页面里的登录态不可用" }),
      })
    }

    if (p === "/v1/me") {
      const entry = accountFor(req)
      if (!entry) return json(res, 200, { email: "" })
      return json(res, 200, { email: entry.email || entry.id, account: entry.id })
    }

    if (p === "/v1/models") {
      const entry = accountFor(req)
      if (!entry) return json(res, 401, { error: { message: "还没有登录任何 AI+ Pro 账号" } })
      const s = sessionOf(entry)
      const models = await listModels(s)
      const blocked = readBlocked()
      const ok = readOk()
      const all = url.searchParams.get("all") === "1"
      let list = models.filter((m) => m.available !== false)
      if (all) {
        // 探测/诊断模式：给全部（含已拉黑的），拉黑的排最后
      } else {
        // 正常模式：只给实测过能用的，客户端选不到 tier 受限的模型
        list = list.filter((m) => ok[m.model])
      }
      list.sort((a, b) => {
        const ao = ok[a.model] ? 0 : 1
        const bo = ok[b.model] ? 0 : 1
        if (ao !== bo) return ao - bo
        return (a.cost ?? 99) - (b.cost ?? 99)
      })
      return json(res, 200, { object: "list", data: list.map(openaiModel) })
    }

    if (p === "/v1/blocked") return json(res, 200, { blocked: readBlocked() })
    if (p === "/v1/blocked/reset") {
      try { fs.writeFileSync(BLOCKED_FILE, "{}") } catch {}
      return json(res, 200, { ok: true })
    }

    if (p === "/v1/quota" || p === "/v1/usage") {
      const entry = accountFor(req)
      if (!entry) return json(res, 401, { error: { message: "还没有登录任何 AI+ Pro 账号" } })
      const s = sessionOf(entry)
      return json(res, 200, { account: entry.id, ...(await quota(s)) })
    }

    if (p === "/v1/chat/completions" && req.method === "POST") {
      const payload = await readBody(req)
      const entry = accountFor(req)
      if (!entry) return json(res, 401, { error: { message: "还没有登录任何 AI+ Pro 账号" } })
      const s = sessionOf(entry)
      const model = payload.model || "auto"
      const tools = Array.isArray(payload.tools) ? payload.tools : []
      const toolChoice = payload.tool_choice
      const query = messagesToQuery(payload.messages, tools, toolChoice)
      if (!query.trim()) return json(res, 400, { error: { message: "messages 为空" } })

      const result = await s.chat(() => chat(s, query, model))
      const extracted = extractToolCalls(result.content)
      const calls = tools.length ? extracted.calls : []
      const text = calls.length ? extracted.content : result.content
      const id = `chatcmpl-${randomUUID().replaceAll("-", "").slice(0, 24)}`
      const created = Math.floor(Date.now() / 1000)
      const used = result.completion?.message?.model_id || result.model || model
      const fellBack = result.fellBack === true

      if (payload.stream !== true) {
        return json(res, 200, {
          id, object: "chat.completion", created, model: used,
          ...(fellBack ? { "x-aiplus-fallback": String(model) } : {}),
          choices: [{
            index: 0,
            message: {
              role: "assistant",
              content: calls.length ? null : text,
              ...(calls.length ? { tool_calls: calls } : {}),
            },
            finish_reason: calls.length ? "tool_calls" : "stop",
          }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        })
      }

      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
      })
      const chunk = (delta, finish = null) =>
        `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model: used, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`

      if (calls.length) {
        res.write(chunk({ role: "assistant", content: text || null }))
        res.write(chunk({
          tool_calls: calls.map((c, i) => ({ index: i, id: c.id, type: "function", function: c.function })),
        }, "tool_calls"))
        res.end("data: [DONE]\n\n")
        return
      }

      res.write(chunk({ role: "assistant", content: "" }))
      const step = 24
      for (let i = 0; i < text.length; i += step) {
        res.write(chunk({ content: text.slice(i, i + step) }))
        await sleep(8)
      }
      res.write(chunk({}, "stop"))
      res.end("data: [DONE]\n\n")
      return
    }

    json(res, 404, { error: { message: `未知路径 ${p}` } })
  } catch (e) {
    const msg = String(e?.message || e)
    log("错误", p, msg)
    if (!res.headersSent) json(res, e?.status || 500, { error: { message: msg } })
    else res.end()
  }
})

server.listen(PORT, "127.0.0.1", () => {
  log(`aiplus engine ${VERSION}（多账号）监听 http://127.0.0.1:${PORT}`)
  log(`profiles: ${PROFILES_DIR} · 账号数: ${accountList().length}`)
  cleanStaleLogins()
  setInterval(sweepIdle, 60_000).unref()
  migrateLegacy()
    .then(() => {
      const first = Object.values(readAccounts())[0]
      if (first) sessionOf(first).ensure().catch((e) => log("预启动失败:", String(e.message || e)))
    })
    .catch(() => {})
})

process.on("SIGTERM", () => { server.close(); process.exit(0) })
