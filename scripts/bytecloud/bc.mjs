#!/usr/bin/env node
/**
 * bc — ByteCloud 命令行客户端（基于 Cloudreve v4 OAuth 客户端）
 *
 * 用法：
 *   bc auth                    一次性浏览器授权，落地 token 到 ~/.config/bytecloud/credentials.json
 *                              （OAuth 客户端身份优先读 ~/.config/bytecloud/client.json）
 *   bc auth --headless         无浏览器授权：密码登录 → consent → 换 token，全程自动
 *                              （账号密码读 BYTECLOUD_EMAIL/PASSWORD 或 ~/.config/bytecloud/account.json）
 *   bc put <文件> [--dir D]    上传到 ByteCloud 并生成稳定外链，输出 Markdown
 *   bc link <云端路径>          为已在云端的文件生成/复用外链
 *   bc ls <云端目录>            列出目录内容
 *   bc rm <云端路径> [--permanent]  删除文件/目录（--permanent 直接硬删）
 *   bc check [--src src]        扫描仓库内所有 /f/ 外链并探测可用性
 *
 * 零依赖，只用 Node 内置模块。
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { spawn } from 'node:child_process'

// ---------------------------------------------------------------- 常量

const DEFAULT_BASE_URL = 'https://cloud.bytelighting.cn'
const DEFAULT_ROOT_DIR = 'ByteLighting'
const CONFIG_DIR = join(homedir(), '.config', 'bytecloud')
const CREDENTIALS_FILE = join(CONFIG_DIR, 'credentials.json')
// 客户端身份（client_id / client_secret）与 token 分开存放：
// client.json 由管理员分发到各机器，token 由各机器自己 bc auth 生成
const CLIENT_FILE = join(CONFIG_DIR, 'client.json')
// 无浏览器授权用的云盘账号密码（bc auth --headless 的兜底来源，权限高于 OAuth token，务必 0600）
const ACCOUNT_FILE = join(CONFIG_DIR, 'account.json')
// 本机回调端口。服务端 redirectURIMatches 对 loopback http 只比对 scheme/host/path/query，
// 端口允许变化（RFC 8252），所以端口被占用时改这里即可，不必去服务端改注册值。
const CALLBACK_PORT = 8770
const CALLBACK_PATH = '/callback'
const OAUTH_SCOPES = ['openid', 'offline_access', 'Files.Read', 'Files.Write']
const CLIENT_NAME = 'ByteLighting Blog Automation'
const REFRESH_MARGIN_MS = 60_000
// OAuth token 接口不返回 refresh_token_expires_in 时的兜底值（与创建客户端时的 props.refresh_token_ttl 一致）
const REFRESH_TOKEN_TTL_S = 2_592_000
const CHECK_CONCURRENCY = 8
const MAX_DIRECT_SIZE = 50 * 1024 * 1024

// ---------------------------------------------------------------- 工具

const log = (...args) => console.log(...args)
const warn = (...args) => console.warn(...args)
const fail = (msg) => {
  console.error(`✗ ${msg}`)
  process.exit(1)
}

function parseArgs(argv) {
  const positional = []
  const flags = {}
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg.startsWith('--')) {
      const [key, inline] = arg.slice(2).split('=')
      if (inline !== undefined) {
        flags[key] = inline
      } else if (argv[i + 1] && !argv[i + 1].startsWith('--')) {
        flags[key] = argv[++i]
      } else {
        flags[key] = true
      }
    } else {
      positional.push(arg)
    }
  }
  return { positional, flags }
}

function base64url(buffer) {
  return buffer.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function loadCredentials() {
  if (!existsSync(CREDENTIALS_FILE)) return null
  try {
    return JSON.parse(readFileSync(CREDENTIALS_FILE, 'utf8'))
  } catch (err) {
    fail(`凭据文件损坏：${CREDENTIALS_FILE}（${err.message}）`)
  }
}

function saveCredentials(credentials) {
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 })
  writeFileSync(CREDENTIALS_FILE, `${JSON.stringify(credentials, null, 2)}\n`, { mode: 0o600 })
}

/** 读取分发的客户端身份文件（~/.config/bytecloud/client.json） */
function loadClientFile() {
  if (!existsSync(CLIENT_FILE)) return null
  try {
    const client = JSON.parse(readFileSync(CLIENT_FILE, 'utf8'))
    if (!client?.id || !client?.secret) {
      fail(`客户端文件缺少 id / secret：${CLIENT_FILE}`)
    }
    return { id: client.id, secret: client.secret, base_url: client.base_url }
  } catch (err) {
    if (err?.message?.startsWith('客户端文件')) throw err
    fail(`客户端文件损坏：${CLIENT_FILE}（${err.message}）`)
  }
}

