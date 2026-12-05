# 媒体资源（图片 / 附件）规范

博客的图片、截图、附件等媒体资源不落在 Git 仓库里，统一存放在 ByteCloud（自建 Cloudreve v4）网盘，文章通过外链引用。

## 存储位置

| 项 | 值 |
| --- | --- |
| 站点 | `https://cloud.bytelighting.cn` |
| 存储根目录 | `ByteLighting`（账号 uid=1 的根目录下） |
| 云盘 URI | `cloudreve://my/ByteLighting/...` |
| 物理路径（服务器） | `/root/cloud/cloudreve/uploads/1/ByteLighting/` |
| 外链格式 | `https://cloud.bytelighting.cn/f/<hash>/<文件名>` |

云端一级目录与博客分类对应：`program/`、`computer/`、`architecture/`、`algorithm/`、`framework/`、`open-source-project/`。新增分类时在云端建同名目录。

## 工具

仓库内提供零依赖命令行客户端 `scripts/bytecloud/bc.mjs`（Node 内置模块，无需 `npm install`）：

```bash
node scripts/bytecloud/bc.mjs <命令> [参数]
```

| 命令 | 用途 |
| --- | --- |
| `bc auth` | 一次性浏览器授权（PKCE），把 token 落到 `~/.config/bytecloud/credentials.json`（目录 0700、文件 0600）；客户端身份从 `~/.config/bytecloud/client.json` 读（见下节） |
| `bc auth --headless` | 无浏览器授权：账号密码登录 → consent → 换 token，全程 HTTP 调用，不开浏览器、不监听端口、无需人工点击；适合服务器 / Docker / CI |
| `bc put <文件> [--dir 子目录]` | 上传到 `ByteLighting`，自动创建 / 复用外链，输出可直接粘贴的 Markdown |
| `bc link <云端路径>` | 为云端已有文件生成 / 复用外链（只支持文件，目录会报错） |
| `bc ls [云端目录]` | 列出目录内容 |
| `bc rm <云端路径> [--permanent]` | 删除；默认进回收站，`--permanent` 直接硬删 |
| `bc check [--src src]` | 扫描仓库内所有 `/f/` 外链并并发探测可用性 |

环境变量可覆盖站点地址与凭据来源：`BYTECLOUD_URL`、`BYTECLOUD_CLIENT_ID`、`BYTECLOUD_CLIENT_SECRET`、`BYTECLOUD_ADMIN_EMAIL`、`BYTECLOUD_ADMIN_PASSWORD`；无浏览器授权另用 `BYTECLOUD_EMAIL`、`BYTECLOUD_PASSWORD`。

优先级：站点地址 `--url` > `BYTECLOUD_URL` > `client.json` 的 `base_url` > 默认 `https://cloud.bytelighting.cn`；客户端身份 `client.json` > `BYTECLOUD_CLIENT_ID` / `BYTECLOUD_CLIENT_SECRET` > 管理员账号现场创建；账号密码（仅 `bc auth --headless`）`BYTECLOUD_EMAIL` / `BYTECLOUD_PASSWORD` > `account.json`。`bc auth` 会把最终生效的站点地址写进 `credentials.json`，后续命令以它为准。

## 在新机器上使用

工具本身零依赖，把 `scripts/bytecloud/` 目录连同仓库一起 clone 过去就能跑；真正需要额外准备的是「客户端身份」和「授权 token」两样东西，它们分开存放：

| 文件 | 内容 | 怎么来 |
| --- | --- | --- |
| `~/.config/bytecloud/client.json` | OAuth 客户端 `id` + `secret`，可选 `base_url`（全机器共用同一份） | 管理员分发，拷贝到目标机器 |
| `~/.config/bytecloud/credentials.json` | token（access + refresh），可整份拷到新机器共用 | 任意一台机器跑一次 `bc auth` 生成 |
| `~/.config/bytecloud/account.json` | 云盘账号 `email` + `password`，仅 `bc auth --headless` 兜底读取 | 手工写入 `{"email":"…","password":"…"}` |

三者都必须是 `0600`，且**都不能提交进 git**。

三条路任选其一：

```bash
# 准备客户端身份（三条路都需要）
mkdir -p ~/.config/bytecloud && chmod 700 ~/.config/bytecloud
scp <已有机器>:~/.config/bytecloud/client.json ~/.config/bytecloud/client.json
chmod 600 ~/.config/bytecloud/client.json

# A) 零授权步骤：直接把已有机器的 credentials.json 拷过来
scp <已有机器>:~/.config/bytecloud/credentials.json ~/.config/bytecloud/credentials.json
chmod 600 ~/.config/bytecloud/credentials.json

# B) 全程自动、无浏览器：账号密码登录 → consent → 换 token
BYTECLOUD_EMAIL=you@example.com BYTECLOUD_PASSWORD='…' \
  node scripts/bytecloud/bc.mjs auth --headless

# C) 有浏览器时：走标准 PKCE 授权
node scripts/bytecloud/bc.mjs auth

# 验证
node scripts/bytecloud/bc.mjs ls
```

几点必须知道：

