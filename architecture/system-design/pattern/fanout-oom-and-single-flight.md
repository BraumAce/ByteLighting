---
url: >-
  https://blog.bytelighting.cn/ByteLighting/architecture/system-design/pattern/fanout-oom-and-single-flight.md
---
最近排查了一次线上的间歇性 `504` 超时故障。奇怪的是，出问题的并不是什么复杂的写业务，而是一个再普通不过的只读列表接口 `GET /api/artifacts`（用来拉取会话里生成的文件列表）。故障发生时，后端 97% 的 `HTTP 500` 都集中在这个接口上，JVM 堆内存不断溢出（`OutOfMemoryError`），容量为 8 的数据库连接池被占满，排队等待的请求接近 200 个。

把代码链路拆开后，每一层的写法单独看都很常见，小数据量也测不出问题；可当长会话包含几十个文件时，前端重复发请求、后端整棵树解析 JSON、循环里反复查库，几层放大叠在一起就把服务拖垮了。

## 1. 问题是怎么一步步放大的

用户的操作只是一个再普通不过的打开页面动作，但请求穿过前后端时出现了三层放大：

```mermaid
flowchart LR
    A["打开历史长会话"] -->|"每张卡片各自请求 + 误重试"| B["1 秒内发出 120+ 次列表请求"]
    B --> C["后端加载整段会话全量消息"]
    C -->|"全量解密 + JSON 树解析"| D["内存放大 ~7.9 倍 -> OOM"]
    B --> E["循环里逐行查库 N+1"]
    E -->|"8 条数据库连接占满，199 个请求排队"| F["等待 30s 超时 -> 页面 504"]
```

这种多层叠加的故障有一个特点：只修其中一层往往还是会超时，因为前面放大的流量会继续打爆下一层的瓶颈，必须顺着调用链从上游到下游逐层拆掉。

## 2. 前端如何避免重复发请求

问题的第一站是前端页面。一条历史会话里有几十条消息，每条消息下面的文件卡片都各自初始化了一个解析器，打开页面时就会各自发一次 `GET /api/artifacts`，一秒内能打出 120 多个完全相同的请求。此外，老代码只靠正则匹配错误文本，没识别出 `401`、`403` 和 `404`，把权限不足或文件不存在的报错也放进了退避重试，进一步放大了 3 倍流量。

### 2.1 在途请求合并

几十张卡片都在同一个页面里，要的也是同一份会话文件列表，难道每张卡片都要自己去问一次后端吗？

打个比方，办公室里有 15 个人都想知道今天楼下食堂有什么菜，最合理的做法不是 15 个人一起下楼问，而是谁先出发谁去问，后面的人只需要等这第一个人回来，把菜单分享给大家就行了。

放到前端代码里，这个思路叫做 **在途合并（In-Flight Coalescing）**：用内存里的 `Map` 记住正在进行的 `Promise`，相同参数的请求直接复用同一个 `Promise`，等请求结束后再从 `Map` 中移除：

```mermaid
sequenceDiagram
    participant C1 as 卡片 A
    participant C2 as 卡片 B + 面板
    participant Map as "InFlight Map"
    participant API as "后端 GET /api/artifacts"

    C1->>Map: "按 inflightKey 查询 (未命中)"
    Map->>API: "仅发出 1 次真实 HTTP 请求"
    C2->>Map: "几乎同时以相同 inflightKey 查询"
    Map-->>C2: "命中在途条目，直接复用同一个 Promise"
    API-->>Map: 返回列表结果
    Map->>Map: 移除条目
    Map-->>C1: 分发同一份响应
    Map-->>C2: 分发同一份响应
```

```ts
// 合并键不能只放 conversationId，必须带上完整的身份与版本维度
const inflightKey = JSON.stringify([
  scope.tenantId,
  scope.userId,
  scope.epoch,          // 切换账号或退出登录时递增，隔离旧会话响应
  conversationId,
  pageSize,
  artifactListRevision, // 列表自身的失效版本号
]);
```