/**
 * 读取云盘账号密码文件（~/.config/bytecloud/account.json）
 * 仅 bc auth --headless 使用；文件缺失返回 null，交给调用方决定是否报错。
 */
function loadAccountFile() {
  if (!existsSync(ACCOUNT_FILE)) return null
  try {
    const account = JSON.parse(readFileSync(ACCOUNT_FILE, 'utf8'))
    if (!account?.email || !account?.password) {
      fail(`账号文件缺少 email / password：${ACCOUNT_FILE}`)
    }
    return { email: account.email, password: account.password }
  } catch (err) {
    if (err?.message?.startsWith('账号文件')) throw err
    fail(`账号文件损坏：${ACCOUNT_FILE}（${err.message}）`)
  }
}

/**
 * 云盘账号密码优先级：BYTECLOUD_EMAIL / BYTECLOUD_PASSWORD > ~/.config/bytecloud/account.json
 * 只用于 bc auth --headless 的密码登录，换到的是 scope 受限的 OAuth token。
 */
function resolveAccount() {
  const envEmail = process.env.BYTECLOUD_EMAIL
  const envPassword = process.env.BYTECLOUD_PASSWORD
  if (envEmail && envPassword) {
    return { email: envEmail, password: envPassword, source: '环境变量 BYTECLOUD_EMAIL / BYTECLOUD_PASSWORD' }
  }
  const fileAccount = loadAccountFile()
  if (fileAccount) {
    return { email: fileAccount.email, password: fileAccount.password, source: ACCOUNT_FILE }
  }
  fail(
    '无浏览器授权需要云盘账号密码。请任选其一：\n' +
      '  1) 设置 BYTECLOUD_EMAIL / BYTECLOUD_PASSWORD\n' +
      `  2) 写入 ${ACCOUNT_FILE}（{"email":"…","password":"…"}，权限 0600）`,
  )
}

/**
 * 尽力读取 client.json 里可选的 base_url。
 * 文件缺失 / 解析失败 / 字段缺失都返回 null，身份校验仍由 loadClientFile() 负责。
 */
function loadClientBaseUrl() {
  if (!existsSync(CLIENT_FILE)) return null
  let client
  try {
    client = JSON.parse(readFileSync(CLIENT_FILE, 'utf8'))
  } catch {
    return null
  }
  const baseUrl = typeof client?.base_url === 'string' ? client.base_url.trim() : ''
  if (!baseUrl) return null
  if (!/^https?:\/\//i.test(baseUrl)) {
    warn(`忽略 ${CLIENT_FILE} 中无效的 base_url：${baseUrl}`)
    return null
  }
  return baseUrl.replace(/\/+$/, '')
}

/** 站点地址优先级：--url > BYTECLOUD_URL > client.json 的 base_url > 默认 */
function resolveBaseUrl(flags = {}) {
  if (flags.url !== undefined && typeof flags.url !== 'string') {
    fail('参数 --url 需要一个站点地址，例如：bc auth --url https://cloud.example.com')
  }
  const explicit = flags.url || process.env.BYTECLOUD_URL
  if (explicit) return explicit.replace(/\/+$/, '')
  const fromFile = loadClientBaseUrl()
  if (fromFile) {
    log(`使用 ${CLIENT_FILE} 中的站点地址 ${fromFile}`)
    return fromFile
  }
  return DEFAULT_BASE_URL
}

function openBrowser(url) {
  const command =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'start' : 'xdg-open'
  const child = spawn(command, [url], { stdio: 'ignore', detached: true })
  child.on('error', () => {})
  child.unref()
}

function formatSize(bytes) {
  if (!bytes) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let size = bytes
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024
    unit++
  }
  return `${size.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`
}

// ---------------------------------------------------------------- HTTP

