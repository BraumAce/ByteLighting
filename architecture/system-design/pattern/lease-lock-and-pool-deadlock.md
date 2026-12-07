---
url: >-
  https://blog.bytelighting.cn/ByteLighting/architecture/system-design/pattern/lease-lock-and-pool-deadlock.md
---
一套基于 Spring Boot 与 PostgreSQL 的多节点后端服务，曾接连经历两次症状几乎一致的线上故障：全站接口突然持续返回 `503`，WebSocket 长连接批量断开，且流量回落后系统无法自愈，只能靠重启进程恢复。

第一次故障出在连接池自死锁；拆分出独立的控制面连接池后，第二次却又被一条慢事务从数据库行锁层面卡死。两次连环故障，把连接池隔离、行锁粒度和并发状态边界这几道坎都踩了一遍。

## 1. 两幕相同的 503：从连接耗尽到行锁阻塞

虽然两次故障的最终表现完全一致，但底层的阻塞点却从应用层的连接池槽位，转移到了数据库里的同一行记录。

### 1.1 第一幕：20 并发打满连接池

在一次日常运行中，某个跨用户只读资源接口在 0.6 秒内涌入 20 多个并发请求，应用主连接池（上限 20）瞬间被全部占满。约 60 秒后，大量请求因等待连接超时抛出异常，紧接着后台节点心跳续租中断，所有 HTTP 与 WebSocket 流量被统一拦截并返回 `503`。

排查初期其实走了一段弯路：节点租约准入拦截与业务鉴权拦截复用了同一个 `503` 错误码，且执行顺序排在业务开关判断之前，导致现场一度误以为是已关闭的开关被意外触发。直到对照连接池超时栈与心跳时间戳，才确认问题出在底层资源饿死。

### 1.2 第二幕：独立连接池上线后的复发

第一轮修复关闭了 JPA 的 OSIV，并将节点心跳拆到了独立的控制面连接池。上线一段时间后，某单节点环境却在低并发下再次出现全站永久 `503`。

这一次的监控与第一幕截然不同：业务连接池仍有大量空闲，独立心跳池的连接也未耗尽，但心跳线程却连续 3 分钟在 5 秒读超时阈值处不断抛出 `SocketTimeoutException`。30 秒租约窗口一过，节点再次被永久置为不可用。

### 1.3 两幕故障的共同传导链

无论是应用层连接池打满，还是数据库层行锁互斥，只要阻塞时长超过节点租约的容忍窗口，都会沿着同一条链路把整台实例打瘫：

```mermaid
flowchart LR
    A1["第一幕：并发跨框架查询占满连接池"] --> B["控制面心跳连续超时"]
    A2["第二幕：业务慢事务长期持有行锁"] --> B
    B --> C["超过租约 TTL (30s)"]
    C --> D["本地准入过期并触发不可逆停跳"]
    D --> E["节点进程存活但全站永久 503"]
```

## 2. 第一幕根因：OSIV 与单线程双连接自死锁

主连接池有 20 条连接，区区 20 个并发却能让整池僵持整整一分钟，根源在于 Spring Boot 默认持久化机制与跨框架混用的冲突。

### 2.1 OSIV 的隐藏代价与事务连接复用

Spring Boot 默认开启 `spring.jpa.open-in-view`（OSIV），初衷是允许 Controller 或视图层在事务结束后继续触发 JPA 实体懒加载。其代价是只要请求链路中触发过一次 JPA 查询，`EntityManager` 就会一直绑定一条物理 JDBC 连接，直到整个 HTTP 请求处理完毕才归还连接池。

在同一个请求线程内，不同数据访问组件能否共享连接取决于当前是否存在 Spring 事务：

| 执行上下文 | JPA 获取连接后的行为 | 同线程后续 `JdbcTemplate` 行为 | 单请求占用连接数 |
| --- | --- | --- | --- |
| 存在 `@Transactional` | 连接绑定到线程 `ConnectionHolder` | 直接复用同一条连接 | 1 |
| 无事务且开启 OSIV | 连接挂在非事务态 `EntityManager` 上 | 无法复用，向连接池另借连接 | 2 |

可以把非事务态下的 OSIV 想象成餐厅把一名服务员从点单一直绑定到客人吃完买单离开，中途需要邻桌倒水时，系统只能再派第二名服务员上场。