合并键里只放 `conversationId` 会出问题。如果用户刚切换账号或顺手收藏了文件，旧请求刚好在半路上返回，没有身份和版本号校验就会把旧数据写回页面。

另外，状态缓存里的过期标记（`stale`）也要按资源类型拆开。如果「文件列表」和页面上的其他面板共用同一个 `stale` 开关，卡片刚拉完列表，其他面板状态一变化又会把文件列表重拉一遍。

::: tip 注意开发模式的假卸载取消
React 在开发模式的 `StrictMode` 下会同步执行「挂载 → 卸载 → 重挂载」。如果在组件卸载时立刻调用 `AbortController.abort()`，第一轮合并请求会被误杀。把取消检查放进 `queueMicrotask` 里延迟到微任务执行时再判断，确认此时确实没有订阅者再中止，就能避免误杀在途请求。
:::

### 2.2 划清重试边界

并不是所有错误都值得重试。网络超时、`408`、`429` 和 `5xx` 属于临时抖动，适合做退避重试；而 `401`（未登录）、`403`（无权限）和 `404`（资源不存在）重试多少次结果都不会变，必须直接停止。

同时，当多个组件共享一个在途请求时，**重试的定时器只能由协调层统一管**。如果协调层重试 3 次，5 张卡片各自又在本地重试 3 次，一次 `500` 就会裂变成多轮并发。改造前后的请求数对比如下：

| 场景 | 改造前请求数 | 改造后请求数 |
| --- | --- | --- |
| 15 张卡片 + 输出面板同时打开 | 16 次 | **1 次** |
| 卡片加载完再打开输出面板 | 3 次 | **1 次** |
| 连续两次 `HTTP 500` 后恢复（5 卡 + 面板） | 6 / 7 / 7 次 | **1 / 2 / 3 次** |
| 列表返回 `401` 或 `403` | 3 次 | **1 次** |

## 3. 大字段如何不撑爆内存

前端合并能管住单个浏览器标签，但如果多个用户同时访问，或者外部直接调接口，压力还是会落在后端。这段后端逻辑原本的目的是：从会话历史的工具执行日志（`process_data` 和 `timeline` 两个大文本列）里，找出哪些文件属于内部构建产物并隐藏。

旧代码直接调了通用的 `listAllMessages()` 方法，把整段会话几百条消息一次性查出来、全部解密、构造出完整的 `List<Message>`，再用 `ObjectMapper.readTree` 把动辄几 MB 的 JSON 解析成 DOM 树。拿 50 条 × 2 MiB 的样本（共 100 MiB JSON）实测，跑一趟下来线程累计分配了 **`788.21 MiB`** 内存，差不多是原文本的 7.9 倍。

### 3.1 稳定游标分页与字节分批

要控制内存，最自然的想法是把一次性查全量改成「每次查 20 条」的分页扫描。但在实际数据库环境里，按常规思路写会撞上两个问题：

1. **按时间戳翻页会丢行**：很多分页游标习惯用毫秒时间戳。而 PostgreSQL 存的时间是微秒级，截断成毫秒后，同一毫秒内连续插入的多条消息在翻页边界就会漏掉或重复。对于不需要按时间展示的后台扫描，直接用单调递增的主键做游标（`WHERE id < ? ORDER BY id DESC`）才最稳妥。
2. **小分页反而拖垮连接池**：如果查询条件里带有 `COALESCE(tenant_id, '')` 这类函数，索引可能退化，每翻一次页都要做排序和关联过滤。每页只查 10～20 行，长会话要翻几十次库，反而把 8 条连接占得更久。

改成 **两阶段字节预算读取** 后，单次拉取的内存上限就能被固定住：