async function request(url, { method = 'GET', headers = {}, body, token, form } = {}) {
  const finalHeaders = { ...headers }
  const finalBody = form ? new URLSearchParams(form).toString() : body

  if (form) {
    finalHeaders['Content-Type'] = 'application/x-www-form-urlencoded'
  }
  if (token) {
    finalHeaders.Authorization = `Bearer ${token}`
  }

  const response = await fetch(url, {
    method,
    headers: finalHeaders,
    body: finalBody,
    redirect: 'manual',
  })

  const text = await response.text()
  let payload = null
  if (text) {
    try {
      payload = JSON.parse(text)
    } catch {
      payload = text
    }
  }

  return { status: response.status, payload, headers: response.headers }
}

/** Cloudreve 业务错误：{ code, msg }，code != 0 即失败 */
function assertOk(result, what) {
  const { status, payload } = result
  if (status >= 400) {
    const detail =
      payload?.error_description || payload?.msg || payload?.error || JSON.stringify(payload)
    fail(`${what} 失败（HTTP ${status}）：${detail}`)
  }
  if (payload && typeof payload === 'object' && 'code' in payload && payload.code !== 0) {
    fail(`${what} 失败（code ${payload.code}）：${payload.msg || '未知错误'}`)
  }
  return payload
}

// ---------------------------------------------------------------- 客户端

class ByteCloud {
  constructor({ baseUrl, credentials }) {
    this.baseUrl = baseUrl.replace(/\/+$/, '')
    this.credentials = credentials
  }

  static load() {
    const credentials = loadCredentials()
    if (!credentials) {
      fail(`未找到凭据（${CREDENTIALS_FILE}）。先执行：bc auth`)
    }
    if (!credentials.token?.access_token) {
      fail('凭据中没有 access_token，请重新执行：bc auth')
    }
    return new ByteCloud({ baseUrl: credentials.base_url || DEFAULT_BASE_URL, credentials })
  }

  /** 过期或即将过期时自动用 refresh_token 续期，并把轮换后的新 token 写回磁盘 */
  async accessToken() {
    const { token } = this.credentials
    const expiresAt = Date.parse(token.access_expires_at || '')
    if (!Number.isNaN(expiresAt) && expiresAt - Date.now() > REFRESH_MARGIN_MS) {
      return token.access_token
    }
    if (!token.refresh_token) {
      fail('access_token 已过期且没有 refresh_token，请重新执行：bc auth')
    }
    log('access_token 已过期，正在用 refresh_token 续期…')
    const result = await request(`${this.baseUrl}/api/v4/session/token/refresh`, {
      method: 'POST',
      body: JSON.stringify({ refresh_token: token.refresh_token }),
      headers: { 'Content-Type': 'application/json' },
    })
    const payload = assertOk(result, '刷新 token')
    const data = payload?.data || payload
    this.credentials.token = {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      access_expires_at: data.access_expires,
      refresh_expires_at: data.refresh_expires,
    }
    saveCredentials(this.credentials)
    return this.credentials.token.access_token
  }

  /** 调用受 scope 约束的 v4 接口，返回 payload.data */
  async api(path, options = {}) {
    const token = await this.accessToken()
    const result = await request(`${this.baseUrl}${path}`, { ...options, token })
    const payload = assertOk(result, options.what || `${options.method || 'GET'} ${path}`)
    return payload?.data ?? payload
  }

  // ---- 文件 ----

  /** 上传一个本地文件到 cloudreve://my/<dir>/<name> */
  async upload(localPath, dir) {
    const stat = statSync(localPath)
    if (!stat.isFile()) fail(`不是普通文件：${localPath}`)

    const name = basename(localPath)
    const cloudPath = dir ? `${dir.replace(/\/+$/, '')}/${name}` : name
    const uri = `cloudreve://my/${cloudPath}`

    if (stat.size > MAX_DIRECT_SIZE) {
      await this.uploadChunked(uri, localPath, stat)
    } else {
      await this.uploadDirect(uri, localPath, stat.size)
    }
    return { uri, cloudPath, name, size: stat.size }
  }