### 2.2 一条跨框架链路如何演变成自死锁

早期代码在只读服务入口上原本带有 `@Transactional(readOnly = true)`，所有查询都在同一个线程内复用一条连接。后来某次性能重构为了减少读路径对 JPA 事务的占用，顺手去掉了 `@Transactional`，却没有关闭全局 OSIV；与此同时，新合入的跨模块权限校验恰好形成了「先 JPA 查绑定关系、再 `JdbcTemplate` 查元数据」的调用顺序。

当 20 个并发请求同时落到这条链路上时，连接池瞬间进入 **自死锁**：

```mermaid
sequenceDiagram
    participant T as 20 个业务线程
    participant JPA as OSIV EntityManager
    participant Pool as 主连接池 (上限 20)
    participant JDBC as JdbcTemplate

    T->>JPA: 1. 发起跨用户权限查询
    JPA->>Pool: 借走第 1 批 20 条连接
    Note over T,JPA: 无事务包裹，连接被 OSIV 持有至 HTTP 请求结束
    T->>JDBC: 2. 同线程继续查关联元数据
    JDBC->>Pool: 申请第 2 条连接 (idle = 0)
    Note over T,Pool: 20 个线程各持 1 条连接互等第 2 条连接，直到 30s 超时崩溃
```

老代码里一直没触发，正是因为此前读入口上有 `@Transactional` 兜着；注解一删，再叠上新合入的跨模块查询，每条请求立刻变成两条连接。所有线程卡到 `connectionTimeout`（30 秒）才依次释放，期间后台心跳线程整整 60 秒拿不到一条可用连接。

### 2.3 第一轮治理：关闭 OSIV 与控制面池隔离

针对连接池耗尽与心跳饿死，第一轮修复实施了两项核心改造：

1. **全局关闭 OSIV**：通过配置文件与代码内置低优先级默认源，将 `spring.jpa.open-in-view` 默认设置为 `false`（同时保留外部配置显式覆盖的能力），让每次无事务 JPA 查询在方法返回后立刻归还连接，并消除接口中重复的权限查询。
2. **控制面与数据面物理隔离**：节点租约心跳属于控制面，与业务慢查询、突发流量混用同一个 `HikariPool` 容易被业务拖垮。把节点租约仓储拆到独立的极小专用连接池（例如 `minimum-idle: 1`、`maximum-pool-size: 3`），并单独配置较短的 `connectionTimeout`（3 秒）与 `socketTimeout`（5 秒），就能把两条路径的池槽位隔离开。

::: important 为什么心跳断掉后不自动“恢复”，而是永久 503？
分布式节点租约通常带有 **防脑裂（Fencing）** 语义：一旦本地续租失败或租约过期，其他健康节点可能已经接管其遗留任务。若假死节点在网络或连接池恢复后默默继续接客，就会造成双主并发写入。因此节点一旦失权，必须不可逆地进入自封锁状态并发布 `LivenessState.BROKEN`；在 Kubernetes 环境下会触发探针自动重启拉起，而在无探针守护的单机部署中，就会表现为进程存活但永久 `503`。
:::

## 3. 第二幕根因：连接池隔离了，行锁却撞在了一起

独立心跳连接池解决了连接槽位被抢光的问题，但第二幕故障说明了一件事：**连接池隔离并不等于数据库锁隔离**。

### 3.1 业务写入与心跳续租的行锁冲突

在节点租约表 `node_lease` 上，实际上同时运行着两类访问同一条记录的事务：

* **心跳续租线程（独立连接池）**：每 10 秒执行一次续租，先通过 `SELECT ... FOR UPDATE` 锁定本节点对应的记录，校验租约未过期后更新 `heartbeat_at` 与 `lease_until`。
* **业务持久化事务（主连接池）**：在执行会话根记录持久化时，为了防止事务执行到一半节点已经失权而写入脏数据，在事务内对 `node_lease` 同一行加了 `SELECT ... FOR SHARE`。

