// AI+ Pro 本地引擎（cookie 版）：账号里存的是 __client cookie，
// 直接向 Clerk 换 60 秒的 __session JWT，再用 JWT 调 AI+ Pro 的内部接口。
// 全程纯 HTTP，不常驻浏览器，所以浏览器里退出登录、关掉浏览器都不影响这里。
import http from "node:http"
import fs from "node:fs"
import path from "node:path"
import os from "node:os"
import net from "node:net"
import { spawn } from "node:child_process"
import { randomUUID, randomBytes } from "node:crypto"
import { fileURLToPath } from "node:url"

const VERSION = "0.3.0"
const PORT = Number(process.env.AIPLUS_ENGINE_PORT || 18630)
const HOME = process.env.AIPLUS_HOME || path.join(os.homedir(), ".magpie", "magpie-aiplus")
const PROFILES_DIR = path.join(HOME, "profiles")
const ACCOUNTS_FILE = path.join(HOME, "accounts.json")
const SITE = process.env.AIPLUS_SITE || "https://app.aiplus.pro"
const FAPI = process.env.AIPLUS_FAPI || "https://clerk.app.aiplus.pro"
const CLERK_JS_VERSION = "5.128.3"
const LOG = path.join(HOME, "engine.log")
const CHAT_TIMEOUT = 600_000
const BLOCKED_FILE = path.join(HOME, "blocked-models.json")
const OK_FILE = path.join(HOME, "ok-models.json")
const SEED_OK_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), "seed-ok-models.json")
const BLOCKED_TTL_DAYS = 30
const BASE_CDP_PORT = Number(process.env.AIPLUS_CDP_PORT || 19301)
const LOGIN_LIMIT_MS = 15 * 60_000
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36"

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
// accounts.json: { [email]: { id, email, client, uat, createdAt, updatedAt } }
function readAccounts() {
  try {
    const d = JSON.parse(fs.readFileSync(ACCOUNTS_FILE, "utf8"))
    return d && typeof d === "object" ? d : {}
  } catch {
    return {}
  }
}
function saveAccounts(a) {
  try {
    fs.writeFileSync(ACCOUNTS_FILE, JSON.stringify(a, null, 2))
  } catch (e) {
    log("写 accounts.json 失败:", String(e?.message || e))
  }
}
function persistAccount(entry) {
  const accounts = readAccounts()
  if (!accounts[entry.id]) return
  accounts[entry.id] = { ...accounts[entry.id], ...entry }
  saveAccounts(accounts)
}

// ---------------- 模型黑/白名单 ----------------
function readBlocked() {
  let raw = {}
  try { raw = JSON.parse(fs.readFileSync(BLOCKED_FILE, "utf8")) || {} } catch { raw = {} }
  const out = {}
  const cutoff = Date.now() - BLOCKED_TTL_DAYS * 86_400_000
  for (const [k, v] of Object.entries(raw)) {
    const at = Date.parse(v?.at || "")
    if (!Number.isFinite(at) || at >= cutoff) out[k] = v
  }
  if (Object.keys(out).length !== Object.keys(raw).length) {
    try { fs.writeFileSync(BLOCKED_FILE, JSON.stringify(out, null, 2)) } catch {}
  }
  return out
}
function markBlocked(model, reason) {
  const blocked = readBlocked()
  blocked[model] = { reason: String(reason).slice(0, 300), at: new Date().toISOString() }
  try { fs.writeFileSync(BLOCKED_FILE, JSON.stringify(blocked, null, 2)) } catch {}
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
  if (!model) return
  const ok = readOk()
  if (ok[model]) return
  ok[model] = new Date().toISOString()
  try { fs.writeFileSync(OK_FILE, JSON.stringify(ok, null, 2)) } catch {}
}

// ---------------- Clerk 会话 ----------------
function authError(message) {
  const e = new Error(message)
  e.status = 401
  return e
}