- **回调端口默认 8770**（`bc.mjs` 里的 `CALLBACK_PORT`），可用 `--port` 临时覆盖。服务端登记的 `redirect_uri` 是 `http://127.0.0.1:8765/callback`，但 `redirectURIMatches` 对 loopback http 只比对 scheme / host / path / query，端口允许变化（RFC 8252 为本地客户端留的口子），所以本机端口被占用时改 `CALLBACK_PORT` 或加 `--port` 即可，不必去服务端改注册值。真正不能错的是**同一次授权里 authorize/consent 与换 token 必须用同一个 `redirect_uri` 字符串**——服务端 `ExchangeTokenService` 拿它跟授权码里存的值逐字符比对，不符就报 `Redirect URI mismatch`。这只影响 `bc auth`（浏览器授权）；`bc auth --headless` 不监听端口。
- **授权可以全程自动化**：`bc auth --headless` 用云盘账号密码调 `POST /api/v4/session/token` 拿 first-party token，再调 `POST /api/v4/session/oauth/consent` 换 authorization code，最后带 PKCE 的 `code_verifier` 去 `POST /api/v4/session/oauth/token` 换 token，全程不碰浏览器。授权码在服务端只活 10 分钟且换完即删，但拿到即用，所以脚本化没有时序问题。
- 其余全部可自动化：上传、建外链、列目录、删除、外链体检、token 续期（access 过期自动用 refresh 换新，无需人工介入）。
- **`credentials.json` 可以拷到多台机器共用**：refresh token 每次刷新都会轮换，但服务端按同一个 `RootTokenID` 续期，多机同源刷新互不顶掉（实测同一 refresh token 连刷三次均 `200 code=0`）。真正的代价是 30 天有效期——所有机器都闲置超过 30 天才需要重新授权。
- **`account.json` 的权限高于 OAuth token**：账号密码不受 `Files.Read` / `Files.Write` scope 约束，等于云盘账号全权。建议只在可信机器上用，或用完即删，优先考虑一次性注入环境变量。
- **修改云盘账号密码会立刻让所有 refresh token 失效**（服务端用 `sha256(email/password/siteID)` 做绑定），届时每台机器都要重新授权（`bc auth --headless` 最省事）。
- 撤销某个客户端的全部授权：`DELETE /api/v4/admin/oauthClient/<id>`；只撤销单个用户授权：`DELETE /api/v4/session/oauth/grant/<client_id>`。

## 上传与引用

写文章需要配图时，先上传再引用：

```bash
node scripts/bytecloud/bc.mjs put ~/Desktop/diagram.png --dir architecture/system-design
# ✓ 已上传 diagram.png（128.4 KB）→ ByteLighting/architecture/system-design/diagram.png
#   外链：https://cloud.bytelighting.cn/f/8Kd2x/diagram.png
#   Markdown：![diagram.png](https://cloud.bytelighting.cn/f/8Kd2x/diagram.png)
```

把输出的 Markdown 片段贴进文章即可。正文里的图片统一写成 `![alt](https://cloud.bytelighting.cn/f/<hash>/<name>)` 形式，不使用相对路径，也不使用图片代理。

- **上传前先确认云端已有同名文件**：`bc ls <目录>`。同名同路径会覆盖内容，但外链 URL 保持不变。
- **单文件上限**：≤50 MB 走直传；超过 50 MB 走 25 MB 分片，脚本自动处理，无需干预。
- **目录不存在会自动创建**，但要自己判断放在哪个分类下，别一股脑堆到根目录。

## 命名与链接稳定性

- 文件名沿用文章语义，扩展名小写（`.png` / `.jpg` / `.gif` / `.svg`）。同一篇文章的配图建议加序号前缀（`1_`、`2_`），方便在云端按顺序查找。
- **建链之后不要再改名**。外链记录（`direct_links`）绑定的是「文件 + 建链时的文件名」，改名后旧链接仍能打开，但再次执行 `bc link` 会生成**另一个 URL**——同一个文件出现两条链接，文章里就会混用。
- **不要手工拼接 hash**。hash 由服务端用 `hash_id_salt` 编码生成，只能由 `bc link` / `bc put` 产出。
- 替换图片内容（同名覆盖）不改链接；替换图片文件（改名或换路径）必须同步更新文章里的链接。

## 校验与清理

提交前跑一次外链体检：

```bash
node scripts/bytecloud/bc.mjs check --src src
# 发现 284 条唯一外链，开始探测…
# ✓ 284 条外链全部可用
```

删除媒体文件时用 `bc rm`，不要直接 ssh 到服务器删 `uploads/` 下的物理文件——绕过 API 会留下数据库脏记录（孤儿 entity、悬空外链）。

如果删除时报 `code 40073 Lock conflict`，说明服务端还持有一个未完成的上传会话（一般是之前某次大文件上传中断留下的）。当前脚本在分片失败时会自动放弃会话释放锁，不会再留残余；遇到历史遗留的锁，可重启 `cloudreve.service` 清除（文件锁只在服务端内存里）。

## 反例与正例

```md
![架构图](./assets/arch.png)                          ❌ 相对路径，仓库里没有这个文件
![架构图](https://cloud.bytelighting.cn/f/8Kd2x/arch.png)   ✅ 云盘外链
```

```bash
ssh blog "rm /root/cloud/cloudreve/uploads/1/ByteLighting/a.png"   ❌ 绕过 API，DB 留脏数据
node scripts/bytecloud/bc.mjs rm a.png --permanent                   ✅ 走 API 彻底删除
```

```bash
find /root/cloud/cloudreve/uploads -name "*.crdownload" -delete      ❌ 这些是线上图片本体，删了正文图全挂
```