  /** 小文件（<= 50MB）：单次 PUT /file/content，Content-Length 必须精确 */
  async uploadDirect(uri, localPath, size) {
    const buffer = readFileSync(localPath)
    const token = await this.accessToken()
    const result = await request(
      `${this.baseUrl}/api/v4/file/content?uri=${encodeURIComponent(uri)}`,
      {
        method: 'PUT',
        token,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(size),
        },
        body: buffer,
      },
    )
    assertOk(result, `上传 ${basename(localPath)}`)
  }

  /** 大文件：创建上传会话后按 chunk_size 串行上传（本地存储强制串行） */
  async uploadChunked(uri, localPath, stat) {
    const session = await this.api('/api/v4/file/upload', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        uri,
        size: stat.size,
        last_modified: Math.floor(stat.mtimeMs),
        entity_type: 'version',
      }),
      what: '创建上传会话',
    })

    const chunkSize = session.chunk_size || 25 * 1024 * 1024
    const sessionId = session.session_id
    const token = await this.accessToken()
    const total = Math.ceil(stat.size / chunkSize)
    const fd = openSync(localPath, 'r')

    try {
      for (let index = 0; index < total; index++) {
        const expected = index === total - 1 ? stat.size - index * chunkSize : chunkSize
        const chunk = readRange(fd, expected, index * chunkSize)
        const result = await request(
          `${this.baseUrl}/api/v4/file/upload/${sessionId}/${index}`,
          {
            method: 'POST',
            token,
            headers: {
              'Content-Type': 'application/octet-stream',
              'Content-Length': String(expected),
            },
            body: chunk,
          },
        )
        assertOk(result, `上传分片 ${index + 1}/${total}`)
        process.stdout.write(`\r  上传中 ${index + 1}/${total} 分片`)
      }
    } catch (error) {
      // 放弃上传会话，否则服务端会一直持有该路径的文件锁，后续删除同名文件会报 40073 Lock conflict
      await this.cancelUploadSession(sessionId, uri).catch(() => {})
      throw error
    } finally {
      closeSync(fd)
    }
    process.stdout.write('\n')
  }

  /** 放弃上传会话，释放服务端对该路径持有的锁 */
  async cancelUploadSession(sessionId, uri) {
    return this.api('/api/v4/file/upload', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: sessionId, uri }),
      what: '放弃上传会话',
    })
  }

  /** 为云端文件创建/复用外链，返回 { link, file_url } */
  async createDirectLink(uri) {
    const links = await this.api('/api/v4/file/source', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uris: [uri] }),
      what: '创建外链',
    })
    const first = Array.isArray(links) ? links[0] : links
    if (!first?.link) fail(`创建外链失败，未返回 link：${JSON.stringify(links)}`)
    return first
  }

  async listDirectory(uri) {
    const data = await this.api(
      `/api/v4/file?uri=${encodeURIComponent(uri)}&page=1&page_size=200`,
      { what: '列出目录' },
    )
    return data?.files || []
  }

  /** 查询单个文件/目录的元信息：{ type, id, name, size, ... }，type 0=文件 1=文件夹 */
  async fileInfo(uri) {
    return this.api(`/api/v4/file/info?uri=${encodeURIComponent(uri)}`, { what: '查询文件信息' })
  }

  /** 删除文件/目录；permanent=true 时跳过回收站直接硬删（连带清掉物理文件） */
  async remove(uris, { permanent = false } = {}) {
    return this.api('/api/v4/file', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uris, skip_soft_delete: permanent }),
      what: '删除文件',
    })
  }

  /** 清空回收站 */
  async emptyTrash() {
    return this.api('/api/v4/file/trash', { method: 'DELETE', what: '清空回收站' })
  }
}

/**
 * 从文件描述符的指定偏移读取 length 字节。
 * 用定位读而不是流：流式读取在暂停后无法可靠续读，会导致分片只传了第一片。
 */
function readRange(fd, length, position) {
  const buffer = Buffer.alloc(length)
  let read = 0
  while (read < length) {
    const n = readSync(fd, buffer, read, length - read, position + read)
    if (n === 0) break
    read += n
  }
  if (read !== length) {
    throw new Error(`读取文件失败：期望 ${length} 字节，实际 ${read} 字节（偏移 ${position}）`)
  }
  return buffer
}

// ---------------------------------------------------------------- 授权

/** 生成授权页 URL */
function buildAuthorizeUrl({ baseUrl, clientId, state, challenge, port }) {
  const params = new URLSearchParams({
    client_id: clientId,
    response_type: 'code',
    redirect_uri: `http://127.0.0.1:${port}${CALLBACK_PATH}`,
    scope: OAUTH_SCOPES.join(' '),
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
  })
  return `${baseUrl}/session/authorize?${params.toString()}`
}

