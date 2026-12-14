---
url: >-
  https://blog.bytelighting.cn/ByteLighting/ai/agent/harness-engineering/antigravity-swarm-five-layer-architecture.md
---
同一套模型权重，不做任何微调，仅将极简的单智能体框架（`mini-SWE`）换成平台原生框架（`Provider harness`），Gemini 4 Neon 在跨仓库重构基准 `SWE-sweep` 上的得分便从 12.8% 升至 39.0%。当单模型能力触及边际瓶颈后，决定软件工程上限的往往不再是参数规模，而是外围 **Harness**（运行框架与编排系统）的工程质量。

但多智能体并非拆得越细越强。斯坦福与 SAP Labs 联合发布的 [CooperBench](https://arxiv.org/abs/2601.13295) 表明，两个智能体协同修改重叠代码时，整体成功率反而相对单智能体下降约 30%；Google 与 MIT 的规模化实验 [Towards a Science of Scaling Agent Systems](https://arxiv.org/abs/2512.08296) 也指出，在强顺序依赖的规划任务上拆成多智能体，得分相对单智能体会下降 39% 至 70%。为了把多智能体协作拉回正收益区间，Google Antigravity 在 `/swarm` 与 `Orchestrator` 中搭建了一套分为 **指挥、通信、执行、验收、保障** 五层的确定性约束架构。

## 1. 第一性原理：多智能体为什么会越拆越差

把单个 Agent 拆成多个并行 Agent 时，收益来自 **任务可并行** 与 **上下文隔离**，但系统同时会引入四类结构性损耗：

* **上下文滚雪球**：子智能体把海量检索日志和报错栈直接塞回主会话，几轮对话就撑爆主窗口，推理质量随轮数急剧衰减（单循环的成本平方级膨胀见 [Agent 死循环的成因与四层防护](./agent-infinite-loop-guardrails.md)）。
* **写入覆盖与协调诅咒**：多个 Agent 在同一工作目录里改相互耦合的文件时，A 刚修完接口签名，B 紧接着按旧签名覆写调用方。[CooperBench](https://arxiv.org/abs/2601.13295) 在 12 个开源库、600 余个真实任务中将其归结为三类败因：通信堵塞、承诺偏离与预期错位。
* **同上下文自评盲区**：让写代码的模型在原会话里自查，既受限于先前的错误假设，也存在模型自评偏袒。
* **异步交接掉棒**：多 Agent 靠消息异步触发时，只要某一步漏写下游成员的 `@mention`，整条工作流就会陷入静默停滞。

```echarts
{
  "title": [
    { "text": "SWE-sweep 绝对通过率 (%)", "left": "24%", "top": 12, "textAlign": "center", "textStyle": { "fontSize": 14 } },
    { "text": "多智能体相对单智能体变化率 (%)", "left": "73%", "top": 12, "textAlign": "center", "textStyle": { "fontSize": 14 } }
  ],
  "tooltip": { "trigger": "axis", "axisPointer": { "type": "shadow" } },
  "grid": [
    { "left": "8%", "right": "58%", "top": 62, "bottom": 48 },
    { "left": "54%", "right": "6%", "top": 62, "bottom": 48 }
  ],
  "xAxis": [
    {
      "type": "category",
      "gridIndex": 0,
      "data": ["Mini-SWE", "Antigravity"]
    },
    {
      "type": "category",
      "gridIndex": 1,
      "data": ["CooperBench\n(重叠协同)", "顺序规划\n(下限)", "可拆解推理\n(上限)"]
    }
  ],
  "yAxis": [
    { "type": "value", "gridIndex": 0, "name": "通过率 (%)" },
    { "type": "value", "gridIndex": 1, "name": "相对变化 (%)" }
  ],
  "series": [
    {
      "name": "绝对通过率",
      "type": "bar",
      "xAxisIndex": 0,
      "yAxisIndex": 0,
      "barWidth": "40%",
      "data": [
        { "value": 12.8, "itemStyle": { "color": "#94a3b8" } },
        { "value": 39.0, "itemStyle": { "color": "#2563eb" } }
      ],
      "label": { "show": true, "position": "top", "formatter": "{c}%" }
    },
    {
      "name": "相对变化率",
      "type": "bar",
      "xAxisIndex": 1,
      "yAxisIndex": 1,
      "barWidth": "40%",
      "data": [
        { "value": -30.0, "itemStyle": { "color": "#ef4444" } },
        { "value": -70.0, "itemStyle": { "color": "#dc2626" } },
        { "value": 80.8, "itemStyle": { "color": "#16a34a" } }
      ],
      "label": { "show": true, "position": "top", "formatter": "{c}%" }
    }
  ]
}
```

针对这四类根因，Antigravity Swarm 将集群架构拆为五个分工明确的层级，分别负责调度决策、异步通信、隔离执行、独立验收和防停滞保障：

```mermaid
flowchart TB
    User["开发者输入任务 (/swarm)"] --> Coord["1. 指挥层：Coordinator + Orchestrator 双模型交接"]
    Coord -->|"读写增量消息"| Board["2. 通信层：board.jsonl 共享看板 + swarm_wait 零开销挂起"]
    Board <-->|"@mention 精确唤醒"| Exec["3. 执行层：命名 Worker + Git Worktree (inherit / share / branch)"]
    Exec -->|"提交独立分支与 diff"| Verifier["4. 验收层：只读独立 @verifier + 异构模型交叉审查"]
    Verifier -->|"核验打回或通过"| Board
    Board -.->|"只读监听新消息"| Monitor["5. 保障层：@monitor 定时防死锁 + @narrator 状态投影 view.json"]
    Monitor -.->|"唤醒停滞节点"| Board
```

| 架构层级 | 核心组件 | 解决的根本问题 | 关键工程代价 |
| :--- | :--- | :--- | :--- |
| **指挥层** | `Coordinator`、`Orchestrator` | 主会话上下文污染、静态路由纠偏难 | 高度依赖前期任务拆解质量 |
| **通信层** | `board.jsonl`、`board_cache.mjs`、`swarm_wait` | 点对点消息爆炸、等待期间空烧 Token | 需严格遵守 `@mention` 与频道约定 |
| **执行层** | 公开 Brief 契约、`share` / `branch` 工作树 | 并发改代码互相覆盖、构建环境污染 | 多分支合并与工作副本清理成本 |
| **验收层** | 只读 `@verifier`、异构模型配置 | 自纠盲区、自评偏袒、无依据幻觉 | 增加 1 个独立评审会话的配额开销 |
| **保障层** | `@monitor`、`@narrator`、`view.json` | 异步交接掉棒停滞、UI 轮询阻塞 | 定时巡检带来少量调度与配额开销 |

## 2. 指挥层：职责剥离与动态双模型交接

主会话最先遇到的是上下文溢出：子成员的源码检索结果与编译报错一涌而入，协调者很快就会失去全局判断力。指挥层通过 **角色剥离** 和 **会话内双模型交接** 守住这层防线。

### 2.1 Coordinator 的最小工具约束

用户输入 `/swarm` 后，主会话切换为集群 **协调器（Coordinator）**。它的工具权限被收敛到极窄的管理面——管理成员与模型配置（`swarm`）、发看板消息（`post_message`）、读看板进度（`read_board`）以及挂起等待结果（`swarm_wait`），自己不直接修改业务代码。

这好比技术负责人只画模块边界、不抢着敲业务代码。Coordinator 只做三件事：把大任务拆成互不重叠的模块、写清各成员的验收条件、汇总进度并响应用户的临时变更。因为搜索噪音与报错堆栈全被关在子成员的独立上下文里，主窗口始终清爽，开发者随时插话追问或改需求也不会挤爆上下文。

### 2.2 单会话内的 Orchestrator 动态交接

即便不拉起多成员集群，日常单会话也常卡在「全用强推理模型太贵太慢、全用快模型规划易跑偏」的两难里。Antigravity 为此在单会话内引入了 `Orchestrator` 双模型协作，默认组合是 [Gemini 4 Neon](https://blog.google/technology/ai/gemini-4-neon/)（规划模型）搭配 Gemini 4 Hydrogen（执行模型）。

![Antigravity Settings 中的 Orchestrator 双模型配置界面](https://cloud.bytelighting.cn/f/axGso/1_orchestrator-settings.png)

传统路由大多在收到问题时做「一次性前置分类」，整轮任务由同一个模型跑到底。`Orchestrator` 的关键突破在于 **同一轮任务内的按阶段动态交接与失败回退**：

```mermaid
stateDiagram-v2
    [*] --> Planning: 收到指令
    Planning: 规划阶段 (Gemini 4 Neon)
    note right of Planning: 只读探查代码、输出方案\n并写明触发重规划的条件
    Executing: 执行阶段 (Gemini 4 Hydrogen)
    note right of Executing: 检索定位、编辑代码\n运行构建与测试
    Planning --> Executing: 方案确立，移交执行权
    Executing --> Planning: 连续 2 次测试失败\n或接口行为与预期不符
    Executing --> [*]: 构建与测试全部通过
```

在 `Terminal-Bench 4.0` 与 `4.1` 上，`Orchestrator` 取得了接近单独使用旗舰模型 Gemini 4 Carbon 的成功率，同时 **平均配额消耗降低 24%、平均完成速度提升 19%**。其底气来自执行模型本身的可用度——Hydrogen 在 `Terminal-Bench 4.1` 上的通过率为 57%，超过前代轻量模型 Gemini 3.8 Flash（18.2%）的三倍；而 Neon 在 `high` 推理档位下，单项任务综合成本也比 Carbon 低 32%。

::: warning 指挥层的隐性风险：拆错边界比写错代码更贵
`Coordinator` 不写代码并不等于零风险。如果任务本身强耦合，协调器却硬拆出边界模糊的子任务，或者把强顺序依赖的工作分给并发成员，后续的合并冲突与返工成本会远超单智能体顺序开发。
:::

## 3. 通信层：共享追加式看板与零开销挂起

协调者稳住了自己的上下文，接下来要解决并行成员之间的通信问题。早期多 Agent 框架常允许成员点对点私聊，或让父节点转发完整子日志，结果很快重演 [CooperBench](https://arxiv.org/abs/2601.13295) 记录的「通信崩溃」——消息越多，每个节点上下文里的无效噪音就越多。

### 3.1 追加式日志看板与增量尾读

Swarm 用一块全员可见的共享看板 `board.jsonl` 替代私下通信。所有进度汇报、提交声明与打回意见都以追加行（Append-only）写进文件末尾，每条消息带有单调递增序号 `seq`、发送者、正文、时间戳和所属频道。

![Antigravity 桌面端的 Board 共享看板消息流](https://cloud.bytelighting.cn/f/6vptw/2_swarm-board.png)

为了不让上百条历史消息每次都重复计费，缓存模块 `board_cache.mjs` 做了一个底层优化：唤醒某个成员前，先核对 `board.jsonl` 的 `inode` 与首尾校验字节，确认文件未被截断或重写后，**只把该成员上次读到的 `lastSeq` 之后的新增消息增量注入上下文**。配合自定义子频道（如 `#parser`、`#ui`）和系统对 `@#main` 全员广播的拦截，局部讨论不会骚扰无关成员。

### 3.2 零 Token 休眠与精确唤醒

并行协作里「等别人干完」是常态。例如 `@verifier` 在编码成员提交之前无事可做，如果按固定周期轮询唤醒 LLM 问进度，配额会在空等中迅速耗光。

Antigravity 将等待状态机下沉到运行时：没有待办任务的成员调用 `swarm_wait` 后进入 `waiting` 挂起态，**等待期间消耗 0 个 Token**，直到看板出现带 `@成员名` 或 `@all` 的新消息才会被精确唤醒。配套的 `Graph` 视图还会把 `@mention` 关系画成带权有向图，支持拖动时间轴回放整场协作，方便排查通信瓶颈。

![Antigravity Swarm Graph 视图展示成员间带权重的 @mention 拓扑与时间轴回放](https://cloud.bytelighting.cn/f/z91Fy/3_swarm-graph.png)

## 4. 执行层：显式文件边界与 Worktree 物理隔离

两个写者共用同一个本地目录时，接口签名和调用方迟早会在并发编辑中互相覆盖。执行层用软硬两道约束把冲突关进笼子里。

### 4.1 公开 Brief 契约

为了压住 [CooperBench](https://arxiv.org/abs/2601.13295) 观察到的「承诺偏离（Commitment deviation）」，Swarm 在派活前立下两条硬规矩：

1. **命名即职责**：禁用 `agent-1`、`worker-2` 这类无意义代号，必须按模块命名为 `@parser`、`@api-tests`、`@docs`；同构批量分片才允许 `@fix-1` 到 `@fix-4` 的编号后缀。
2. **公开三要素 Brief**：Coordinator 发在看板上的任务说明全员可见，必须写死 **负责修改的文件或目录、禁止触碰的目录、以及可验证的完成条件**。

### 4.2 三档工作区隔离模式

文字约定只能靠模型自觉遵守，Antigravity 运行时则在底层提供了三档文件系统与 Git 隔离模式（`workspace` 参数），把目录边界落成实际的存储隔离：

| 工作区模式 | 底层实现机制 | 典型适用场景 | 生命周期与代价 |
| :--- | :--- | :--- | :--- |
| **`inherit`** | 直接共享父工作区本地目录 | 只读代码检查、性能审计、验收 | 零拷贝开销；禁止多写者并发 |
| **`share`** | 共享父仓库 Git 对象库，独立 `git worktree` 副本 | 多成员并行编码、各自跑构建与单测 | 独立分支提交；合并前禁止 `kill` |
| **`branch`** | 完整克隆独立的仓库副本 | 依赖隔离要求高、高风险破坏性重构 | 磁盘与初始化开销最高，隔离最彻底 |

![CLI agy 中的 Swarm 看板展示独立分支提交与导出 API 摘要](https://cloud.bytelighting.cn/f/gx9i1/4_cli-swarm-board.png)

::: important 清理工作树的生命周期铁律
使用 `share` 或 `branch` 模式时，Coordinator 一旦执行销毁成员（`kill`），运行时会同步删除该成员的独立工作树。标准工作流必须遵守 **先将通过验收的分支改动合并回主分支，最后再清理成员** 的顺序。
:::

独立工作树还顺带解锁了 **Best of N** 模式。面对极难但有确定性测试的任务，可以让 $N$ 个成员在各自隔离的 `worktree` 里并行试解，再交给测试门禁择优合并——正如 [Large Language Monkeys](https://arxiv.org/abs/2407.21787) 所证实的，在可自动化验证的场景下，并行重复采样能将真实 GitHub 问题的解决率从单次尝试的 15.9% 提升到 250 次尝试时的 56%。

## 5. 验收层：只读物理隔离与异构模型交叉审查

在缺少编译器和测试等外部真值反馈时，让写代码的模型在原会话里自查，就像让作者自己校对错别字，很容易顺着原先的假设看漏错误。代码与测试的最终把关，必须从生成者上下文里剥离出来。

### 5.1 为什么模型无法有效自纠

这个工程原则背后有四篇相互印证的实证研究：

* **同上下文自纠失效**：Google DeepMind 与 UIUC 在 [Large Language Models Cannot Self-Correct Reasoning Yet](https://arxiv.org/abs/2310.01798) 中证明，缺少外部真值反馈（编译器、测试结果或外部审视者）时，仅靠提示词让模型在原会话里自我反思，准确率往往不升反降。
* **自评偏袒**：NYU 与 Anthropic 在 [LLM Evaluators Recognize and Favor Their Own Generations](https://arxiv.org/abs/2404.13076) 中发现，前沿模型能识别自己的输出风格，并在打分时系统性地偏袒自己。
* **专职视角优于通用清单**：软件工程经典的 [需求评审对比实验](https://doi.org/10.1109/32.391380)（Porter、Votta & Basili，1995）显示，按特定视角分工检查（Perspective-Based Reading）比所有人共用同一份通用检查表平均多发现约 35% 的缺陷。
* **异构模型陪审团**：[Replacing Judges with Juries](https://arxiv.org/abs/2404.18796) 证明，混用不同模型家族交叉评估能显著消除单一裁判的系统性盲区。

### 5.2 @verifier 的独立视角与真实战果

基于上述结论，Swarm 通常为每 2 至 4 个编码成员配置一名专职只读验证员 `@verifier`，在全新上下文中运行并支持指定异构模型（例如 Hydrogen 写代码，Neon、Carbon 或 Claude Opus 5.5 审查）：

```mermaid
flowchart LR
    Builder["执行成员 (如 Hydrogen)<br/>在独立 worktree 修改代码"] -->|"提交 branch 与 diff"| Verifier["独立只读 @verifier (新会话)<br/>可选 Neon / Carbon / Opus"]
    Verifier -->|"1. 逐行审阅 diff<br/>2. 核对文件路径与行号<br/>3. 重跑测试/竞态检测"| Gate{"核验是否通过?"}
    Gate -->|"发现问题"| Builder
    Gate -->|"全部通过"| Coord["汇报给 Coordinator 准予合并"]
```

两项公开实测对比了有外部核验与无工具自查的效果差异：

* **Flavio Copes 的网站审计**：他用 5 名成员（3 个只读审计员分别扫描内链、图片与构建脚本，加上 `@verifier` 和 `@monitor`）检查个人站点 `flaviocopes.com`。全流程耗时 9 分 42 秒、看板共 14 条消息，`@verifier` 在独立会话核对源码后，直接抓出了 `@links-auditor` 初版报告里的 **2 处统计错误** 并打回重算。
* **Theo Browne 的 [ts-rust](https://github.com/pingdotgg/ts-rust) 优化**：他用 Gemini 4 Neon `/swarm` 在不到 10 小时内，让 Rust 移植的 TypeScript 编译器二进制体积从 47.44 MB 压缩至 7.97 MB，暖缓存增量构建耗时降至 46.2 毫秒，全量测试耗时缩短 48.6%。同时他也记录了模型在脱离校验时的短板：无工具核对的 72 条架构判断错了 10 条；而挂载了实测验证环节的代码审查，报告的 21 个主要问题全部属实且零误报。

## 6. 保障层：定时看门狗与读写分离进度投影

异步 `@mention` 协作最大的脆弱点在于掉棒：只要某个成员提交后漏写 `@verifier`，整个集群就会陷入静默停滞。

### 6.1 异步交接的掉棒概率

设单次交接中模型漏写 `@mention` 或误判等待条件的概率为 $p$；若各步交接相互独立且中间没有重试机制，一条经过 $k$ 次接力的链路至少发生一次掉棒的概率为：

$$
P\_{\text{stall}} = 1 - (1 - p)^k
$$

在这一估算假设下，即便单次失误率只有 $p = 5%$，经过 $k = 6$ 次接力后，中途停滞的概率也会升至约 26.5%。靠提示词祈祷 LLM 永不漏发消息，在工程上不可接受。

### 6.2 @monitor 看门狗与 @narrator 状态投影

为此，Coordinator 建群时会默认启动两个不碰业务的后台角色。`@monitor` 充当定时看门狗，而 `@narrator` 负责单向状态投影：

```mermaid
stateDiagram-v2
    [*] --> Polling: 每 3 分钟巡检 (*/3 * * * *)
    Polling --> Polling: 存在 working 成员，本轮跳过
    Polling --> Inspecting: 未标记 done 且全员 waiting/stopped
    Inspecting --> Wakeup: 命中 5 类停滞规则，唤醒推进方
    Wakeup --> Cooldown: 同类问题 10 分钟 (3 周期) 内不再重复提醒
    Cooldown --> Sleep: 连续告警 3 次无响应\n或 15 分钟 (5 周期) 无新消息
    Sleep --> [*]: 自动休眠，停止消耗配额
```

`@monitor` 的内置规则精准覆盖了五类典型停滞：交接时忘了 `@` 接收者、协调器结束本轮前漏看了新消息、被点名成员迟迟未复工、成员之间互相干等、以及协调器尚未派发下一步。同时用 10 分钟冷却与 15 分钟静默自动休眠兜底，避免看门狗在真实异常面前陷入死循环白烧配额。

`@narrator` 则践行了 **CQRS（命令查询职责分离）**：它只读 `board.jsonl` 中的新消息，**绝不向看板发帖干扰工作流**，而是将当前阶段、并行工作流状态与待拍板事项压缩进不超过 64 KB 的 `view.json`，驱动桌面端概览面板实时刷新。

## 7. 实战边界与五种编排模式选型

把五层架构跑起来是有代价的。在 Flavio Copes 的只读审计中，5 名成员消耗了普通单智能体对话 **4 到 5 倍** 的配额（在其测试账号中单次用掉约 10% 周期配额）；按 Google Cloud 的工程经验，大型集群的 Token 成本通常会放大到 **3 到 10 倍**。更关键的是，如果任务本身不可切分（例如强顺序逻辑推导、核心状态紧耦合的小改动），拉起 Swarm 不仅多花预算，还会因为沟通损耗与合并冲突拉低最终成功率。

结合 Google Cloud 工程师 YK Sugi 整理的 [5 agent orchestration patterns backed by research](https://substack.com/home/post/p-175510255) 与 [Antigravity 官方发布](https://antigravity.google/blog/gemini-4-carbon-and-swarm)，实际开发中可以按任务形态梯度选型：

```mermaid
flowchart TD
    Task["待办工程任务"] --> Simple{"任务复杂度与结构?"}
    Simple -->|"简单 / 强串行耦合"| Single["单会话 / 默认 Orchestrator<br/>(Neon 规划 + Hydrogen 执行)"]
    Simple -->|"中等复杂度 / 需防盲区"| P1["模式 1：Builder + Verifier<br/>(单写者 + 独立只读异构验收)"]
    Simple -->|"模块独立 / 互不重叠"| P2["模式 2：Split into Lanes<br/>(Swarm 子频道 + share worktree 并行)"]
    Simple -->|"极难且有确定性测试"| P3["模式 3：Best of N<br/>(多 worktree 并行采样 + 测试筛优)"]
    Simple -->|"无标准答案的开放设计"| P4["模式 4：Council of Models<br/>(多模型独立提案 + 盲评汇总)"]
    P1 --> Large{"是否涉及大范围变更?"}
    P2 --> Large
    P3 --> Large
    P4 --> Large
    Large -->|"是"| P5["模式 5：Team of Reviewers<br/>(安全/边界/构建流分视角并行审查)"]
    Large -->|"否"| End["完成交付"]
    P5 --> End
```

日常修 Bug 与常规功能开发，单会话开启 `Orchestrator` 足以兼顾质量与配额；动到核心模块且缺乏把握时，补一名独立只读的 `@verifier` 走 `Builder + Verifier` 是性价比最高的甜点区；只有当你面对 **可按目录切分、边界互不踩踏、且具备自动化测试或客观验收指标** 的大型改造时，再启动完整的 `/swarm` 五层集群，多投入的数倍（通常 4 到 10 倍）配额才算换回相应的时间压缩与验证保障。

::: details 参考论文与一手出处

* **基准与官方发布**：[Introducing Gemini 4 Neon](https://blog.google/technology/ai/gemini-4-neon/)、[Gemini 4 Carbon and /swarm](https://antigravity.google/blog/gemini-4-carbon-and-swarm)、[5 agent orchestration patterns backed by research (YK Sugi)](https://substack.com/home/post/p-175510255)
* **多智能体协调与扩展规律**：[CooperBench (arXiv:2601.13295)](https://arxiv.org/abs/2601.13295)、[Towards a Science of Scaling Agent Systems (arXiv:2512.08296)](https://arxiv.org/abs/2512.08296)
* **自纠缺陷、交叉评审与采样**：[Large Language Models Cannot Self-Correct Reasoning Yet (arXiv:2310.01798)](https://arxiv.org/abs/2310.01798)、[LLM Evaluators Recognize and Favor Their Own Generations (arXiv:2404.13076)](https://arxiv.org/abs/2404.13076)、[Replacing Judges with Juries (arXiv:2404.18796)](https://arxiv.org/abs/2404.18796)、[Large Language Monkeys (arXiv:2407.21787)](https://arxiv.org/abs/2407.21787)、[Comparing Detection Methods for Software Requirements Inspections (IEEE TSE 1995)](https://doi.org/10.1109/32.391380)
* **社区实测与拆解**：[Theo Browne ts-rust](https://github.com/pingdotgg/ts-rust)、[Google悄悄大改了多智能体架构！（Datawhale）](https://mp.weixin.qq.com/s/KWO0LidKz5r283rUoxJJNw)
  :::
