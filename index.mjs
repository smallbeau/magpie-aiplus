// magpie-aiplus
//
// 把 https://app.aiplus.pro/ 的模型接进 magpie，作为一个文本对话供应商。
// provider id 是 `aiplus`，模型 id 沿用 AI+ Pro 自己的写法，如
// `aiplus/openai/gpt-5.4-nano`、`aiplus/anthropic/claude-opus-5`。
//
// AI+ Pro 没有对外的 OpenAI 兼容 API：它的内部接口用 Clerk 登录态认证，
// 而 Clerk 的 __session 只有 60 秒寿命。所以这里配一个本地引擎：
// 引擎存的是 __client cookie，直接向 Clerk 换 60 秒的 __session JWT，
// 再拿 JWT 调 AI+ Pro 的内部接口——全程纯 HTTP，不常驻浏览器，
// 浏览器里退出登录、关掉浏览器都不影响这里。
// 引擎对外暴露 OpenAI 兼容的 /v1/*，magpie 只把它当成一个普通供应商。
//
// 登录方式：粘贴 __client cookie（推荐）或浏览器登录（窗口只用来抓 cookie）。
// 多账号：每个账号在 accounts.json 里一份 cookie，请求通过 x-aiplus-account 头路由。
//
// 每次对话都用 incognito 会话（/api/chat-session/create 带 incognito:1），
// 所以内容不会出现在 AI+ Pro 网站的聊天历史里。

import { spawn } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

const PROVIDER = "aiplus"
const PROVIDER_NAME = "AI+ Pro"
const ENGINE_PORT = Number(process.env.AIPLUS_ENGINE_PORT || 18630)
const ENGINE_START_MS = 60_000
const CONTROL_TIMEOUT_MS = 30_000
const LOGIN_LIMIT_MS = 15 * 60_000
const REFRESH_LEAD_MS = 10 * 60_000
const DEFAULT_CONTEXT = 200_000
const DEFAULT_OUTPUT = 16_000

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ENGINE_MAIN = path.join(HERE, "engine", "main.mjs")
const ENGINE_LOGS = path.join(os.homedir(), ".magpie", "magpie-aiplus", "engine.log")

// 登录前也能显示的常用模型；登录后由引擎的 /v1/models 覆盖成全量列表。
// 下面这几个都在免费层级实测可用（见 README 的“哪些模型能用”）。
const SEED_MODELS = {
  "openai/gpt-5.4-nano": "GPT-5.4 Nano",
  "deepseek/deepseek-v4.1-flash": "DeepSeek V4.1 Flash",
  "google/gemini-3.6-flash": "Gemini 3.6 Flash",
  "qwen/qwen3.7-flash": "Qwen3.7 Flash",
  "moonshotai/kimi-k2.6": "Kimi K2.6",
  "minimax/minimax-m3.1-flash": "MiniMax M3.1 Flash",
  "openai/gpt-5.6-luna-pro": "GPT-5.6 Luna Pro",
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const origin = () => `http://127.0.0.1:${ENGINE_PORT}`
const baseURL = () => `${origin()}/v1`

async function running() {
  try {
    const res = await fetch(`${origin()}/v1/health`, { signal: AbortSignal.timeout(2000) })
    const body = res.ok ? await res.json() : null
    return body?.engine === "aiplus" ? String(body.version || "?") : ""
  } catch {
    return ""
  }
}

let starting = null
let checkedAt = 0

function ensureEngine({ force = false } = {}) {
  if (process.env.AIPLUS_ENGINE) return Promise.resolve(true)
  if (!force && Date.now() - checkedAt < 30_000) return Promise.resolve(true)
  starting ??= (async () => {
    if (await running()) return true
    if (!fs.existsSync(ENGINE_MAIN)) return false
    const child = spawn(process.execPath, [ENGINE_MAIN], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, AIPLUS_PARENT_PID: String(process.pid) },
    })
    child.on("error", () => {})
    child.unref()
    const end = Date.now() + ENGINE_START_MS
    while (Date.now() < end) {
      await sleep(500)
      if (await running()) return true
    }
    return false
  })().then((ok) => {
    if (ok) checkedAt = Date.now()
    starting = null
    return ok
  })
  return starting
}

// 账号标识：magpie 把 refresh/access（oauth）或 key（api）当作账号的 handle 传回来。
function accountOf(auth) {
  const value = auth?.type === "api" ? auth.key : auth?.refresh || auth?.access
  return typeof value === "string" ? value.trim() : ""
}

async function control(pathname, method = "GET", account = "", body = null) {
  if (!(await ensureEngine())) return null
  try {
    const headers = {}
    if (account) headers["x-aiplus-account"] = account
    if (body) headers["content-type"] = "application/json"
    return await fetch(`${origin()}${pathname}`, {
      method,
      headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(CONTROL_TIMEOUT_MS),
    })
  } catch (e) {
    // 只在失败时说一声：成功不打日志，免得每 2 秒的轮询把 app.log 刷满
    console.log(`[aiplus] 引擎请求失败 ${method} ${pathname}: ${String(e?.message || e)}`)
    checkedAt = 0
    return null
  }
}