```mermaid
flowchart TD
    S["开始扫描会话"] --> P1["阶段一：轻量分页 (每页 500 行)<br/>单列主键游标 ORDER BY id DESC"]
    P1 -->|"只查 id 与 OCTET_LENGTH(列)"| F["按 4 MiB 密文预算切出小批"]
    F --> P2["阶段二：按 ID 批次拉取过程载荷"]
    P2 --> Close["立刻关闭 SqlSession 归还数据库连接"]
    Close --> Scan["批内逐行解密 -> 流式扫描 -> 立即释放 byte[]"]
    Scan -->|"还有下一页"| P1
    Scan -->|"扫描完成"| End["返回内部文件集合"]
```

阶段一把每页放大到 500 行，但只查询主键 `id` 和两个大字段的物理字节长度 `OCTET_LENGTH`，完全不把正文拉出数据库；拿到长度后，按每批最多 `4 MiB` 切出小批（如果单条自身就超过 `4 MiB`，就单独作为 1 条一批），拉出密文后 **马上关闭数据库连接**，绝不拿着 JDBC 连接做耗时的解密和 JSON 解析。

::: warning 为什么估算长度用 OCTET\_LENGTH 而不是 CHAR\_LENGTH
PostgreSQL 会把超过约 2 KB 的大文本压缩存进专门的存储区（叫做 **TOAST**）。`OCTET_LENGTH` 只读指针头里记录的物理字节数，在 209 MB 数据表上实测只需 `0.685 ms`；而 `CHAR_LENGTH` 为了数清字符数，必须把压缩的大字段全部拉出来解压一遍，还没开始提取数据，内存和 CPU 就先消耗在了整段解压上。
:::

### 3.2 流式解析（Streaming）与乱序陷阱

传统 **DOM 解析（`readTree`）** 相当于把整本厚字典全部拆成 Java 对象（每个嵌套节点都要包一层集合对象）放进内存里再翻找，于是 100 MiB JSON 膨胀到了 788 MiB；而 **流式解析（`JsonParser`）** 像流水线上的扫描仪，指针顺着字节流读到一个字段就处理一个字段，不需要的部分直接跳过。

实现流式解析时，如果按常规先把密文解成 `String` 再转成 UTF-8 字节流（即 `String` 中转），堆里依然会多出一整份 100 MiB 副本；改成用 `ByteBuffer` 切片原地解密出 UTF-8 `byte[]` 直接喂给 `JsonParser`，连这份副本也能省掉。

写流式解析时，最容易踩的坑是 **JSON 对象的键顺序不固定**。如果写成「先看 `tool` 字段是不是目标工具，不是就跳过后面字段」，当几 MB 的 `result` 刚好排在 `tool` 前面时，提前跳过会漏掉目标，先缓存又会把内存撑爆。稳妥的做法是单条事件跑 **两遍轻量扫描**：

```mermaid
flowchart LR
    A["定位单条事件字节区间"] --> B["第一遍：遇到嵌套字段直接 skipChildren()"]
    B --> C{"tool 命中目标白名单？"}
    C -->|"否"| D["直接跳过该事件 (近零分配)"]
    C -->|"是"| E["第二遍：仅对这段切片提取文件 ID"]
```

另外还要注意默认字符串长度上限：Jackson 2.18 默认限制单个字符串不超过 2000 万字符，超长工具输出会触发 `StreamConstraintsException`。如果外层 `catch` 块把这个异常吞掉当成空结果，内部文件就会被错放出去，所以专用解析器需要放宽这项限制。

在 512 MiB JVM 堆下用同一份 100 MiB 样本（50 条 × 2 MiB JSON）实测，三种方式的结果如下：

```echarts
{
  "title": { "text": "100 MiB JSON 载荷扫描：耗时与内存分配对比（512 MiB 堆）", "left": "center" },
  "tooltip": { "trigger": "axis" },
  "legend": { "bottom": 0 },
  "grid": { "left": 60, "right": 60, "top": 60, "bottom": 60 },
  "xAxis": {
    "type": "category",
    "data": ["DOM 树解析 (readTree)", "流式解析 (String 中转)", "流式解析 (byte[] 直解)"]
  },
  "yAxis": [
    { "type": "value", "name": "耗时 (ms)" },
    { "type": "value", "name": "累计分配 (MiB)" }
  ],
  "series": [
    { "name": "耗时 (ms)", "type": "bar", "yAxisIndex": 0, "data": [435.4, 61.5, 34.2] },
    { "name": "内存分配 (MiB)", "type": "bar", "yAxisIndex": 1, "data": [788.21, 100.35, 0.334] }
  ]
}
```