/** 起本地回调服务，打开浏览器，等待 code */
function waitForCode({ authorizeUrl, state, port }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url, `http://127.0.0.1:${port}`)
      if (url.pathname !== CALLBACK_PATH) {
        res.writeHead(404).end('not found')
        return
      }
      const code = url.searchParams.get('code')
      const receivedState = url.searchParams.get('state')
      const error = url.searchParams.get('error')

      if (error) {
        res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' }).end('<h1>授权失败</h1>')
        server.close()
        rejectPromise(new Error(`授权失败：${error}`))
        return
      }

      res
        .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        .end('<h1>✓ 授权成功</h1><p>可以关闭此页面了。</p>')
      server.close()
      if (!code) {
        rejectPromise(new Error('回调中没有 code'))
        return
      }
      resolvePromise({ code, receivedState })
    })

    server.on('error', (err) => rejectPromise(err))
    server.listen(port, '127.0.0.1', () => {
      log('')
      log('浏览器将打开授权页面，请在页面中点击「同意授权」。')
      log(`若未自动打开，请手动访问：\n  ${authorizeUrl}`)
      log(`（本机回调监听 127.0.0.1:${port}${CALLBACK_PATH}，请勿关闭本进程）`)
      log('')
      openBrowser(authorizeUrl)
    })
  })
}

/** 取得 OAuth 客户端：本地 client.json → 环境变量 → 本机已有凭据 → 管理员账号现场创建 */
async function resolveClient(flags, baseUrl) {
  const fileClient = loadClientFile()
  if (fileClient) {
    log(`使用 ${CLIENT_FILE} 中的 OAuth 客户端`)
    return { id: fileClient.id, secret: fileClient.secret }
  }

  const envId = process.env.BYTECLOUD_CLIENT_ID
  const envSecret = process.env.BYTECLOUD_CLIENT_SECRET
  if (envId && envSecret) {
    log('使用环境变量中的既有 OAuth 客户端')
    return { id: envId, secret: envSecret }
  }

  const email = flags.email || process.env.BYTECLOUD_ADMIN_EMAIL
  const password = flags.password || process.env.BYTECLOUD_ADMIN_PASSWORD
  if (!email || !password) {
    fail(
      '未找到 OAuth 客户端。请任选其一：\n' +
        `  1) 把管理员给的客户端文件放到 ${CLIENT_FILE}（推荐，跨机器就用这个）\n` +
        '  2) 设置 BYTECLOUD_CLIENT_ID / BYTECLOUD_CLIENT_SECRET（服务端已建好的客户端）\n' +
        '  3) 设置 BYTECLOUD_ADMIN_EMAIL / BYTECLOUD_ADMIN_PASSWORD，脚本会用管理员账号自动创建客户端',
    )
  }

  const login = await request(`${baseUrl}/api/v4/session/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
  })
  const payload = assertOk(login, '管理员登录')
  const adminToken = payload?.data?.token?.access_token
  if (!adminToken) fail('管理员登录未返回 access_token')

  const guid = randomUUID()
  const secret = base64url(randomBytes(24))
  const created = await request(`${baseUrl}/api/v4/admin/oauthClient`, {
    method: 'PUT',
    token: adminToken,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client: {
        guid,
        secret,
        name: CLIENT_NAME,
        homepage_url: 'https://blog.bytelighting.cn',
        redirect_uris: [`http://127.0.0.1:${CALLBACK_PORT}${CALLBACK_PATH}`],
        scopes: OAUTH_SCOPES,
        props: { refresh_token_ttl: 2592000 },
        is_enabled: true,
      },
    }),
  })
  const clientPayload = assertOk(created, '创建 OAuth 客户端')
  const client = clientPayload?.data
  if (!client?.guid) fail(`创建 OAuth 客户端失败：${JSON.stringify(clientPayload)}`)
  log(`✓ 已创建 OAuth 客户端 ${client.guid}`)
  return { id: client.guid, secret }
}

/**
 * 用 authorization code 换取 token 并落盘。浏览器授权与无浏览器授权共用。
 * redirect_uri 必须与取 code 时用的值逐字符一致（服务端 ExchangeTokenService 比对
 * authCode.RedirectURI，不符报 Redirect URI mismatch）；与注册值则只允许 loopback 端口不同。
 */
