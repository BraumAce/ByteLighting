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

仓库内提供零依赖命令行客户端 `scripts/bytecloud/bc.mjs`（只用 Node 内置模块，无需 `npm install`，需 Node 18+）：

```bash
node scripts/bytecloud/bc.mjs <命令> [参数]
```

| 命令 | 用途 |
| --- | --- |
| `bc auth` | 浏览器授权（PKCE），token 落到 `~/.config/bytecloud/credentials.json` |
| `bc auth --headless` | 无浏览器授权，用云盘账号密码直接换 token，适合服务器 / Docker / CI |
| `bc put <文件> [--dir 子目录]` | 上传到 `ByteLighting`，自动创建 / 复用外链，输出可直接粘贴的 Markdown |
| `bc link <云端路径>` | 为云端已有文件生成 / 复用外链（只支持文件，目录会报错） |
| `bc ls [云端目录]` | 列出目录内容 |
| `bc rm <云端路径> [--permanent]` | 删除；默认进回收站，`--permanent` 直接硬删 |
| `bc check [--src src]` | 扫描仓库内所有 `/f/` 外链并并发探测可用性 |

站点地址、客户端身份、账号密码均可用环境变量覆盖，完整列表与优先级见 `bc.mjs --help`。

## 在新机器上使用

工具零依赖，随仓库 clone 即可。配置统一放在 `~/.config/bytecloud/`（目录 `0700`、文件 `0600`），且都不能提交进 git：

| 文件 | 内容 | 何时需要 |
| --- | --- | --- |
| `credentials.json` | token（access + refresh） | 日常使用必须有 |
| `client.json` | OAuth 客户端 `id` + `secret`，可选 `base_url` | 只有跑 `bc auth` 时需要 |
| `account.json` | 云盘账号 `email` + `password` | 仅 `bc auth --headless` 的兜底来源 |

三条路任选其一：

```bash
# A) 零授权：把已有机器的 credentials.json 拷过来即可用
scp <已有机器>:~/.config/bytecloud/credentials.json ~/.config/bytecloud/
chmod 600 ~/.config/bytecloud/credentials.json

# B) 无浏览器：账号密码直接换 token，服务器 / Docker / CI 可用
BYTECLOUD_EMAIL=you@example.com BYTECLOUD_PASSWORD='…' \
  node scripts/bytecloud/bc.mjs auth --headless

# C) 有浏览器：标准 PKCE 授权，回调端口默认 8770，可用 --port 覆盖
node scripts/bytecloud/bc.mjs auth

# 验证
node scripts/bytecloud/bc.mjs ls
```

几点必须知道：

- **`credentials.json` 可以多机共用**：同一份 token 在多台机器上各自续期互不影响，代价是 30 天有效期，所有机器都闲置超过 30 天才需重新授权。
- **上传、建链、列目录、删除、外链体检、token 续期全部无需人工介入**。
- **`account.json` 存的是云盘账号密码，权限高于 OAuth token**，只建议在可信机器上用，或优先一次性注入环境变量。
- **修改云盘账号密码会让所有机器的 token 立即失效**，届时重新授权即可。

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

如果删除时报 `code 40073 Lock conflict`，说明服务端还持有一个未完成的上传会话。脚本在分片失败时会自动放弃会话释放锁；历史遗留的锁可重启 `cloudreve.service` 清除。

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