在常规毫秒级请求下，两者冲突并不明显；但第二幕现场中，一条携带了上 MB 大附件的会话在持久化事务里足足卡了 183 秒。整整 3 分钟内，这条业务慢事务一直攥着 `FOR SHARE` 不放，导致独立连接池里的心跳线程在 `SELECT ... FOR UPDATE` 上被数据库行锁死死堵住，每 5 秒超时一次，30 秒后本地租约过期，全站再度返回 `503`。

### 3.2 PostgreSQL 行级锁兼容矩阵的启示

查改场景里常见随手写 `FOR UPDATE` 或 `FOR SHARE` 的习惯，却忽略了 PostgreSQL 对主键列与非主键列更新的锁粒度区分。PostgreSQL 共有四级行级锁：

| 请求锁 \ 已持锁 | `FOR KEY SHARE` | `FOR SHARE` | `FOR NO KEY UPDATE` | `FOR UPDATE` |
| --- | --- | --- | --- | --- |
| `FOR KEY SHARE` | 兼容 | 兼容 | **兼容** | 冲突 |
| `FOR SHARE` | 兼容 | 兼容 | 冲突 | 冲突 |
| `FOR NO KEY UPDATE` | **兼容** | 冲突 | 冲突 | 冲突 |
| `FOR UPDATE` | 冲突 | 冲突 | 冲突 | 冲突 |

回到心跳续租场景：心跳只更新 `heartbeat_at` 和 `lease_until` 两个时间列，**完全不修改主键 `node_name`**。在 PostgreSQL 中，这类更新只需要 `FOR NO KEY UPDATE`；而只读验证节点存活、防止记录被删，只需要最轻量的 `FOR KEY SHARE`。两者在 PostgreSQL 中 **完全兼容、互不阻塞**。

但仅仅把锁降级还不够彻底。只要业务长事务还在整段生命周期内持有任何行锁，优雅停机时的 `DELETE` 或 `FOR UPDATE` 依然会被慢事务堵住；更重要的是，99.99% 的时间里节点都是健康存活的，热路径本就不该在节点行上长期挂锁。

## 4. 去锁深水区：三个并发暗坑与最终闭环

顺着「正常路径尽量不加锁」的思路，把业务事务里的节点行锁直接去掉、再把心跳续租合并成单条 SQL，写起来最省事，但在并发时序上会露出三个漏洞。

### 4.1 暗坑一：热路径纯无锁读与 MVCC 快照竞态

如果在业务写路径中直接改成普通无锁 `SELECT`，在 PostgreSQL 默认的 `READ COMMITTED` 隔离级别下，普通查询走的是 MVCC 快照读，**看不到其他事务已经执行但尚未提交的新心跳**。

当系统恰好处于一次续租提交的毫秒窗口时，就会触发如下致命竞态：

```mermaid
sequenceDiagram
    participant DB as PostgreSQL (lease_until = 10:00:30)
    participant HB as 心跳线程 (独立池)
    participant Biz as 业务写入线程 (主池)
    participant Rec as 后台恢复线程

    Note over DB: 10:00:29.990 心跳更新 lease_until=10:00:59，尚未提交
    HB->>DB: UPDATE node_lease ... (未提交)
    Biz->>DB: 10:00:30.005 普通无锁 SELECT
    DB-->>Biz: 返回已提交旧快照 (10:00:30)
    Biz->>Biz: 误判租约过期，不可逆取消本地执行树
    HB->>DB: 10:00:30.010 COMMIT 提交成功
    Rec->>DB: 后续扫描异常任务
    DB-->>Rec: 节点租约正常 (10:00:59)
    Note over Biz,Rec: 本地执行已取消，恢复线程却拒绝接管，任务永久卡死在 RUNNING
```

业务写入抛出失权异常并不是普通的「稍后重试」，上层状态机收到失权错误后会不可逆地触发失权回调，掐断整棵本地执行树。只要误判一次，就会出现本地已取消、数据库却一直等健康节点过期的僵尸任务。

### 4.2 暗坑二：单条条件 UPDATE 撞上 PostgreSQL EPQ 陷阱

另一个常见优化直觉是：把心跳续租的「先 `SELECT ... FOR UPDATE` 再 `UPDATE`」合并成一条原子语句，既少一次网络往返，又看起来够原子：

```sql
UPDATE node_lease
SET heartbeat_at = ?, lease_until = ?
WHERE node_name = ? AND instance_id = ? AND lease_until > clock_timestamp();
```