async function exchangeCodeForToken({
  baseUrl,
  clientId,
  clientSecret,
  code,
  verifier,
  credentials,
  redirectUri = `http://127.0.0.1:${CALLBACK_PORT}${CALLBACK_PATH}`,
}) {
  const result = await request(`${baseUrl}/api/v4/session/oauth/token`, {
    method: 'POST',
    form: {
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      redirect_uri: redirectUri,
    },
  })
  if (result.status >= 400) {
    const detail =
      result.payload?.error_description ||
      result.payload?.error ||
      JSON.stringify(result.payload)
    fail(`换取 token 失败（HTTP ${result.status}）：${detail}`)
  }

  const token = result.payload
  if (!token?.access_token) {
    fail(`换取 token 失败：响应中没有 access_token（${JSON.stringify(token)}）`)
  }
  if (!token?.refresh_token) {
    warn('响应中没有 refresh_token，access_token 过期后需重新执行 bc auth（scope 需含 offline_access）')
  }

  // token 接口不返回 refresh_token_expires_in，按客户端 props.refresh_token_ttl 兜底
  const refreshTtl = Number(token.refresh_token_expires_in) || REFRESH_TOKEN_TTL_S
  credentials.base_url = baseUrl
  credentials.client = { id: clientId, secret: clientSecret }
  credentials.token = {
    access_token: token.access_token,
    refresh_token: token.refresh_token,
    access_expires_at: new Date(Date.now() + token.expires_in * 1000).toISOString(),
    refresh_expires_at: new Date(Date.now() + refreshTtl * 1000).toISOString(),
    scope: token.scope,
  }
  saveCredentials(credentials)
  log(`✓ 授权成功，token 已保存到 ${CREDENTIALS_FILE}`)
  log(`  权限范围：${token.scope || OAUTH_SCOPES.join(' ')}`)
  log(`  refresh_token 有效期至：${credentials.token.refresh_expires_at}`)
}

/**
 * 无浏览器授权：账号密码登录 → consent 拿 authorization code → 换 token。
 * 全程 HTTP 调用，不监听端口、不打开浏览器、不需要人工点击，适合服务器 / Docker / CI。
 */
async function cmdAuthHeadless(flags) {
  const baseUrl = resolveBaseUrl(flags)
  const account = resolveAccount()

  let credentials = loadCredentials() || {}
  credentials.base_url = baseUrl
  if (!credentials.client?.id) {
    credentials.client = await resolveClient(flags, baseUrl)
  }
  const { id: clientId, secret: clientSecret } = credentials.client

  const verifier = base64url(randomBytes(48))
  const challenge = base64url(createHash('sha256').update(verifier).digest())
  const state = base64url(randomBytes(16))
  // consent 与换 token 必须用同一个 redirect_uri 字符串（服务端 ExchangeTokenService 逐字符比对）
  const redirectUri = `http://127.0.0.1:${CALLBACK_PORT}${CALLBACK_PATH}`

  log(`无浏览器授权：使用 ${account.source} 登录 ${baseUrl}`)
  const login = await request(`${baseUrl}/api/v4/session/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: account.email, password: account.password }),
  })
  const loginPayload = assertOk(login, '账号登录')
  const firstPartyToken = loginPayload?.data?.token?.access_token
  if (!firstPartyToken) fail('账号登录未返回 access_token')

  // consent 只接受 first-party token（client_id claim 为空），OAuth token 会被 FirstPartyRequired 拒绝
  const consented = await request(`${baseUrl}/api/v4/session/oauth/consent`, {
    method: 'POST',
    token: firstPartyToken,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: redirectUri,
      state,
      scope: OAUTH_SCOPES.join(' '),
      code_challenge: challenge,
      code_challenge_method: 'S256',
    }),
  })
  const consentPayload = assertOk(consented, '授权确认')
  const code = consentPayload?.data?.code
  if (!code) fail(`授权确认未返回 code：${JSON.stringify(consentPayload)}`)
  if (consentPayload?.data?.state && consentPayload.data.state !== state) {
    fail('state 校验失败，可能被劫持，已中止')
  }

  await exchangeCodeForToken({
    baseUrl,
    clientId,
    clientSecret,
    code,
    verifier,
    credentials,
    redirectUri,
  })
}

async function cmdAuth(flags) {
  if (flags.headless) {
    return cmdAuthHeadless(flags)
  }

  const baseUrl = resolveBaseUrl(flags)
  const port = Number(flags.port || CALLBACK_PORT)

  let credentials = loadCredentials() || {}
  credentials.base_url = baseUrl
  if (!credentials.client?.id) {
    credentials.client = await resolveClient(flags, baseUrl)
  }
  const { id: clientId, secret: clientSecret } = credentials.client

  const verifier = base64url(randomBytes(48))
  const challenge = base64url(createHash('sha256').update(verifier).digest())
  const state = base64url(randomBytes(16))

  const authorizeUrl = buildAuthorizeUrl({ baseUrl, clientId, state, challenge, port })
  const { code, receivedState } = await waitForCode({ authorizeUrl, state, port })
  if (receivedState !== state) fail('state 校验失败，可能被劫持，已中止')

  // 换 token 用的 redirect_uri 必须与 authorize 阶段逐字符一致，否则服务端报 Redirect URI mismatch
  await exchangeCodeForToken({
    baseUrl,
    clientId,
    clientSecret,
    code,
    verifier,
    credentials,
    redirectUri: `http://127.0.0.1:${port}${CALLBACK_PATH}`,
  })
}

