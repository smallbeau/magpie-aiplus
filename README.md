# magpie-aiplus

把 [AI+ Pro](https://app.aiplus.pro/) 的模型接进 [magpie](https://github.com/miqdadbadjuber/magpie)，当作一个文本对话供应商。provider id 是 `aiplus`，模型 id 沿用 AI+ Pro 自己的写法，比如 `aiplus/openai/gpt-5.4-nano`、`aiplus/deepseek/deepseek-v4.1-flash`。

用的是 AI+ Pro 账号自己的每日免费额度，和你在网站上用的是同一份额度。

## 为什么需要一个本地引擎

AI+ Pro 没有对外的 OpenAI 兼容 API。它的内部接口用 Clerk 登录态认证，而 Clerk 的 `__session` 只有 **60 秒**寿命——复制出来的 token 过了一会儿就是废的，异步对话根本走不完一轮。

所以这个插件配了一个本地小引擎（`engine/main.mjs`），**全程纯 HTTP，不常驻浏览器**：

- 账号里存的是 Clerk 的 `__client` cookie（长期有效）；
- 每次要用 token 时，引擎直接向 Clerk 的 FAPI（`clerk.app.aiplus.pro`）换一个新的 `__session` JWT（60 秒），再拿它调 AI+ Pro 的内部接口；
- 所以你**在浏览器里退出登录、关掉浏览器、清 cookie，都不影响 magpie 里的使用**；
- 对外暴露 OpenAI 兼容的 `/v1/models`、`/v1/chat/completions`，magpie 只把它当一个普通供应商。

不再有常驻的 Chrome，任务栏/进程里都看不到浏览器。只有「浏览器登录」那个登录方式会临时弹一个可见窗口（用来抓 cookie，登完就关）。

**不写网站聊天历史**：每次对话都新建一个 `incognito` 会话（`/api/chat-session/create` 带 `incognito: 1`），内容不会出现在 AI+ Pro 网站的聊天记录里。

## 安装

```bash
# 直接装本地目录
git clone https://github.com/<你的用户名>/magpie-aiplus.git
magpie plugin add ./magpie-aiplus
magpie plugin login aiplus
```

`magpie plugin login aiplus` 会让你选登录方式：

### 方式一：粘贴 Cookie（推荐）

1. 在自己常用的浏览器里打开 <https://app.aiplus.pro/> 并登录；
2. 按 F12 → **Application**（应用）→ **Cookies** → 选 `https://clerk.app.aiplus.pro`；
3. 找到 **`__client`**，双击它的值复制（很长的一串）；
4. 在 magpie 的提示里粘贴进去（也可以直接粘贴整段 Cookie 头）。

引擎会拿这个 cookie 向 Clerk 验证、换出会话 token，确认能调 `/api/model` 后保存账号。

### 方式二：浏览器登录

引擎会弹出一个全新的可见 Chrome 窗口（会自动置前），**你必须在这个新窗口里登录**——它用的是独立 profile，你平时那个浏览器里的登录态它看不到。登录后引擎从窗口里抓 `__client` cookie 保存，然后关掉浏览器。以后不再需要浏览器。

> 注：用 Google 账号登录时，Chrome 带调试端口可能被 Google 拦（“此浏览器或应用可能不安全”），这种情况用方式一。

登录成功后可以直接验证：

```bash
magpie provider test aiplus openai/gpt-5.4-nano
```

## 用法

```bash
# 问一句
magpie ask "用一句话解释什么是卷积" --model aiplus/openai/gpt-5.4-nano

# 换模型
magpie ask "..." --model aiplus/deepseek/deepseek-v4.1-flash

# 看剩余额度
magpie plugin list            # aiplus 那一行会显示每天的免费额度

# 在 pi / 其他客户端里
# baseURL  http://127.0.0.1:3425/v1   （magpie 网关）
# model    aiplus/openai/gpt-5.4-nano
```

模型必须带 `aiplus/` 前缀，因为模型 id 本身含有斜杠。

## 哪些模型能用

免费层级只放行一部分模型，其余的调用会返回 `model ... is not allowed in this tier`。插件会**自动记住**被拒的模型（存在 `~/.magpie/magpie-aiplus/blocked-models.json`），之后不再显示，所以第一次踩坑之后就清干净了。

实测免费层级可用的（27 个）：

```
openai/gpt-4.1-mini            openai/gpt-5.4-nano
openai/gpt-5.6-luna            openai/gpt-5.6-luna-pro
deepseek/deepseek-v4-flash-0731  deepseek/deepseek-v4.1-flash
~deepseek/deepseek-flash-latest
google/gemini-3-flash-preview  google/gemini-3.6-flash
qwen/qwen3-32b                 qwen/qwen3.7-flash
qwen/qwen3.8-flash             qwen/qwen3.7-plus
qwen/qwen3-vl-235b-a22b-instruct  qwen/qwen3-vl-8b-thinking
minimax/minimax-m2.7           minimax/minimax-m3
minimax/minimax-m3.1-flash
moonshotai/kimi-k2.5           moonshotai/kimi-k2.6
xiaomi/mimo-v2.6-flash         xiaomi/mimo-v2.6-pro
meta-llama/llama-3.1-70b-instruct  meta-llama/llama-4-maverick
mistralai/mistral-small-3.2-24b-instruct  mistralai/mistral-small-2603
perplexity/sonar
```

已知被拒的：`openai/gpt-4o`、`openai/gpt-6-luna`、`openai/gpt-6-luna-pro`、`google/gemini-3.7-flash`、`anthropic/claude-haiku-5.5`，以及大部分 `cost >= 3` 的高级模型。

想重新试一遍被标记的模型：

```bash
curl -s http://127.0.0.1:18630/v1/blocked/reset
```

## 工具调用（读本地文件等）

AI+ Pro 的接口只有一段 `query` 文本，**不认 `tools` 参数**（实测传 OpenAI 的 `tools` 和旧的 `functions` 都会被直接忽略，模型只会说“我无法访问你设备上的文件系统”）。

所以引擎在提示层做了一层转换：

1. 客户端传来的 `tools`（JSON Schema）被翻译成一段工具清单写进 query；
2. 要求模型用 `<tool_call>{"name":…,"arguments":…}</tool_call>` 的格式发调用；
3. 引擎把这些标记解析回标准的 OpenAI `tool_calls`，`finish_reason` 置为 `tool_calls`；
4. 客户端执行工具后，`role: "tool"` 的结果再被拼回 query，模型接着往下做。

对客户端来说它就是一只支持 function calling 的普通模型，`read` / `bash` / `edit` 这些工具由客户端真正执行，模型只负责决定调什么。

```bash
# 只给工具、不强迫调用时，模型会自己决定
curl -s http://127.0.0.1:18630/v1/chat/completions -H 'content-type: application/json' -d '{
  "model":"openai/gpt-5.4-nano",
  "messages":[{"role":"user","content":"读一下 package.json 告诉我 name 字段"}],
  "tools":[{"type":"function","function":{"name":"read_file","description":"读取本地文件",
    "parameters":{"type":"object","properties":{"path":{"type":"string"}},"required":["path"]}}}]
}'
```

模型越强越稳（`gpt-5.4-nano` / `gpt-5.6-luna-pro` / `deepseek-v4.1-flash` / `kimi-k2.6` 都稳定按格式输出）；小模型偶尔会把同一个调用写两遍，引擎会去重。

## 多个账号

每个账号在 `accounts.json` 里存自己的一份 `__client` cookie，互不影响：

- 在 magpie 里点“添加新账号”，选「粘贴 Cookie 登录」，粘另一个号的 `__client` 即可，账号 id 就是邮箱；
- 请求通过 `x-aiplus-account` 头路由到对应账号；不带这个头就用第一个账号；
- 同一个账号的请求串行（AI+ Pro 一次只能跑一轮），**不同账号可以同时跑**，
  插件声明 `maxConcurrency: 2`，所以两个号能并行、同一个号不会自己打架；
- Clerk 会轮换 `__client`（rotating token），引擎每次调 FAPI 都会把新的 cookie 存回去。

```bash
curl -s http://127.0.0.1:18630/v1/accounts                    # 列账号
curl -s -X DELETE 'http://127.0.0.1:18630/v1/accounts/<邮箱>'   # 删账号
```

旧的「Chrome profile」账号（v0.2 及以前）里没有 cookie，升级后需要重新登录一次（`magpie plugin login aiplus`）。

## 限制

- **工具调用是提示层模拟的**，不是原生 function calling：格式靠提示词约束，弱模型可能偶尔输出不合格式的调用（引擎解析不到就当普通文本返回）。
- **图片、文件上传、联网搜索没接**（AI+ Pro 的 `file_url_metadata` 没做）。
- **同一个账号并发 1**：引擎会串行处理同一账号的请求，同时发两个会排队。不同账号互不影响。
- **额度共享**：插件用的是 AI+ Pro 每天免费共享的那份额度，和网页端是同一份。多账号不叠加每日免费池，但每个号有自己的 credits。
- **流式是伪流式**：AI+ Pro 的 SSE 得等整轮跑完才能拿到完整结果，所以插件是拿到全文后再分块吐出去。首字延迟等于整轮耗时。

## 结构

```
magpie-aiplus/
├── package.json
├── index.mjs              magpie 插件：注册 provider、登录（粘贴 Cookie / 浏览器）、额度、模型列表
├── engine/
│   ├── main.mjs           本地引擎：Clerk token 刷新 + AI+ Pro 协议 + OpenAI 兼容层（纯 HTTP）
│   └── seed-ok-models.json  内置的已验证模型清单（首次运行兜底）
├── accounts.json          账号表（邮箱 → __client cookie + __client_uat）
├── blocked-models.json    当前层级不让用的模型（30 天后自动重试）
├── ok-models.json         实测能用的模型（排前面当默认）
└── README.md
```

## 排错

引擎日志在 `~/.magpie/magpie-aiplus/engine.log`。

```bash
# 引擎活没活
curl -s http://127.0.0.1:18630/v1/health

# 有哪些账号
curl -s http://127.0.0.1:18630/v1/accounts

# 登录态还在不在
curl -s http://127.0.0.1:18630/v1/status

# 看剩余额度
curl -s http://127.0.0.1:18630/v1/quota

# 直接用 cookie 登录（不需要浏览器）
curl -s -X POST http://127.0.0.1:18630/v1/login/cookie \
  -H 'content-type: application/json' \
  -d '{"cookie":"__client=...; __client_uat=..."}'

# 或者让引擎开一个可见窗口，你在里面登录
curl -s -X POST http://127.0.0.1:18630/v1/login
curl -s http://127.0.0.1:18630/v1/login/<上一步返回的 id>   # 查这次登录的进度
```

引擎默认监听 `127.0.0.1:18630`。端口被占用时用环境变量 `AIPLUS_ENGINE_PORT` 改。

Chrome 没装在默认位置的话，用 `AIPLUS_CHROME` 指定可执行文件路径（Edge 也可以）；只在「浏览器登录」那条路径才会用到 Chrome。