这条 SQL 在 PostgreSQL 中藏着一个关于 **EPQ（EvalPlanQual）** 的深坑。在 `READ COMMITTED` 下，如果另一条并发事务对同一行持有 `FOR SHARE` 等共享锁但并未修改行内容，上述 `UPDATE` 会先通过 `WHERE` 条件过滤，再进入等锁阻塞；当共享锁释放后，由于行元组并未产生新版本（未触发 `TM_Updated`），PostgreSQL **不会重新评估 `WHERE` 条件**，而是直接执行更新。

这意味着如果等锁耗时跨过了 30 秒租约截止时间，这条单句 `UPDATE` 会把一条早就该失效的死租约强行续活，直接击穿分布式租约的单调性保证。因此心跳续租必须保留「先拿行锁 → 再读取实时时钟 `clock_timestamp()` → 再执行条件更新」的两步结构，仅在第一步将 PostgreSQL 行锁降级为 `FOR NO KEY UPDATE`。

::: warning 为什么必须用 `clock_timestamp()` 而不是 `LOCALTIMESTAMP`？
在 PostgreSQL 中，`LOCALTIMESTAMP` 和 `NOW()` 返回的是 **当前事务开始时刻** 的时间，在长事务或等锁结束后不会推进；而 `clock_timestamp()` 每次调用都会读取系统实时时钟，是等锁后校验租约是否真正过期的唯一可靠口径。
:::

### 4.3 暗坑三：恢复路径的屏障外误杀与嵌套第二条连接

排查相邻的异常恢复路径时，还发现了两处并发隐患：

* **先改状态再验活**：先无锁把没有绑定执行根的回执记录 `UPDATE` 成中断状态，再去检查对应节点是否失权；哪怕后面查出节点其实活着直接返回，前面的 `UPDATE` 依然会随事务提交造成误杀。
* **循环内持锁或新开嵌套连接**：为了躲避外层大事务锁，试图在事务中间用 `REQUIRES_NEW` 从连接池再借第 2 条连接去探测节点租约。一旦并发恢复任务数达到连接池上限，立刻就会重演第一幕的连接池自死锁。

### 4.4 最终闭环：快路径无锁 + 同连接 SAVEPOINT 短屏障

为了在不增加嵌套连接、不在正常路径长期持锁的前提下，既不误杀在途续租，又不阻塞优雅停机，最终把所有节点验活都改成了 **同一物理连接上的 `SAVEPOINT` 短屏障与三态判定**：

```mermaid
flowchart TD
    Start["需要校验节点租约是否存活"] --> Fast["快路径：禁用一级缓存，无锁 SELECT + clock_timestamp()"]
    Fast -->|"lease_until > now"| Alive["返回 ALIVE（零加锁，直接放行）"]
    Fast -->|"疑似过期"| SP["同一物理连接建立 SAVEPOINT"]
    SP --> Lock["执行 FOR SHARE NOWAIT（热路径可附带短 lock_timeout）"]
    Lock -->|"SQLState 55P03 锁冲突"| Unknown["归类为 UNKNOWN"]
    Lock -->|"拿到锁，重读 clock_timestamp()"| Check{"仍 <= now？"}
    Check -->|"否（在途续租刚提交）"| AliveAfter["状态为 ALIVE"]
    Check -->|"是（无在途续租且已过期）"| Dead["状态为 DEAD_CONFIRMED"]
    Unknown --> Rollback["立即 ROLLBACK TO SAVEPOINT + RELEASE SAVEPOINT"]
    AliveAfter --> Rollback
    Dead --> Rollback
    Rollback --> Dispatch["ALIVE 放行 / DEAD_CONFIRMED 拒写或清理 / UNKNOWN 跳过或可重试"]
```

这个方案的关键在于 **`ROLLBACK TO SAVEPOINT`**。在 PostgreSQL 中，只有回滚子事务保存点，才能在不中断外层业务事务与会话行锁的前提下，立刻释放刚刚临时抓取的节点行锁；如果只做 `RELEASE SAVEPOINT` 而不回滚，行锁依然会一直保留到整条业务大事务提交为止。

在 JDBC 层的核心实现骨架如下（脱敏示例）：