function jwtPayload(jwt) {
  try {
    const part = String(jwt).split(".")[1] || ""
    const json = Buffer.from(part.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")
    return JSON.parse(json)
  } catch { return null }
}

// 调 Clerk FAPI。__client cookie 会轮换（rotating token），有新的就存回去。
async function clerkCall(entry, method, pathname) {
  const url = `${FAPI}${pathname}${pathname.includes("?") ? "&" : "?"}_clerk_js_version=${CLERK_JS_VERSION}`
  const res = await fetch(url, {
    method,
    headers: {
      "user-agent": UA,
      accept: "application/json",
      cookie: `__client=${entry.client}`,
    },
    signal: AbortSignal.timeout(30_000),
  })

  let rotated = ""
  try {
    for (const sc of res.headers.getSetCookie?.() || []) {
      const m = /(?:^|[;,\s])__client=([^;]+)/.exec(sc)
      if (m && m[1]) rotated = m[1]
    }
  } catch {}
  if (rotated && rotated !== entry.client) {
    entry.client = rotated
    if (!entry.draft) persistAccount(entry)
  }

  const text = await res.text()
  const data = safeJson(text)
  if (!res.ok) {
    const msg = data?.errors?.[0]?.message || `HTTP ${res.status}`
    if (res.status === 401) throw authError(`Clerk ${pathname}: ${msg}`)
    throw new Error(`Clerk ${pathname} 失败: ${msg}`)
  }
  return data?.response ?? data
}

const jwtCache = new Map() // accountId → { jwt, exp }

async function ensureJwt(entry, force = false) {
  const cached = jwtCache.get(entry.id)
  if (!force && cached && cached.exp * 1000 - Date.now() > 20_000) return cached.jwt
  if (!entry.client) throw authError("这个账号没有 cookie，请重新登录")
  const client = await clerkCall(entry, "GET", "/v1/client")
  const sessions = Array.isArray(client?.sessions) ? client.sessions : []
  const active = sessions.find((s) => s.status === "active") || sessions[0]
  if (!active?.id) throw authError("Clerk 里没有可用的登录会话（cookie 已失效）")
  const tok = await clerkCall(entry, "POST", `/v1/client/sessions/${active.id}/tokens`)
  const jwt = tok?.jwt
  if (!jwt) throw new Error("Clerk 没有返回会话 token")
  const exp = Number(jwtPayload(jwt)?.exp) || Math.floor(Date.now() / 1000) + 50
  jwtCache.set(entry.id, { jwt, exp })
  return jwt
}

// /v1/me 要 Bearer jwt 和 __client cookie 一起带，少一个都是 401
async function clerkMe(entry, jwt) {
  const res = await fetch(`${FAPI}/v1/me?_clerk_js_version=${CLERK_JS_VERSION}`, {
    headers: {
      authorization: `Bearer ${jwt}`,
      cookie: `__client=${entry.client}`,
      "user-agent": UA,
      accept: "application/json",
    },
    signal: AbortSignal.timeout(30_000),
  })
  if (!res.ok) throw new Error(`Clerk /v1/me HTTP ${res.status}`)
  const data = await res.json().catch(() => null)
  return data?.response ?? data
}

function emailOf(me) {
  if (!me) return ""
  const list = Array.isArray(me.email_addresses) ? me.email_addresses : []
  const primary = list.find((e) => e.id && e.id === me.primary_email_address_id)
  return String(primary?.email_address || list[0]?.email_address || "").trim()
}

// ---------------- AI+ Pro 协议（纯 HTTP） ----------------
async function apiFetch(entry, pathname, opts = {}) {
  const { method = "POST", body, timeout = 60_000 } = opts
  const attempt = async () => {
    const jwt = await ensureJwt(entry)
    // 应用侧中间件要 __session 和 __client_uat 一起看：少了 uat 或 uat 是 0 都会当未登录，
    // uat 比会话最后活跃时间还大也会被当「在别处退出了」。没有 uat 就送个 1（实测可用）。
    const uat = entry.uat && entry.uat !== "0" ? entry.uat : "1"
    const cookies = [`__session=${jwt}`, `__client_uat=${uat}`]
    return fetch(SITE + pathname, {
      method,
      headers: {
        "content-type": "application/json",
        accept: "*/*",
        cookie: cookies.join("; "),
        "user-agent": UA,
        origin: SITE,
        referer: SITE + "/",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    })
  }
  let res = await attempt()
  if (res.status === 401) {
    await ensureJwt(entry, true)
    res = await attempt()
  }
  return res
}

async function apiPost(entry, pathname, body, timeout = 60_000) {
  const res = await apiFetch(entry, pathname, { method: "POST", body: body ?? {}, timeout })
  return { status: res.status, body: await res.text() }
}

async function probe(entry) {
  try {
    const r = await apiPost(entry, "/api/model", {}, 30_000)
    return r.status === 200
  } catch {
    return false
  }
}

async function listModels(entry) {
  const res = await apiPost(entry, "/api/model", {}, 60_000)
  if (res.status === 401) throw authError("/api/model HTTP 401")
  if (res.status !== 200) throw new Error(`/api/model HTTP ${res.status}`)
  const data = safeJson(res.body)
  return Array.isArray(data?.models) ? data.models : []
}

async function quota(entry) {
  const [ft, cr] = await Promise.all([
    apiPost(entry, "/api/memberships/free-tier-status", { org_uuid: "" }, 30_000).catch(() => null),
    apiPost(entry, "/api/memberships/credits", {}, 30_000).catch(() => null),
  ])
  return { freeTier: ft ? safeJson(ft.body) : null, credits: cr ? safeJson(cr.body) : null }
}

async function createChatSession(entry, incognito = 1) {
  const res = await apiPost(entry, "/api/chat-session/create", { app_slug: "ai-assistant", incognito }, 60_000)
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

async function chatOnce(entry, query, model) {
  const sessionId = await createChatSession(entry, 1)
  const res = await apiPost(entry, "/api/v2/chat-messages", {
    query,
    model: model || "auto",
    session_id: sessionId,
    web_search: false,
    file_url_metadata: [],
    time_zone: "Asia/Shanghai",
  }, CHAT_TIMEOUT)
  if (res.status === 401) throw authError("chat-messages HTTP 401")
  if (res.status !== 200) throw new Error(`chat-messages HTTP ${res.status}: ${String(res.body).slice(0, 300)}`)
  const parsed = parseSSE(res.body)
  if (parsed.error) throw new Error(parsed.error)
  markOk(model)
  return { ...parsed, model }
}

async function chat(entry, query, model) {
  try {
    return await chatOnce(entry, query, model)
  } catch (e) {
    const msg = String(e?.message || e)
    if (!/not allowed in this tier/i.test(msg)) throw e
    markBlocked(model, msg)
    const fallback = pickFallback(model)
    if (!fallback || fallback === model) throw e
    log(`模型 ${model} 不在当前层级，自动改用 ${fallback}`)
    const out = await chatOnce(entry, query, fallback)
    return { ...out, fellBack: true }
  }
}

// 同一账号的对话串行（AI+ Pro 一次只跑一轮）
const chatQueues = new Map()
function withChatLock(accountId, fn) {
  const prev = chatQueues.get(accountId) || Promise.resolve()
  const next = prev.then(fn, fn)
  chatQueues.set(accountId, next.then(() => {}, () => {}))
  return next
}

// ---------------- 登录：cookie / token ----------------
// 用户可以从浏览器复制整段 Cookie 头，也可以只复制 __client 的值。
function parseCookieInput(input) {
  const raw = String(input || "").trim()
  if (!raw) return { client: "", uat: "" }
  const pick = (name) => {
    const m = new RegExp(`(?:^|[;\\s"'])${name}=([^;\\s"']+)`).exec(raw)
    return m ? m[1] : ""
  }
  let client = pick("__client")
  if (!client && !raw.includes("=") && raw.split(".").length === 3) client = raw
  return { client, uat: pick("__client_uat") }
}

async function loginWithCookie(input) {
  const { client, uat } = parseCookieInput(input)
  if (!client) throw new Error("没有找到 __client cookie（浏览器 F12 → Application → Cookies → clerk.app.aiplus.pro）")

  // 先用一份草稿账号走一遍 Clerk，确认 cookie 真的能换出会话
  const draft = { id: `draft-${randomBytes(4).toString("hex")}`, email: "", client, uat, draft: true }
  const data = await clerkCall(draft, "GET", "/v1/client")
  const sessions = Array.isArray(data?.sessions) ? data.sessions : []
  const active = sessions.find((s) => s.status === "active") || sessions[0]
  if (!active?.id) throw new Error("这个 cookie 里没有可用的登录会话（可能已经在浏览器里退出登录了）")

  const jwt = await ensureJwt(draft, true)
  const me = await clerkMe(draft, jwt)
  const email = emailOf(me) || String(active.user?.primary_email_address?.email_address || "")
  if (!email) throw new Error("读不到账号邮箱，cookie 可能不完整")

  const draftEntry = { ...draft, id: email, email, client: draft.client, uat: draft.uat }
  if (await probe(draftEntry) !== true) throw new Error("这个账号的登录态用不了（/api/model 没返回 200）")

  const accounts = readAccounts()
  const now = new Date().toISOString()
  accounts[email] = {
    id: email,
    email,
    client: draft.client,
    uat: draft.uat || "",
    createdAt: accounts[email]?.createdAt || now,
    updatedAt: now,
  }
  saveAccounts(accounts)
  jwtCache.set(email, { jwt, exp: Number(jwtPayload(jwt)?.exp) || Math.floor(Date.now() / 1000) + 50 })
  log(`账号已保存: ${email}`)
  return { accountId: email, email }
}

// ---------------- 可选：浏览器登录（只用来抓 cookie） ----------------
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

async function cdpAlive(port, timeout = 3000) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeout) })
    return r.ok
  } catch { return false }
}