解析阶段的异常也需要按影响面划清策略：

| 异常类型 | 处理策略 | 原因 |
| --- | --- | --- |
| 数据库读取失败 / 解密失败 | **fail-closed**（向上抛异常） | 避免返回缺漏过滤的列表，错放内部文件 |
| 单条历史记录 JSON 损坏 | **fail-soft**（跳过该条继续） | 隔离局部脏数据，避免整页列表不可用 |

## 4. 怎么去掉循环里的重复查库

单条消息不 OOM 了，但一次接口请求还是在不断消耗连接池。原因出在经典的 **`N+1` 查询** 上：主查询查回 $N$ 条文件记录，在组装结果和校验权限的 `for` 循环里，又为每条记录各自去查一次「会话权限」「租户下载开关」和「来源会话标题」。于是 1 页 100 条数据就变成了好几百条 SQL。

### 4.1 用显式请求缓存代替 ThreadLocal

消除请求内重复查库最直接的办法，是创建一个只在当前这一次 HTTP 请求内有效的缓存对象（`RequestCache`），把已经查过的会话权限、租户配置存进去。因为它随单次请求结束而回收，不用维护跨请求的缓存失效逻辑。

这里推荐 **把缓存对象作为方法参数显式往下传**，尽量少用 `ThreadLocal`。之前在分析 [ThreadLocal 内存泄漏问题](../../../computer/backend/java/concurrency/18-threadlocal-memory-leak.md) 时提到过，线程池里的线程会不断复用，忘了 `remove()` 或遇到异步切换时，轻则内存泄漏，重则跨用户串号。显式传参虽然多了一个参数，但生命周期干净，不会跨请求污染。

做缓存键（Key）时也有两个细节：一是用 Java `record` 封装多字段键，不要用 `tenantId + ":" + userId` 拼字符串，防止业务 ID 里刚好带冒号引起碰撞；二是涉及管理员代读、多租户混排时，缓存键必须带上完整的 **操作者（Actor）** 和 **所有者（Owner）** 维度。

排查时还发现另一个隐蔽问题：旧代码里的 `listAllMessages()` 会在发现元信息缺失时顺手回写修补数据库，等于每次读文件列表都在触发写库。**只读接口必须剥离写库副作用**，否则高并发读取时同样会在数据库里制造写锁竞争。

### 4.2 用能力令牌消灭双倍鉴权

文件下载和批量打包接口还存在另一种重复开销：Controller 层先调用一次 `requireRead()` 鉴权，随后调用底层的文件流读取方法，而底层方法为了防止被别人绕过鉴权，又从头做了一次 `requireRead()`。于是打包下载 $N$ 个文件，就变成了 $2N$ 次全会话扫描。

如果为了省一次校验把底层开流方法直接改成 `public`，后续写新接口时随时可能跳过鉴权直接读文件，埋下越权漏洞。这里可以用 **能力令牌（Capability Token）** 模式来解决：

```java
public static final class AuthorizedArtifact {
  private final ScopedArtifact scoped;

  // 构造器私有：外部代码无法自己 new，只能通过鉴权方法拿到这个令牌
  private AuthorizedArtifact(ScopedArtifact scoped) {
    this.scoped = scoped;
  }
}

public AuthorizedArtifact resolveAuthorized(String id, Identity user, RequestCache cache) {
  ScopedArtifact scoped = accessService.requireRead(id, user, cache);
  return new AuthorizedArtifact(scoped);
}

public InputStream openAuthorizedContent(AuthorizedArtifact token) {
  // 只要拿到不可伪造的 token，就说明必定已通过鉴权，直接打开文件流
  return storage.openStream(token.scoped);
}
```