```java
enum LeaseState {
  ALIVE,
  DEAD_CONFIRMED,
  UNKNOWN
}

LeaseState probeWithSavepoint(Connection conn, String instanceId, long lockTimeoutMs)
    throws SQLException {
  // 1. 快路径：无锁 SELECT 对比实时时钟，99.99% 在此返回 ALIVE
  if (isAliveWithoutLock(conn, instanceId)) {
    return LeaseState.ALIVE;
  }

  // 2. 疑似过期慢路径：在同一物理连接开启保存点做短屏障确认
  Savepoint sp = conn.setSavepoint("sp_node_lease_probe");
  try {
    if (lockTimeoutMs > 0) {
      try (var st = conn.createStatement()) {
        st.execute("SET LOCAL lock_timeout = '" + lockTimeoutMs + "ms'");
      }
    }
    String probeSql = lockTimeoutMs > 0
        ? "SELECT lease_until FROM node_lease WHERE instance_id = ? FOR SHARE"
        : "SELECT lease_until FROM node_lease WHERE instance_id = ? FOR SHARE NOWAIT";
    try (var ps = conn.prepareStatement(probeSql)) {
      ps.setString(1, instanceId);
      try (var rs = ps.executeQuery()) {
        LocalDateTime latest = maxDeadline(rs);
        LocalDateTime now = queryClockTimestamp(conn);
        return (latest != null && latest.isAfter(now))
            ? LeaseState.ALIVE
            : LeaseState.DEAD_CONFIRMED;
      }
    } catch (SQLException busy) {
      // PostgreSQL 锁冲突 / lock_timeout 统一识别为 UNKNOWN，绝不误判为死亡
      if ("55P03".equals(busy.getSQLState())) {
        return LeaseState.UNKNOWN;
      }
      throw busy;
    }
  } finally {
    // 3. 必须回滚保存点才能立即释放节点行锁，同时恢复外层事务的 lock_timeout
    conn.rollback(sp);
    conn.releaseSavepoint(sp);
  }
}
```

热路径业务写入遇到 `UNKNOWN` 时，只抛出可重试的瞬态异常（与 `DEAD_CONFIRMED` 的失权异常分开），不取消本地执行树。同时，在会话根记录持久化路径上补充了连接获取、锁等待与提交的分段耗时日志，并跳过已有会话的冗余计算，尽量减少长事务的产生。

## 5. 并发设计避坑清单

两次线上 `503` 覆盖了 Spring 事务边界、连接池隔离与 PostgreSQL 行锁并发的几处常见盲区，落地类似高可用设计时可以重点核对以下几点：

1. **显式关闭 OSIV**：业务系统除非强依赖视图层懒加载，否则应在配置与代码默认源中固定设置 `spring.jpa.open-in-view: false`，防止非事务态 JPA 查询把物理连接挂满整个请求周期，并避免同线程混用持久化框架借走双连接。
2. **控制面与数据面物理隔离**：节点心跳、选主租约等生命线操作必须独立极小连接池，配合短建连与读写超时，禁止与业务慢查询共用连接槽位。
3. **按需选择 PostgreSQL 行锁粒度**：仅更新非主键列使用 `FOR NO KEY UPDATE`，只读防删使用 `FOR KEY SHARE`，避免随手 `FOR UPDATE` / `FOR SHARE` 制造不必要的互斥阻塞。
4. **租约校验坚持先锁后读实时时钟**：在 `READ COMMITTED` 下不要用纯无锁读触发不可逆失权，也不要依赖单句条件 `UPDATE` 跨越等锁窗口；必须先拿到锁再读 `clock_timestamp()` 判活。
5. **同连接 `SAVEPOINT` 释锁，不嵌套借连接**：需要短暂并发屏障但又不能让锁泄漏到长事务结束时，用 `SAVEPOINT` + `ROLLBACK TO SAVEPOINT` 及时释锁，切忌在持锁事务内再借第二条连接。
6. **区分错误语义并做真实并发验证**：控制面失权错误码应与业务开关明确区分，锁冲突 `55P03` 归类为可重试的 `UNKNOWN`；涉及行锁兼容、EPQ 与保存点释锁的逻辑，必须在真实 PostgreSQL 实例上跑通并发时序验证。
