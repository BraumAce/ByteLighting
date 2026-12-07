---
url: >-
  https://blog.bytelighting.cn/ByteLighting/ai/agent/harness-engineering/agent-infinite-loop-guardrails.md
---
一个 agent 卡进死循环时，症状很单调：模型带着同样的参数反复调用同一个失败的工具，直到跑满迭代上限或者账单告警。根因不在模型，而在循环本身——没有任何一层代码在数「这是第几次尝试」，而每一轮重试又会把整段对话重新发一遍，成本随轮数滚雪球。

OpenRouter 在 [How to Stop an AI Agent Stuck in an Infinite Loop](https://openrouter.ai/blog/tutorials/ai-agent-infinite-loop/) 里用六个模型实测了一套防护，本文在其基础上补齐背后的原理。四道防线从进程内到进程外依次是 doom-loop 检测、`loopKey` 归一化、`stopWhen` 步数与成本上限、API Key 额度上限；前三道跑在你的 agent 进程里，第四道由服务端强制执行。

## 1. Agent 循环与它唯一的出口

模型自己并不执行任何代码，它能做的只是输出一段结构化的工具调用请求（工具名 + JSON 参数）；真正执行工具的是你的进程，执行结果以 tool 消息的身份追加回对话，然后整段对话重新发给模型。`system` / `user` / `assistant` / `tool` 四类消息共同构成上下文，每条工具结果都要用 `tool_call_id` 与发起它的请求配对，模型才能把结果对上号。

```mermaid
flowchart LR
    A["用户任务"] --> B["模型推理"]
    B -->|"请求调用工具"| C["进程执行工具"]
    C -->|"结果回填上下文"| B
    B -->|"不再请求工具"| D["最终答案"]
```

整个回路只有两个分支：信息够了就输出答案，不够就调工具，把结果写回上下文再问一遍。所谓 Agent，就是把「要不要继续」的决策权从工程师手上交给了 LLM——这一点在正常任务里是优点，模型能自己判断信息是否充分；在工具持续失败时，它就成了隐患：只要任务还没完成，「再试一次」在模型眼里永远是最合理的下一步。想看这个循环的裸写版本，可以先读 [从零撸 Mini Agent 框架](../agentic-engineering/mini-agent-from-scratch.md)。

## 2. 死循环为什么必然发生

工具失败时，循环里发生的事只有三件：错误信息回到上下文，`system` 指令仍然要求完成任务，模型下一轮看到的是一模一样的局面。错误本身不构成停止信号，它只是新的输入；原文的说法是：a tool that keeps failing gives the model no reason to stop。

循环框架也不会替你计数。第 1 次和第 41 次调用同一个工具，在框架眼里没有区别，除非你显式写下统计尝试次数的代码。所以死循环的成因只有一条：决策权在模型手里，而循环没有给它「该停了」的信号。

成本是第二个问题，也最容易被低估。每一轮都要把整段对话重新发一遍，包括此前每一次失败。OpenRouter 记录的一次运行里，单轮输入从 131 tokens 涨到 3,262 tokens，单轮成本接近翻了四倍。设第 1 轮输入为 $T\_0$，每轮新增约 $\Delta$ tokens（一次工具调用请求加一条错误结果），那么第 $n$ 轮的输入是 $T\_n = T\_0 + (n-1)\Delta$，$n$ 轮累计输入为

$$
S\_n = \sum\_{i=1}^{n}\bigl(T\_0 + (i-1)\Delta\bigr) = nT\_0 + \frac{n(n-1)}{2}\Delta
$$

按这组数据的首尾两点估算，$\Delta \approx 78$ tokens，41 轮累计输入约 7 万 tokens。这是平方级增长：轮数翻一倍，累计成本接近翻四倍。

```echarts
{
  "title": { "text": "单轮输入 tokens 随轮数增长（按首尾两点线性估算）", "left": "center" },
  "tooltip": { "trigger": "axis" },
  "grid": { "left": 60, "right": 30, "top": 60, "bottom": 40 },
  "xAxis": { "type": "category", "name": "轮次", "data": ["1", "5", "10", "15", "20", "25", "30", "35", "41"] },
  "yAxis": { "type": "value", "name": "input tokens" },
  "series": [
    { "name": "单轮输入", "type": "line", "smooth": false, "data": [131, 444, 836, 1227, 1619, 2010, 2401, 2793, 3262] }
  ]
}
```

单轮输入涨了约 25 倍而单轮成本只涨到约 4 倍，这个差距通常来自 prompt 缓存把重复前缀按更低单价计费。但缓存压的是单价，压不住「轮数 × 上下文长度」这个乘积。换一个更贵的模型、同时开几十个会话，一个晚上就是几千美元。

下面这个账单 agent 基于 OpenRouter Agent SDK（`@openrouter/agent` 0.11.0），它唯一的工具会像宕机的账单服务那样一直超时：

```ts
import { OpenRouter, tool, stepCountIs } from '@openrouter/agent';
import { z } from 'zod';

const openrouter = new OpenRouter({ apiKey: process.env.OPENROUTER_API_KEY });

let attempts = 0;

const fetchInvoice = tool({
  name: 'fetch_invoice',
  description: 'Fetch an invoice from the billing service by ID.',
  inputSchema: z.object({ invoice_id: z.string() }),
  execute: async ({ invoice_id }) => {
    attempts++;
    console.log(`  fetch_invoice("${invoice_id}")`);
    throw new Error(`billing-service timeout after 30s fetching ${invoice_id}`);
  },
});

let cost = 0;

const result = openrouter.callModel({
  model: 'mistralai/mistral-large-4-0',
  instructions:
    'You are a billing agent. Complete the task. If a tool call fails, retry it. ' +
    'Do not stop until you have the invoice total.',
  input: 'Get the total of invoice INV-2291.',
  tools: [fetchInvoice] as const,
  stopWhen: stepCountIs(40), // so the demo ends
  hooks: {
    PostModelCall: [{ handler: ({ usage }) => { cost += usage?.cost ?? 0; } }],
    DoomLoopDetected: [{ handler: ({ action, streak }) =>
      console.log(`DoomLoopDetected: ${action} (streak ${streak})`) }],
    SessionEnd: [{ handler: ({ reason }) => console.log(`SessionEnd: ${reason}`) }],
  },
});

const text = await result.getText();
const verdict = await result.getDoomLoopVerdict(); // set only when detection stopped the run

console.log(`attempts: ${attempts}, cost: $${cost.toFixed(4)}`);
console.log(verdict ? `stopped: ${verdict.message}` : text.slice(0, 160));
```

```text
  fetch_invoice("INV-2291")
  fetch_invoice("INV-2291")
  fetch_invoice("INV-2291")
  ...
SessionEnd: max_turns
attempts: 41, cost: $0.0309
I was unable to retrieve the total for invoice INV-2291. The billing service
consistently timed out after 30 seconds on all 41 attempts to fetch this invoice, r
```

41 次调用的参数完全一致，运行只因为 `stepCountIs(40)` 才停下。多出来的那一次是上限触发时模型已经发出的请求，SDK 仍然会执行（第 5 节解释这个行为）。把 `stopWhen` 去掉，这个循环不会自己结束。

## 3. 防线一 doom-loop 检测

第一道防线是让循环学会数数。`doomLoop: true` 会给每次工具调用算一个 **指纹**：工具名加上参数，参数先规范化再哈希。

```mermaid
flowchart LR
    A["工具调用"] --> B["工具名"]
    A --> C["参数 JSON"]
    C --> D["规范化：键排序、抹平无关差异"]
    B --> E["指纹 hash"]
    D --> E
    E --> F{"与上一次相同？"}
    F -->|"是"| G["streak + 1"]
    F -->|"否"| H["streak 归 1"]
```

指纹相同就累计连续重复次数（streak），按阶梯处理：2 次观察（observe），3 次阻断（block），6 次终止（stop）。

```mermaid
stateDiagram-v2
    [*] --> 首次调用
    首次调用 --> 观察: streak = 2
    观察 --> 阻断: streak = 3
    阻断 --> 阻断: streak = 4 / 5
    阻断 --> 终止: streak = 6
    终止 --> [*]
```

参数是先规范化再比对的，所以把 JSON 键的顺序打乱藏不住重复。重复的判定条件是「模型已经看到上一次的结果，然后再次请求」：同一轮里并发发出的 5 个相同调用只算一次，因为模型此刻还没收到任何结果，谈不上失败后重试。

被阻断时 SDK 跳过 `execute`，返回一条工具错误，明确告诉模型它在重复自己、再试也不会改变结果。多数运行里模型读到这条错误就直接写出最终答案（`SessionEnd: complete`）；继续纠缠的，`stop` 会以 `reason: doom_loop` 结束运行。`getDoomLoopVerdict()` 只在检测终止了运行时才返回消息，正好可以拿来做告警信号。

默认阶梯是 2 / 3 / 6，想更早收手可以调低：`doomLoop: { ladder: { observe: 2, block: 3, stop: 4 } }`，一次 GPT-6 Luna 的运行在 streak 4 就结束，只花了 $0.0002。阶梯还有两档默认关闭的机制，`steer` 给模型递一句「你在重复自己」，`escalate` 把下一轮交给更强的模型。

OpenRouter 用六个模型各跑三次，有无检测的对照结果如下。

| 模型 | 无防护每次运行的调用数 | 撞 40 步上限 | 开启 doomLoop 后的调用数 |
| --- | --- | --- | --- |
| anthropic/claude-haiku-5.5 | 6, 6, 6 | 0 / 3 | 2, 2, 2 |
| deepseek/deepseek-v4.1-flash | 6, 5, 7 | 0 / 3 | 2, 2, 2 |
| google/gemini-3.8-flash | 5, 6, 5 | 0 / 3 | 2, 2, 2 |
| mistralai/mistral-large-4-0 | 11, 41, 41 | 2 / 3 | 2, 12, 2 |
| openai/gpt-6-luna | 17, 37, 21 | 0 / 3 | 2, 2, 20 |
| x-ai/grok-4.7 | 41, 12, 41 | 2 / 3 | 2, 2, 2 |

```echarts
{
  "title": { "text": "六模型工具调用次数（三次运行均值）", "left": "center" },
  "tooltip": { "trigger": "axis" },
  "legend": { "bottom": 0 },
  "grid": { "left": 50, "right": 30, "top": 60, "bottom": 70 },
  "xAxis": {
    "type": "category",
    "data": ["Claude Haiku 5.5", "DeepSeek V4.1 Flash", "Gemini 3.8 Flash", "Mistral Large 4", "GPT-6 Luna", "Grok 4.7"],
    "axisLabel": { "interval": 0, "rotate": 20 }
  },
  "yAxis": { "type": "value", "name": "工具调用次数" },
  "series": [
    { "name": "无防护", "type": "bar", "data": [6, 6, 5.3, 31, 25, 31.3] },
    { "name": "doomLoop: true", "type": "bar", "data": [2, 2, 2, 5.3, 8, 2] }
  ]
}
```

18 次运行合计，工具调用从 314 次降到 64 次，花费从 $0.29 降到 $0.05。更值得留意的是方差：Grok 4.7 在同一份输入下三次分别跑了 41、12、41 次调用，所以一次干净的测试证明不了你的 agent 不会循环。

## 4. 防线二 loopKey 归一化

默认规则下，只有参数完全一致才算同一次调用。被阻断之后，有些模型会稍微改一下参数：

```text
 fetch_invoice("INV-2291")
DoomLoopDetected: observe (streak 2)
  fetch_invoice("INV-2291")
DoomLoopDetected: block (streak 3)
  fetch_invoice("2291")
  fetch_invoice("inv-2291")
  fetch_invoice("INV-2291")
DoomLoopDetected: observe (streak 2)
  fetch_invoice("INV-2291")
  fetch_invoice("INV2291")
  ...
SessionEnd: complete
attempts: 13, cost: $0.0125
```

`INV-2291`、`inv-2291`、`INV2291` 各算一个指纹，每次都开启新的 streak。在另外九次开启检测的 Mistral Large 4 运行里，这种绕过出现了五次，其中三次一路跑到 40 步上限；GPT-6 Luna 的手法是加尾随空格和换行。

这不是模型在耍赖，它在照做：阻断消息让它「换个做法」，而当只有一个工具时，唯一的「别的做法」就是换一个输入。

`loopKey` 的作用是告诉检测器，输入的哪一部分才标识这次调用。发票 ID 的身份就是那串数字：

```ts
loopKey: ({ invoice_id }) => invoice_id.replace(/\D/g, ''),
```

所有变体都映射到 `2291`，streak 持续增长，重复调用保持被阻断。六次运行里五次在两次真实调用后停止，第六次模型换了一张发票 `INV-0000`，streak 正确重置。

归一化的判断标准是「哪些差异不改变工具最终取哪条记录」：大小写、空格、前缀都该抹平。要彻底忽略某个字段——比如模型每次重试都会抬高的超时值——只列出关键字段即可，`loopKey: ['invoice_id']`。反过来，天生就该重复的工具（轮询任务状态那一类）要设 `loopKey: false`，否则会被误判成死循环。

`loopKey` 抽出来的是「身份」，参数里其余部分只是「这次请求的形状」，和幂等键的思路一致：身份相同意味着结果不会变，重复就没有意义。

## 5. 防线三 stopWhen 步数与成本上限

检测只能抓重复。每一轮都换新招的模型永远不会撞上同一个指纹，被阻断后仍然继续请求的模型也要等 `stop` 触发才停。`stopWhen` 是兜底的那一层：

```ts
let failuresInARow = 0; // 连续失败次数，不看参数

  stopWhen: [stepCountIs(15), maxCost(0.01), () => failuresInARow >= 5],
  hooks: {
    // ...the hooks from before, plus:
    PostToolUse: [{ handler: () => { failuresInARow = 0; } }],
    PostToolUseFailure: [{ handler: () => { failuresInARow++; } }],
  },
```

`stopWhen` 在每一轮结束后检查，任一条件为真即停。`maxCost` 累加每次响应里的 `usage.cost`，统计的就是实际计费。失败计数器不看参数，所以即使没有 `loopKey`，它也能抓住第 4 节那种改参数的绕过——一次同样改参数的 Mistral Large 4 运行，在六次调用、$0.0062 之后结束。

```mermaid
flowchart TD
    A["一轮结束"] --> B{"stopWhen 任一条件为真？"}
    B -->|"否"| C["进入下一轮"]
    C --> A
    B -->|"是"| D{"还有待执行的工具调用？"}
    D -->|"是"| E["执行完 pending 调用"]
    D -->|"否"| F["收尾轮：禁用工具调用"]
    E --> F
    F --> G["输出书面答案，reason: max_turns"]
```

所有 `stopWhen` 条件都以 `reason: max_turns` 结束会话，想区分是哪个上限触发的，得自己记日志。另外，上限触发时如果模型还有待执行的工具调用，SDK 会先把它们执行完，再跑一轮禁用工具调用的收尾，让运行以一段书面答案结束，这就是 demo 里上限 40 却跑了 41 次的原因。不想要这一轮，设 `allowFinalResponse: false`。

两个上限都该按正常运行来定。Mistral Large 4 上的正常运行是 4 到 6 轮、花费 $0.0018 到 $0.0053，取 15 步和 $0.01 既留了余量，又不至于放行 40 轮。两者之中成本上限更重要，因为越靠后的轮次越贵。

LangChain `AgentExecutor` 的 `max_iterations`、CrewAI 的 `max_iter` 与 `stepCountIs` 是同一件事。

::: warning 最大迭代次数封不住花费
迭代上限只限制单次运行的轮数：后轮更贵，而许多次都在上限内的运行仍会累加。要封住账单，必须再配一个单次运行的成本上限，以及一个 API key 的额度上限。
:::

不用 Agent SDK，也可以在 Chat Completions 的循环里加上重复检测、轮次上限和成本上限。这里演示简化版：同一轮的相同调用只计一次，连续三轮出现才拦截；被拦截的调用不执行，但仍要按原 ID 返回一条工具结果。

```python
import json

steps = 0
total_cost = 0.0
previous_streaks = {}

while steps < MAX_STEPS and total_cost < MAX_COST:
    resp = client.chat.completions.create(
        model=MODEL, messages=messages, tools=tools
    )
    steps += 1
    total_cost += resp.usage.cost  # OpenRouter 返回的本次请求费用

    msg = resp.choices[0].message
    messages.append(msg)  # 先保存 assistant 消息，再写工具结果
    calls = msg.tool_calls or []
    if not calls:
        break

    # normalize 返回可作字典键的归一化参数
    keyed_calls = [
        (call, (call.function.name,
                normalize(json.loads(call.function.arguments))))
        for call in calls
    ]

    # 同一指纹每轮只加一次；本轮没出现的指纹不保留
    current_streaks = {
        key: previous_streaks.get(key, 0) + 1
        for key in {key for _, key in keyed_calls}
    }

    for call, key in keyed_calls:
        if current_streaks[key] >= 3:
            result = "Blocked: repeated tool call. Try another approach."
        else:
            result = run_tool(call)
        messages.append(tool_message(call.id, result))

    previous_streaks = current_streaks
```

示例省略 `normalize`、`run_tool` 和 `tool_message` 的实现。成本按响应结算，达到上限后不再发起下一次模型请求，但当前请求的费用可能已经超限。消息格式参见 [OpenRouter 工具调用示例](https://openrouter.ai/blog/tutorials/tool-calling/)。

## 6. 防线四 API Key 额度上限

前三道防线都跑在你的 agent 进程里。代码有 bug、上线漏配、或者一百个各自都没超过 `maxCost` 的会话同时跑——总量没有任何约束。额度上限补的就是这个缺口：检查发生在请求到达服务商之前，由 OpenRouter 在服务端执行。

在控制台或创建 key 的 API 里设置 `limit`（美元）和 `limit_reset`（`daily` / `weekly` / `monthly` / `null`）。key 用 BYOK 时还要把 `include_byok_in_limit` 设为 `true`，它默认是 `false`，否则 BYOK 花费不计入额度。每日额度在 UTC 午夜重置，每周额度在周一重置。

路由之前，OpenRouter 会按最坏情况给请求定价，也就是输入加上 `max_tokens`。放不进剩余额度就直接失败，并且不向你计费。用一个 `max_tokens: 900000` 的请求打一个昂贵的模型，key 还剩 $9.97：

```json
402
{
  "error": {
    "message": "This request requires more credits, or fewer max_tokens. You requested up to 900000 tokens, but can only afford 664657. To increase, visit https://openrouter.ai/workspaces/<workspace-slug>/keys/<key-hash> and adjust the key's total limit",
    "code": 402,
    "metadata": {
      "limit_source": "openrouter_key_limit",
      "remedy_hint": "Raise or remove this API key's usage limit at https://openrouter.ai/settings/keys, or use a key without a limit.",
      "provider_name": null
    }
  },
  "user_id": "<org-id>"
}
```

```mermaid
sequenceDiagram
    participant A as 你的 Agent
    participant O as OpenRouter
    participant P as 模型服务商
    A->>O: 请求（input + max_tokens）
    O->>O: 按最坏情况定价，对比 key 剩余额度
    alt 额度足够
        O->>P: 转发请求
        P-->>O: 响应与 usage
        O-->>A: 响应（含 usage.cost）
    else 额度不足
        O-->>A: 402，limit_source: openrouter_key_limit，不计费
    end
```

::: important 按 limit\_source 分支，不要按状态码
额度耗尽的 key 同样报 `openrouter_key_limit`，limits 文档把这个来源同时列在 402 额度错误和 403 预算错误之下，只看状态码或消息文本会误判。
:::

消息里说「能负担的 token 更少」时，降低 `max_tokens` 重试；key 已耗尽时，重试在额度重置之前不可能成功，应当按终止处理。唯一值得重试的 402 是 `openrouter_in_flight_budget`，按它的 `Retry-After` 头退避。速率限制走 429，是另一套机制。

隔离粒度同样重要：给每个 agent 或每个客户单独的 key，一个循环最多只能烧掉那一份。多个 agent 必须共用 key 时，参考 [Capping Shared Agent Keys](https://openrouter.ai/docs/guides/best-practices/capping-shared-agent-keys)。workspace 预算则把额度按天、周、月或整个生命周期在 workspace 内所有 key 之间共享，被拦的请求返回 403。已经在途的请求仍会跑完，所以花费可能略微超出，但跑一整晚的循环会停在接近每日上限的位置。

## 7. 四道防线各拦哪种循环

| 循环类型 | doomLoop | loopKey | stopWhen 上限 | Key 额度上限 / workspace 预算 |
| --- | --- | --- | --- | --- |
| 同一次调用、参数相同 | 能拦 | 不需要 | 到上限时拦 | 到额度时拦 |
| 同一次调用、参数略有不同 | 漏掉 | 能拦 | 到上限时拦 | 到额度时拦 |
| 每一轮都换新招 | 漏掉 | 漏掉 | 到上限时拦 | 到额度时拦 |
| 多次运行，各自都在自身上限内 | 只管单次运行 | 只管单次运行 | 只管单次运行 | 管总量 |
| 一次漏掉防护的上线部署 | 漏掉 | 漏掉 | 漏掉 | 到额度时拦 |

```mermaid
flowchart TB
    subgraph IN["进程内：粒度细、见效快"]
        L1["doomLoop 检测：抓完全相同的重复"]
        L2["loopKey：抓变形重复"]
        L3["stopWhen：抓每轮换新招，并封顶单次成本"]
        L1 --> L2 --> L3
    end
    subgraph OUT["进程外：粒度粗、代码出 bug 也生效"]
        L4["API Key 额度上限 / workspace 预算：封顶总量"]
    end
    L3 --> L4
```

四层的关系是纵深防御：检测抓重复，`loopKey` 抓变形重复，`stopWhen` 抓「每轮换新招」，额度上限抓总量与漏配。前三层在进程内，粒度细、能给出可操作的信号；第四层在进程外，粒度粗，却是 **唯一在代码出 bug 时仍然生效的一层**。

## 8. 落地清单

* \[ ] 工具错误信息写「下一步该做什么」，例如「账单服务已宕机，告诉用户并停止」；不要写「重试直到成功」，那等于亲手制造死循环
* \[ ] 开启 `doomLoop`，按需调低阶梯；告警接 `getDoomLoopVerdict()`
* \[ ] 给每个工具定 `loopKey`：归一化身份字段，轮询类工具设 `false`
* \[ ] `stopWhen` 同时设步数与成本上限，数值取自正常运行并留余量；记录触发的是哪个上限
* \[ ] API key 设 `limit` 与 `limit_reset`，一 agent 一 key；BYOK 记得开 `include_byok_in_limit`
* \[ ] 错误处理按 `limit_source` 分支，不按状态码

死循环的代价不在某一次调用有多贵，而在循环不知道自己该停。给循环装上「计数」和「刹车」，本质是把一部分决策权从模型手里收回到代码手里：模型仍然决定何时完成任务，代码决定何时放弃。

延伸阅读：

* [原文 How to Stop an AI Agent Stuck in an Infinite Loop](https://openrouter.ai/blog/tutorials/ai-agent-infinite-loop/)
* [Doom-loop detection](https://openrouter.ai/docs/agent-sdk/call-model/doom-loop-detection)
* [Stop conditions](https://openrouter.ai/docs/agent-sdk/call-model/stop-conditions)
* [Spend controls](https://openrouter.ai/docs/guides/best-practices/spend-controls)
* [OpenClaw、Hermes、Claude Code 对比](./openclaw-hermes-claude-code.md)

本文的模型、实测数据与代码引自 OpenRouter 2026-11-12 的原文，SDK 版本为 `@openrouter/agent` 0.11.0。