async function freePort(start = BASE_CDP_PORT) {
  const used = new Set(Object.values(readAccounts()).map((a) => Number(a.cdpPort)).filter(Boolean))
  for (let p = start; p < start + 60; p++) {
    if (used.has(p)) continue
    if (await cdpAlive(p)) continue
    const free = await new Promise((resolve) => {
      const s = net.createServer()
      s.once("error", () => resolve(false))
      s.once("listening", () => s.close(() => resolve(true)))
      s.listen(p, "127.0.0.1")
    })
    if (free) return p
  }
  return start
}

async function launch(profile, port, { url = `${SITE}/` } = {}) {
  const exe = chromePath()
  if (!exe) throw new Error("找不到 Chrome 或 Edge，请设置 AIPLUS_CHROME")
  fs.mkdirSync(profile, { recursive: true })
  for (const name of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) {
    try { fs.rmSync(path.join(profile, name), { force: true }) } catch {}
  }
  const args = [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate,MediaRouter",
    "--window-size=1280,900",
    url,
  ]
  log(`启动登录浏览器 · 端口 ${port}`)
    // 这里不能用 windowsHide：它会把 Chrome 的首个窗口设成 SW_HIDE，
  // 窗口存在、CDP 能连，但用户根本看不到它。登录窗口必须让它正常显示。
  const child = spawn(exe, args, { detached: true, stdio: "ignore", windowsHide: false })
  child.on("error", () => {})
  child.unref()
  for (let i = 0; i < 60; i++) {
    await sleep(500)
    if (await cdpAlive(port)) return child
  }
  throw new Error("浏览器启动超时")
}