靠私有构造器把关后，外部代码没法绕过鉴权直接开流，批量下载 100 个文件也只会共享同一份 `RequestCache` 扫一次库。

## 5. 不 OOM 了为什么高并发还是超时

做到这一步，前后端单元测试、本地数据库验证和页面功能验收都已经通过。但当我们用贴近生产的配置（512 MiB 堆、8 条数据库连接、单条会话灌入 201 MB 加密消息）跑 32 并发压测时，发现了一个新问题：**进程不再 OOM，但 32 个并发请求依然全部超时失败**。

### 5.1 连接池车队效应

看一眼线程栈就能明白原因：虽然流式扫描内存占用很低，但扫描 201 MB 加密消息依然要切出约 60 个数据库批次并做 AES 解密，单次跑完要 `5.9 秒`。当 32 个并发请求同时打进来时，相当于有 1,920 个批次查询挤在 8 条数据库连接上排队轮转——就像收费站只有 8 个窗口，突然涌来 32 辆慢吞吞的大货车，后面只买一瓶水的小车（轻量下载接口）也全被堵死在路上，这就是 **车队效应（Convoy Effect）**。

### 5.2 实时指纹与 Single-Flight

既然这 32 个请求读的是同一条没有发生过变化的会话，只算 1 次、结果共用是最合理的。但线上往往是多实例部署，如果节点 A 把结果缓存在本地内存里，节点 B 刚往数据库写了一条新消息，节点 A 怎么知道缓存该失效？如果不引入 Redis 这类外部缓存，本地缓存怎么保证一致？

解法是给缓存配上一把 1 毫秒的实时指纹钥匙。每次查缓存前，先发一条轻量的 SQL 聚合统计当前会话的 `(消息数, 最小 ID, 最大 ID, 修订版本号之和, 物理字节总数)`——实测在 209 MB 的表上只花了 `1.116 ms`（依然走 `OCTET_LENGTH` 不解压）。只要数据有任何增删改，指纹就会变化，本地有界 LRU 缓存（上限 2048 条）随之失效；如果发现 `消息数 == 0`，直接跳过后续扫描。需要留意的是，**必须排查每一条修改载荷的写路径**（包括异步回调、批量导入、历史修订等），确保都会同步更新版本号，否则指纹不会跟着变。

有了指纹校验，还差最后一步：如果缓存刚好是空的，同一毫秒涌入 32 个请求，它们还是会一起穿透去扫库。这时候就需要 **Single-Flight（单飞模式）**：用 `ConcurrentHashMap<FlightKey, CompletableFuture>` 做协调，第一个进来的线程做 Leader 去扫库，其余 31 个 Follower 线程直接挂在同一个 `Future` 上等结果。注意这里的 `FlightKey` 要同时带上资源键 `key` 和实时指纹 `fp`——万一 Leader 扫描到一半时有新消息写入，后来的请求拿到的是新指纹，不会误搭旧指纹的顺风车。

写 `CompletableFuture` 单飞合并时，有一个并发细节需要处理：**如果 Leader 线程因为客户端断开连接而取消（抛出 `CancellationException`），不能让其他 31 个健康的 Follower 一起报错失败**；而且清理映射表 `inFlight.remove(...)` 必须写在唤醒等待者之前，防止刚醒来的请求重新撞进已经失败的 `Future` 里。

```mermaid
sequenceDiagram
    participant L as Leader 请求
    participant Map as inFlight Map
    participant F as Healthy Follower 请求
    participant DB as PostgreSQL

    L->>Map: putIfAbsent(key, future) -> 成为 Leader
    F->>Map: putIfAbsent(key, future) -> 拿到同一个 future
    L->>DB: 开始扫描 201 MB 会话
    F->>F: future.get() 等待结果
    Note over L: 发起请求的浏览器突然刷新断开
    DB-->>L: 抛出 CancellationException
    L->>Map: 1. 先移除条目 remove(key, future)
    L->>F: 2. 再 completeExceptionally(cancel)
    F->>F: 捕获取消异常且确认自己未被中断
    F->>DB: 回退为本地独立扫描并正常返回
```