// ---------------------------------------------------------------- 命令

async function cmdPut(positional, flags) {
  const cloud = ByteCloud.load()
  const localPath = resolve(positional[0] || '')
  if (!positional[0]) fail('用法：bc put <本地文件> [--dir 子目录]')
  if (!existsSync(localPath)) fail(`文件不存在：${localPath}`)

  const root = flags.root || DEFAULT_ROOT_DIR
  const dir = flags.dir
    ? `${root.replace(/\/+$/, '')}/${flags.dir.replace(/^\/+/, '')}`
    : root

  const { uri, cloudPath, name, size } = await cloud.upload(localPath, dir)
  const { link } = await cloud.createDirectLink(uri)

  log(`✓ 已上传 ${name}（${formatSize(size)}）→ ${cloudPath}`)
  log(`  外链：${link}`)
  log(`  Markdown：![${name}](${link})`)
}

/** 把用户输入的路径规范成 cloudreve URI：完整 URI 原样用，相对路径挂在 ByteLighting 根下 */
function resolveCloudUri(target, root) {
  if (target.startsWith('cloudreve://')) return target
  return `cloudreve://my/${root.replace(/\/+$/, '')}/${target.replace(/^\/+/, '')}`
}

async function cmdLink(positional, flags) {
  const cloud = ByteCloud.load()
  const target = positional[0] || ''
  if (!target) fail('用法：bc link <云端路径>（相对 ByteLighting 根目录）')

  const uri = resolveCloudUri(target, flags.root || DEFAULT_ROOT_DIR)
  const info = await cloud.fileInfo(uri)
  if (info?.type === 1) {
    fail(`「${target}」是目录，外链只支持单个文件。用 bc ls ${target} 查看目录内容。`)
  }

  const { link } = await cloud.createDirectLink(uri)
  log(link)
}

async function cmdRm(positional, flags) {
  const cloud = ByteCloud.load()
  const target = positional[0] || ''
  if (!target) fail('用法：bc rm <云端路径> [--permanent]')

  const uri = resolveCloudUri(target, flags.root || DEFAULT_ROOT_DIR)
  const permanent = Boolean(flags.permanent)
  await cloud.remove([uri], { permanent })
  log(permanent ? `✓ 已彻底删除 ${target}` : `✓ 已移入回收站：${target}`)
}

async function cmdLs(positional, flags) {
  const cloud = ByteCloud.load()
  const root = flags.root || DEFAULT_ROOT_DIR
  const target = positional[0] || ''
  const cloudPath = target.includes('cloudreve://')
    ? target.replace(/^cloudreve:\/\/my\//, '')
    : target
      ? `${root.replace(/\/+$/, '')}/${target.replace(/^\/+/, '')}`
      : root

  const files = await cloud.listDirectory(`cloudreve://my/${cloudPath}`)
  if (!files.length) {
    log('（空目录）')
    return
  }
  for (const file of files) {
    const type = file.type === 1 ? 'd' : '-'
    log(`${type} ${formatSize(file.size).padStart(10)}  ${file.name}`)
  }
}

async function cmdCheck(flags) {
  const srcDir = resolve(flags.src || 'src')
  if (!existsSync(srcDir)) fail(`目录不存在：${srcDir}`)

  const links = collectLinks(srcDir)
  if (!links.length) {
    log('没有找到云盘外链')
    return
  }
  log(`发现 ${links.length} 条唯一外链，开始探测…`)

  let cursor = 0
  let failed = 0
  const workers = Array.from({ length: Math.min(CHECK_CONCURRENCY, links.length) }, async () => {
    while (cursor < links.length) {
      const link = links[cursor++]
      try {
        const response = await fetch(link, { redirect: 'manual' })
        if (response.status !== 302 && response.status !== 200) {
          failed++
          warn(`✗ ${response.status} ${link}`)
        }
      } catch (err) {
        failed++
        warn(`✗ ${err.message} ${link}`)
      }
    }
  })
  await Promise.all(workers)

  if (failed) {
    fail(`${failed}/${links.length} 条外链不可用`)
  }
  log(`✓ ${links.length} 条外链全部可用`)
}

/** 递归收集 md 文件中的 /f/<hash>/<name> 外链 */
function collectLinks(dir) {
  const found = new Set()
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name)
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules' || entry.name === '.git') continue
        walk(full)
      } else if (entry.name.endsWith('.md')) {
        const content = readFileSync(full, 'utf8')
        for (const match of content.matchAll(
          /https?:\/\/[^)\s"']*\/f\/[A-Za-z0-9_-]+\/[^)\s"']+/g,
        )) {
          found.add(match[0])
        }
      }
    }
  }
  walk(dir)
  return [...found]
}