async function closeChrome(port) {
  try {
    const v = await (await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) })).json()
    const ws = new WebSocket(v.webSocketDebuggerUrl)
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
    ws.send(JSON.stringify({ id: 1, method: "Browser.close" }))
    await sleep(800)
    try { ws.close() } catch {}
  } catch {}
}

// 通过 CDP 读浏览器里所有 cookie（含 httpOnly）
async function allCookies(port) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) })).json()
    const page = (list || []).find((t) => t.type === "page")
    if (!page?.webSocketDebuggerUrl) return []
    const ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
    let id = 0
    const waiting = new Map()
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data)
      if (d.id && waiting.has(d.id)) { waiting.get(d.id)(d); waiting.delete(d.id) }
    }
    const send = (method, params = {}) =>
      new Promise((resolve) => { const i = ++id; waiting.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params })) })
    const r = await send("Network.getAllCookies")
    try { ws.close() } catch {}
    return r.result?.cookies || []
  } catch { return [] }
}

const logins = new Map()

// 把登录窗口提到最前面：不然它可能被用户自己的浏览器盖住，
// 用户会以为要“在浏览器里登录”，结果在自己浏览器里登了。
async function focusWindow(port) {
  try {
    const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(3000) })).json()
    const page = (list || []).find((t) => t.type === "page")
    if (!page?.webSocketDebuggerUrl) return
    const ws = new WebSocket(page.webSocketDebuggerUrl)
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j })
    let id = 0
    const waiting = new Map()
    ws.onmessage = (m) => {
      const d = JSON.parse(m.data)
      if (d.id && waiting.has(d.id)) { waiting.get(d.id)(d); waiting.delete(d.id) }
    }
    const send = (method, params = {}) =>
      new Promise((resolve) => { const i = ++id; waiting.set(i, resolve); ws.send(JSON.stringify({ id: i, method, params })) })
    try { await send("Page.bringToFront") } catch {}
    try {
      const win = await send("Browser.getWindowForTarget", { targetId: page.id })
      const windowId = win.result?.windowId
      if (windowId) {
        await send("Browser.setWindowBounds", { windowId, bounds: { windowState: "normal", left: 120, top: 80, width: 1180, height: 860 } })
      }
    } catch {}
    try { ws.close() } catch {}
  } catch {}
}