核心实现骨架如下，里面的 `synchronized (evidenceCache)` 只包住内存 `get` 和 `put`，绝对不在持锁期间访问数据库：

```java
private InternalEvidence loadEvidence(VisibilityKey key, PayloadFingerprint fp) {
  if (fp.messageCount() == 0) return EMPTY_EVIDENCE;

  synchronized (evidenceCache) {
    CachedEvidence cached = evidenceCache.get(key);
    if (cached != null && cached.fingerprint().equals(fp)) return cached.evidence();
  }

  var flightKey = new FlightKey(key, fp);
  var created = new CompletableFuture<InternalEvidence>();
  var existing = inFlight.putIfAbsent(flightKey, created);
  if (existing != null) {
    try {
      return awaitFlight(existing);
    } catch (CancellationException cancelled) {
      if (Thread.currentThread().isInterrupted()) throw cancelled;
      return scanAndCache(key, fp); // Leader 断连取消时，健康 Follower 自己重扫兜底
    }
  }

  try {
    InternalEvidence scanned = scanAndCache(key, fp);
    inFlight.remove(flightKey, created);
    created.complete(scanned);
    return scanned;
  } catch (Throwable t) {
    inFlight.remove(flightKey, created);
    created.completeExceptionally(t);
    throw t;
  } finally {
    inFlight.remove(flightKey, created);
  }
}
```

### 5.3 压测前后对比

加上实时指纹和 Single-Flight 后，在相同的 512 MiB 堆、8 连接池和 201 MB 会话（所在表共 209 MB）环境里重新压测，32 并发下的结果如下：

| 压测场景 | 仅流式扫描 | 指纹缓存 + Single-Flight |
| --- | --- | --- |
| 单请求预热列表（201 MB 会话） | `5,869 ms` | **`74.9 ms`**（快 78×） |
| 冷启动 32 并发爆发（0 预热） | `0/32` 成功（全 30s 超时） | **`32/32` 成功**（总耗时 `6.13s`） |
| 32 并发 × 96 列表请求 | `0/96` 成功（`90.22s`） | **`96/96` 成功**（`1.02s`，`93.89 RPS`，0 GC） |
| 32 并发 15 秒混合流量 | `0/32` 成功（全超时） | **`2,227/2,227` 成功**（`145.62 RPS`，0 超时） |

## 6. 总结

这次修复没有改表结构，也没有引入 Redis 等外部组件，用到的主要是五个常见的设计手段：

1. **在途请求合并**：在前端用 `Map<key, Promise>` 合并重复请求，按资源分区维护过期状态，并把 `401` / `403` / `404` 排除在自动重试之外。
2. **主键游标与字节分批**：不用有精度截断风险的时间戳翻页；大字段先查 `OCTET_LENGTH` 按字节预算分批，拿完数据立刻释放数据库连接再做计算。
3. **Streaming 流式解析**：用 `JsonParser` 替代 `readTree` 避免整棵树驻留内存，字段乱序时通过「`skipChildren()` 判身份 + 切片二次提取」做到近乎零额外分配。
4. **显式请求缓存与能力令牌**：用显式传递的 `RequestCache` 消除 `N+1`，同时用私有构造器令牌在编译期防呆，去掉重复鉴权并剥离只读路径上的写副作用。
5. **实时指纹 + Single-Flight**：针对热点大查询，用毫秒级元数据指纹配合 `CompletableFuture` 单飞合并打掉连接池车队效应，同时注意处理 Leader 取消时健康 Follower 的回退逻辑。

回头看，这次 504 并没有什么冷门技术难题，只是几层常见的放大效应撞在了一起。平时写列表或导出接口时，多留意页面会不会重复发请求、大字段有没有整棵树读进内存、循环里有没有顺手查库，这类问题大多能在上线前拦住。