function modelEntry(id, name, extra = {}) {
  return {
    id,
    name: name || id,
    // AI+ Pro 的接口只收一段 query 文本，没有原生 function calling。
    // 引擎在提示层转发工具清单、把 <tool_call> 翻译成 tool_calls，所以对外可当作支持 tools。
    tool_call: true,
    reasoning: false,
    attachment: false,
    modalities: { input: ["text"], output: ["text"] },
    limit: { context: DEFAULT_CONTEXT, output: DEFAULT_OUTPUT },
    cost: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
    ...extra,
  }
}

function seedModels() {
  const out = {}
  for (const [id, name] of Object.entries(SEED_MODELS)) out[id] = modelEntry(id, name)
  return out
}

export const AiplusPlugin = async (_input, options) => {
  const opt = options && typeof options === "object" ? options : {}

  async function cookieLogin(inputs) {
    const cookie = String(inputs?.cookie ?? "").trim()
    if (!cookie) return { type: "failed", error: "AI+ Pro 登录：cookie 不能为空" }
    const res = await control("/v1/login/cookie", "POST", "", { cookie })
    if (!res) return { type: "failed", error: `aiplus 引擎没有启动，日志在 ${ENGINE_LOGS}` }
    const body = await res.json().catch(() => null)
    if (!res.ok || !body?.ok) {
      return { type: "failed", error: `AI+ Pro 登录：${body?.error?.message || `HTTP ${res.status}`}` }
    }
    const accountId = String(body.accountId || body.email || "").trim()
    if (!accountId) return { type: "failed", error: "AI+ Pro 登录：引擎没有返回账号" }
    return {
      type: "success",
      key: accountId,
      accountId,
      ...(body.email ? { email: body.email } : {}),
      metadata: { source: "cookie", email: body.email || accountId },
    }
  }

  async function browserLogin() {
    const res = await control("/v1/login", "POST")
    if (!res?.ok) {
      throw new Error(
        res
          ? `aiplus 引擎没能开始登录（HTTP ${res.status}）`
          : `aiplus 引擎没有启动，日志在 ${ENGINE_LOGS}`,
      )
    }
    const body = await res.json().catch(() => ({}))
    return {
      // 不给链接：点开链接只会在用户自己的浏览器里打开，插件看不到那个登录态。
      // 登录窗口已经由引擎弹出来了。
      url: "",
      instructions:
        "请在弹出的**新窗口**里登录（不是平时用的浏览器——插件读不到它的 cookie）。" +
        "登录成功后窗口会自动关闭，账号会自动保存；之后引擎只用 cookie 换 token，不再开浏览器。" +
        "如果这个新窗口里 Google 登录被拦，请改用「粘贴 Cookie 登录」。",
      method: "auto",
      async callback() {
        const end = Date.now() + LOGIN_LIMIT_MS
        while (Date.now() < end) {
          await sleep(2000)
          const st = await control(`/v1/login/${body.id}`)
          // 引擎重启过 / 这次登录已经不在内存里：别再傻等 15 分钟
          if (st && st.status === 404) {
            return { type: "failed", error: "AI+ Pro 登录：这次登录已失效（引擎重启过），请重新点击登录" }
          }
          if (!st?.ok) continue
          const state = await st.json().catch(() => null)
          if (!state) continue
          if (state.status === "done") {
            const accountId = String(state.accountId || state.email || "").trim()
            if (!accountId) continue
            return {
              type: "success",
              refresh: accountId,
              access: accountId,
              expires: Date.now() + 30 * 86_400_000,
              accountId,
              ...(state.email ? { email: state.email } : {}),
            }
          }
          if (state.status === "failed") {
            return { type: "failed", error: `AI+ Pro 登录：${state.error || "没有完成"}` }
          }
        }
        return { type: "failed", error: "AI+ Pro 登录：没有在时限内完成" }
      },
    }
  }

  if (!process.env.AIPLUS_ENGINE) ensureEngine().catch(() => {})

  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      const was = cfg.provider[PROVIDER] ?? {}
      cfg.provider[PROVIDER] = {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: baseURL(),
        ...was,
        models: { ...seedModels(), ...(was.models ?? {}) },
      }
    },

    auth: {
      provider: PROVIDER,
      // 每个账号在引擎里是独立的浏览器，所以多账号可以并行；
      // 同一账号的请求由引擎内部排队。
      maxConcurrency: 2,
      refreshLead: REFRESH_LEAD_MS,
      methods: [
        {
          type: "api",
          label: "AI+ Pro（粘贴 Cookie 登录）",
          prompts: [
            {
              type: "password",
              key: "cookie",
              message:
                "AI+ Pro 的 __client cookie：浏览器登录 app.aiplus.pro 后，F12 → Application → Cookies → https://clerk.app.aiplus.pro → 复制 __client 的值（也可以直接粘贴整段 Cookie）",
              validate: (v) => (String(v ?? "").trim() ? undefined : "必填"),
            },
          ],
          authorize: cookieLogin,
        },
        { type: "oauth", label: "AI+ Pro（浏览器登录）", authorize: browserLogin },
      ],

      async refresh(auth) {
        // 登录态由引擎自己用 __client cookie 换 Clerk token 维护，不依赖浏览器。
        const account = accountOf(auth)
        if (!account) throw Object.assign(new Error("aiplus account has no handle"), { signIn: "expired" })
        const st = await control("/v1/status", "GET", account)
        if (!st?.ok) throw new Error("aiplus engine unreachable")
        const state = await st.json().catch(() => null)
        if (!state?.signedIn) {
          throw Object.assign(new Error("AI+ Pro session refused"), { signIn: "expired" })
        }
        return { expires: Date.now() + 30 * 86_400_000 }
      },

      async usage(getAuth) {
        const account = accountOf(await getAuth())
        const res = await control("/v1/quota", "GET", account)
        if (!res) return { error: "aiplus engine unreachable" }
        if (res.status === 401) return { error: "账号没有登录", signIn: "expired" }
        if (!res.ok) return { error: `额度读不到（HTTP ${res.status}）` }
        const q = await res.json().catch(() => null)
        if (!q) return { error: "额度响应无法解析" }

        const windows = []
        const free = q.freeTier?.data?.status
        if (free && typeof free.remaining_percent === "number") {
          windows.push({
            name: "每日免费额度",
            used: Math.max(0, Math.min(100, 100 - free.remaining_percent)),
          })
        }
        const limits = q.credits?.credit_limits
        for (const [key, label] of [["weekly", "周额度"], ["monthly", "月额度"]]) {
          const w = limits?.[key]
          if (!w || typeof w.limit !== "number" || w.limit <= 0) continue
          const consumed = typeof w.consumed === "number" ? w.consumed : 0
          windows.push({ name: label, used: Math.max(0, Math.min(100, (consumed / w.limit) * 100)) })
        }

        const plan = q.credits?.highest_membership
          ? `${PROVIDER_NAME} · ${q.credits.highest_membership}`
          : PROVIDER_NAME
        const remaining = q.credits?.remaining_credits
        const card = { plan }
        if (typeof remaining === "number") card.user = `剩余 ${Math.round(remaining * 100) / 100} credits`
        if (free?.resets_at) card.until = String(free.resets_at).slice(0, 19).replace("T", " ")
        if (windows.length) return { ...card, windows, signIn: "kept" }
        return { ...card, error: "没有结构化额度" }
      },

      async loader(getAuth) {
        return {
          baseURL: baseURL(),
          apiKey: "aiplus-local",
          // 每个请求都要告诉引擎用哪个账号的浏览器，所以自己包一层 fetch。
          async fetch(input, init) {
            const auth = await getAuth()
            const account = accountOf(auth)
            if (!account) {
              throw Object.assign(new Error("aiplus account has no handle"), { signIn: "expired" })
            }

            const incoming = new Headers(init?.headers)
            const send = async () => {
              await ensureEngine()
              const headers = new Headers(incoming)
              headers.set("x-aiplus-account", account)
              return fetch(input, {
                method: init?.method,
                headers,
                body: init?.body,
                signal: init?.signal,
              })
            }
            let res
            try {
              res = await send()
            } catch (err) {
              if (init?.signal?.aborted || !(await ensureEngine({ force: true }))) throw err
              res = await send()
            }
            const out = new Headers(res.headers)
            out.delete("content-length")
            if (res.status === 401) out.set("x-magpie-sign-in", "expired")
            else if (res.ok) out.set("x-magpie-sign-in", "kept")
            return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out })
          },
        }
      },
    },

    provider: {
      id: PROVIDER,
      async models(provider) {
        const fallback = provider?.models ?? seedModels()
        const res = await control("/v1/models")
        if (!res?.ok) return fallback
        const body = await res.json().catch(() => null)
        const list = Array.isArray(body?.data) ? body.data : []
        const out = {}
        for (const m of list) {
          if (!m?.id) continue
          out[m.id] = modelEntry(m.id, m.name, {
            limit: {
              context: Number.isFinite(m.context) && m.context > 0 ? m.context : DEFAULT_CONTEXT,
              output: DEFAULT_OUTPUT,
            },
          })
        }
        return Object.keys(out).length ? out : fallback
      },
    },
  }
}

export default AiplusPlugin