async function startLogin() {
  // 同时只保留一个登录窗口：之前的还在等就关掉，免得用户面对好几个窗口分不清
  for (const old of logins.values()) {
    if (old.status === "pending") failLogin(old, "被新的登录取代")
  }
  const id = randomBytes(6).toString("hex")
  const profile = path.join(PROFILES_DIR, `login-${id}`)
  const cdpPort = await freePort()
  const run = { id, status: "pending", step: "等你在新弹出的窗口里登录 AI+ Pro", profile, cdpPort, startedAt: Date.now() }
  logins.set(id, run)
  log(`开始登录 ${id} · 新 profile ${path.basename(profile)} · 端口 ${cdpPort}`)
  try {
    await launch(profile, cdpPort)
  } catch (e) {
    run.status = "failed"
    run.error = String(e.message || e)
    return id
  }
  focusWindow(cdpPort).catch(() => {})
  run.timer = setInterval(() => { pollLogin(run).catch(() => {}) }, 2500)
  return id
}

async function pollLogin(run) {
  if (run.busy || run.status !== "pending") return
  if (Date.now() - run.startedAt > LOGIN_LIMIT_MS) { failLogin(run, "登录超时"); return }
  run.busy = true
  try {
    if (!(await cdpAlive(run.cdpPort))) {
      // 一次探测失败不算数：Chrome 加载页面时 /json/version 偶尔会慢一两秒，
      // 误判会把用户刚打开的登录窗口直接关掉。连续 3 次（约 7 秒）才算真关了。
      run.deadCount = (run.deadCount || 0) + 1
      if (run.deadCount >= 3) { failLogin(run, "登录窗口被关掉了"); return }
      return
    }
    run.deadCount = 0
    const cookies = await allCookies(run.cdpPort)
    const client = cookies.find((c) => c.name === "__client" && String(c.domain).includes("clerk"))
    const uat = cookies.find((c) => c.name === "__client_uat" && String(c.domain).includes("aiplus"))
    if (!client?.value || !uat?.value || uat.value === "0") return

    run.step = "已登录，正在保存账号"
    const out = await loginWithCookie(`__client=${client.value}; __client_uat=${uat.value}`)
    clearInterval(run.timer)
    run.status = "done"
    run.accountId = out.accountId
    run.email = out.email
    log(`新账号已添加: ${out.email}`)
    // 登录完就关窗口、删临时 profile：之后只用 cookie 换 token，不再需要浏览器
    closeChrome(run.cdpPort)
      .then(() => fs.rm(run.profile, { recursive: true, force: true, maxRetries: 3 }, () => {}))
      .catch(() => {})
  } catch (e) {
    run.lastError = String(e.message || e)
    // 把原因也写进 step，不然用户只能干等
    run.step = `检测到登录，但保存失败：${run.lastError}`
  } finally {
    run.busy = false
  }
}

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