// ---------------------------------------------------------------- 入口

const HELP = `bc — ByteCloud 命令行客户端

  bc auth [--url URL] [--email E --password P] [--port 8770]
      一次性浏览器授权（PKCE），token 保存到 ~/.config/bytecloud/credentials.json
      OAuth 客户端身份优先读 ~/.config/bytecloud/client.json（管理员分发，全机器共用）

  bc auth --headless [--url URL]
      无浏览器授权：账号密码登录 → consent → 换 token，全程自动
      适合服务器 / Docker / CI；账号密码读 BYTECLOUD_EMAIL / BYTECLOUD_PASSWORD，
      未设置时读 ~/.config/bytecloud/account.json

  bc put <本地文件> [--dir 子目录]
      上传到 ByteLighting 目录并生成外链，输出可直接粘贴的 Markdown

  bc link <云端路径>
      为云端已有文件生成/复用外链

  bc ls [云端目录]
      列出目录内容

  bc rm <云端路径> [--permanent]
      删除文件/目录；--permanent 直接硬删（不进回收站）

  bc check [--src src]
      扫描仓库内所有云盘外链并探测可用性

配置文件：
  ~/.config/bytecloud/client.json        OAuth 客户端 id + secret，可选 base_url（跨机器共用，0600）
  ~/.config/bytecloud/credentials.json   token（bc auth 生成，可整份拷到新机器，0600）
  ~/.config/bytecloud/account.json       云盘账号密码，仅 bc auth --headless 兜底读取（0600）

环境变量：
  BYTECLOUD_URL              站点地址，默认 ${DEFAULT_BASE_URL}
  BYTECLOUD_CLIENT_ID        已有 OAuth 客户端 GUID
  BYTECLOUD_CLIENT_SECRET    已有 OAuth 客户端 secret
  BYTECLOUD_ADMIN_EMAIL      管理员邮箱（用于自动创建 OAuth 客户端）
  BYTECLOUD_ADMIN_PASSWORD   管理员密码
  BYTECLOUD_EMAIL            云盘账号邮箱（bc auth --headless）
  BYTECLOUD_PASSWORD         云盘账号密码（bc auth --headless）

优先级：
  站点地址    --url > BYTECLOUD_URL > client.json 的 base_url > ${DEFAULT_BASE_URL}
  客户端身份  client.json > BYTECLOUD_CLIENT_ID/SECRET > 管理员账号现场创建
  账号密码    BYTECLOUD_EMAIL / BYTECLOUD_PASSWORD > account.json（仅 bc auth --headless）
`

async function main() {
  const [command, ...rest] = process.argv.slice(2)
  const { positional, flags } = parseArgs(rest)

  switch (command) {
    case 'auth':
      return cmdAuth(flags)
    case 'put':
      return cmdPut(positional, flags)
    case 'link':
      return cmdLink(positional, flags)
    case 'ls':
      return cmdLs(positional, flags)
    case 'rm':
      return cmdRm(positional, flags)
    case 'check':
      return cmdCheck(flags)
    case 'help':
    case '--help':
    case undefined:
      log(HELP)
      return
    default:
      fail(`未知命令：${command}\n\n${HELP}`)
  }
}

main().catch((err) => {
  fail(err.message || String(err))
})
