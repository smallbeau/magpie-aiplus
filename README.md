# magpie-aiplus

把 [AI+ Pro](https://app.aiplus.pro/) 的模型接进 [magpie](https://github.com/miqdadbadjuber/magpie)，当作一个文本对话供应商。provider id 是 `aiplus`，模型 id 沿用 AI+ Pro 自己的写法，比如 `aiplus/openai/gpt-5.4-nano`、`aiplus/deepseek/deepseek-v4.1-flash`。

用的是 AI+ Pro 账号自己的每日免费额度，和你在网站上用的是同一份额度。

## 为什么需要一个本地引擎

AI+ Pro 没有对外的 OpenAI 兼容 API。它的内部接口用 Clerk 登录态认证，而 Clerk 的 `__session` 只有 **60 秒**寿命——复制出来的 token 过了一会儿就是废的，异步对话根本走不完一轮。

所以这个插件配了一个本地小引擎（`engine/main.mjs`）：

- 常驻一个 Chrome（独立 profile，登录一次就够了），**无头运行**（`--headless=new`），任务栏和屏幕上都不会出现窗口；
- 在已登录的页面里直接 `fetch` AI+ Pro 的内部接口，由浏览器自己刷新 token，永远不会过期；
- 对外暴露 OpenAI 兼容的 `/v1/models`、`/v1/chat/completions`，magpie 只把它当一个普通供应商。

浏览器什么时候开、什么时候关：

| 时机 | 行为 |
| --- | --- |
| 登录 | 开**可见**窗口（你要亲眼输密码），登录成功或窗口被关掉后自动清理临时 profile |
| 第一次有请求 | 拉起**无头**浏览器，之后一直复用（问 10 次还是同 1 个进程） |
| 浏览器崩了 / 被关掉 | 下一次请求自动重新拉起 |
| 闲置 30 分钟 | 自动关掉省内存，下次请求再拉起 |

一个账号一个进程，两个账号就是两个无头进程，但都不可见。如果哪天无头在某些机器上起不来，会自动退回「屏幕外窗口」模式（`--window-position=-32000,-32000`），功能一样，只是任务栏会看到窗口。

**不写网站聊天历史**：每次对话都新建一个 `incognito` 会话（`/api/chat-session/create` 带 `incognito: 1`），内容不会出现在 AI+ Pro 网站的聊天记录里。

## 安装

```bash
# 直接装本地目录
git clone https://github.com/<你的用户名>/magpie-aiplus.git
magpie plugin add ./magpie-aiplus
magpie plugin login aiplus
```

登录时会弹出一个 Chrome 窗口（这是唯一会出现的窗口），在里面登录 AI+ Pro 即可。登录一次之后，插件会把浏览器改成无头后台运行，以后既不用再登录，也看不到窗口。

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

每个账号用自己独立的 Chrome profile 和调试端口，互相看不到对方的 cookie：

- 在 magpie 里点“添加新账号”时，引擎会开一个**全新的空 profile**，弹出的是登录页，
  不会跳进你之前已经登录好的那个账号。登录成功后引擎记下邮箱，账号 id 就是邮箱。
- 请求通过 `x-aiplus-account` 头路由到对应账号的浏览器；不带这个头就用第一个账号。
- 同一个账号的请求串行（AI+ Pro 一次只能跑一轮），**不同账号可以同时跑**，
  插件声明 `maxConcurrency: 2`，所以两个号能并行、同一个号不会自己打架。
- 登录窗口被关掉、或 15 分钟没登录成功，引擎会自动关浏览器、删掉临时 profile。

```bash
curl -s http://127.0.0.1:18630/v1/accounts                    # 列账号
curl -s -X DELETE 'http://127.0.0.1:18630/v1/accounts/<邮箱>'   # 删账号（顺带关掉它的浏览器）
```

旧的单 profile 版本登录过的账号，引擎第一次启动会直接认成第一个账号，不用重新登录。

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
├── index.mjs              magpie 插件：注册 provider、登录、额度、模型列表
├── engine/
│   └── main.mjs           本地引擎：Chrome + CDP + AI+ Pro 协议 + OpenAI 兼容层
├── accounts.json          账号表（邮箱 → profile + 调试端口）
├── profiles/              每个账号一个 Chrome profile
├── chrome-profile/        旧版单账号的 profile（已迁成第一个账号）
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

# 加一个新账号（会弹一个干净的新窗口）
curl -s -X POST http://127.0.0.1:18630/v1/login
curl -s http://127.0.0.1:18630/v1/login/<上一步返回的 id>   # 查这次登录的进度
```

引擎默认监听 `127.0.0.1:18630`。第一个账号沿用旧版端口 `19301`，之后每个新账号从 `19302` 往上找一个空闲端口。profile 在 `~/.magpie/magpie-aiplus/`。端口被占用时用环境变量 `AIPLUS_ENGINE_PORT` / `AIPLUS_CDP_PORT` 改。

Chrome 没装在默认位置的话，用 `AIPLUS_CHROME` 指定可执行文件路径（Edge 也可以）。