function cleanStaleLogins() {
  try {
    for (const name of fs.readdirSync(PROFILES_DIR)) {
      if (!name.startsWith("login-")) continue
      try { fs.rmSync(path.join(PROFILES_DIR, name), { recursive: true, force: true, maxRetries: 2 }) } catch {}
    }
  } catch {}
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
  // 只有带 cookie 的账号才可用；旧版（v0.2 及以前）的 Chrome profile 账号没有 cookie，
  // 别让它抢默认账号。
  if (want && accounts[want]) return accounts[want].client ? accounts[want] : null
  // 没指定、或指定了不存在的 handle（旧版凭据）：用第一个有 cookie 的账号
  return Object.values(accounts).find((a) => a.client) || null
}

function accountList() {
  return Object.values(readAccounts()).map((a) => ({
    id: a.id,
    email: a.email || a.id,
    createdAt: a.createdAt,
    hasCookie: Boolean(a.client),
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

    if (p === "/v1/accounts") return json(res, 200, { accounts: accountList() })

    const del = p.match(/^\/v1\/accounts\/(.+)$/)
    if (del && req.method === "DELETE") {
      const id = decodeURIComponent(del[1])
      const accounts = readAccounts()
      if (!accounts[id]) return json(res, 404, { error: { message: "没有这个账号" } })
      delete accounts[id]
      saveAccounts(accounts)
      jwtCache.delete(id)
      log("账号已删除:", id)
      return json(res, 200, { ok: true })
    }

    if (p === "/v1/login/cookie" && req.method === "POST") {
      const body = await readBody(req)
      try {
        const out = await loginWithCookie(body.cookie ?? body.token ?? body)
        return json(res, 200, { ok: true, ...out })
      } catch (e) {
        return json(res, 400, { ok: false, error: { message: String(e?.message || e) } })
      }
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
        lastError: run.lastError || "",
      })
    }

    if (p === "/v1/status") {
      const entry = accountFor(req)
      if (!entry) return json(res, 200, { signedIn: false, accounts: 0 })
      const ok = await probe(entry)
      return json(res, 200, {
        signedIn: ok,
        account: entry.id,
        email: entry.email || entry.id,
        accounts: accountList().length,
        mode: "http",
        ...(ok ? {} : { reason: "cookie 的登录态不可用，请重新登录" }),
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
      const models = await listModels(entry)
      const ok = readOk()
      const all = url.searchParams.get("all") === "1"
      let list = models.filter((m) => m.available !== false)
      if (!all) list = list.filter((m) => ok[m.model])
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
      return json(res, 200, { account: entry.id, ...(await quota(entry)) })
    }

    if (p === "/v1/chat/completions" && req.method === "POST") {
      const payload = await readBody(req)
      const entry = accountFor(req)
      if (!entry) return json(res, 401, { error: { message: "还没有登录任何 AI+ Pro 账号" } })
      const model = payload.model || "auto"
      const tools = Array.isArray(payload.tools) ? payload.tools : []
      const toolChoice = payload.tool_choice
      const query = messagesToQuery(payload.messages, tools, toolChoice)
      if (!query.trim()) return json(res, 400, { error: { message: "messages 为空" } })

      const result = await withChatLock(entry.id, () => chat(entry, query, model))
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
  log(`aiplus engine ${VERSION}（cookie 版，纯 HTTP）监听 http://127.0.0.1:${PORT}`)
  log(`账号数: ${accountList().length}`)
  cleanStaleLogins()
})

process.on("SIGTERM", () => { server.close(); process.exit(0) })
