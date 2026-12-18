// PIXEL API — DeepSeek Harness plugin (host half).
//
// Logs in to the Pixel main site (https://api.ai-pixel.online) with the user's
// account, then mirrors the site playground's group picker as DSH provider
// routes: each site group becomes one `pixel/<group>` route whose models come
// from /api/user/models?group=<key>. Requests stream through the session-only
// /pg/chat/completions endpoint — the site bills the login user's wallet, no
// API key is ever created or sent.
//
// Credential layout (provider-managed credentials, never logged or written to
// settings):
//   PIXEL_API_PASSWORD — account password, stored so a restart can re-login
//   PIXEL_API_REFRESH  — the `new_api_refresh` cookie value; the session's
//                        durable secret, rotated by /api/user/auth/refresh
//   PIXEL_API_2FA      — one-shot TOTP code consumed while a login challenge
//                        is pending; unset immediately after use
// Settings namespace `pixel-api` holds only non-secret state: the username and
// a small `auth` status object the client settings page renders.

// The host runtime's @deepseek-ai/* packages live inside the app's asar
// archive. NTFS junctions are kernel-level reparse points and cannot
// traverse into an archive file, so a node_modules junction cannot reach
// them — but the Electron fs patch resolves archive-internal paths passed
// directly to fs. Import the real module instances by absolute path derived
// from process.execPath (the spawned host child runs the app binary in
// ELECTRON_RUN_AS_NODE mode, so execPath = <install>/DeepSeek Harness.exe).
// Same archive path = same module cache entry = identical class instances,
// so instanceof checks (LlmError etc.) hold against the host's own copies.
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  constants as cryptoConstants,
  createCipheriv,
  createHash,
  createPublicKey,
  publicEncrypt,
  randomBytes,
  randomUUID,
} from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, statSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isIP } from 'node:net'
import { execFile } from 'node:child_process'

// Opt-in local diagnostic trail (~/.dsh/pixel-api/debug.log), enabled by the
// `debug` config field or PIXEL_API_DEBUG=1. Records control flow and HTTP
// status codes only — never tokens, cookies, passwords or bodies.
let DEBUG_ENABLED = /^(1|true|yes|on)$/i.test(process.env.PIXEL_API_DEBUG ?? '')
const DEBUG_DIR = join(homedir(), '.dsh', 'pixel-api')
const DEBUG_LOG = join(DEBUG_DIR, 'debug.log')
function trace(...parts) {
  if (!DEBUG_ENABLED) return
  try {
    mkdirSync(DEBUG_DIR, { recursive: true })
    try {
      if (statSync(DEBUG_LOG).size > 512 * 1024) renameSync(DEBUG_LOG, DEBUG_LOG + '.1')
    } catch {
      // first write
    }
    const line = parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p))).join(' ')
    appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${line}\n`)
  } catch {
    // diagnostics must never break the plugin
  }
}

// The runtime's @deepseek-ai/* packages resolve by bare specifier when the
// profile provides them (dsh CLI / npm installs). A Desktop install keeps them
// inside app.asar, which a profile-level node_modules junction cannot reach, so
// fall back to the archive path derived from the running binary.
const HOST_MODULES = join(dirname(process.execPath), 'resources', 'app.asar', 'dsh', 'node_modules')
// Archive path first (Desktop layout, always present when the binary is the
// Desktop app), then the bare specifier for runtimes whose own resolution
// reaches the dsh install (CLI / npm layouts).
const hostImport = async (id, file) => {
  const attempts = [pathToFileURL(join(HOST_MODULES, id, file)).href, id]
  const failures = []
  for (const target of attempts) {
    try {
      return await import(target)
    } catch (error) {
      failures.push(`${target}: ${error?.message ?? error}`)
    }
  }
  throw new Error(`pixel-api: cannot load "${id}" from this Harness install — ${failures.join(' | ')}`)
}

const {
  attributionHeaders,
  contentHasImage,
  CONTEXT_WINDOW_EXCEEDED_CODE,
  EMPTY_RESPONSE_CODE,
  IMAGE_OFFLOAD_REQUIRED_CODE,
  isContextWindowExceededError,
  isQuotaExceededError,
  LlmAdapter,
  LlmError,
  offloadedImageText,
  QUOTA_EXCEEDED_CODE,
  requestImageHandleText,
  requiredImageOffload,
  resolveImageAttachmentAccess,
  ToolCallId,
} = await hostImport('@deepseek-ai/dsh-llm', 'lib/index.js')
const IMAGE_OFFLOAD_CODE = IMAGE_OFFLOAD_REQUIRED_CODE ?? 'IMAGE_OFFLOAD_REQUIRED'
const { idleWatchdog, timeoutOf } = await hostImport('@deepseek-ai/dsh-timeout', 'lib/index.js')
const { default: z } = await hostImport('@deepseek-ai/schemastery', 'lib/index.mjs')

// `@deepseek-ai/dsh-attachment` is optional: a runtime that predates it still
// loads this plugin (image input then reports a clear error at send time
// instead of failing the whole module at import).
const attachment = await hostImport('@deepseek-ai/dsh-attachment', 'lib/index.js')
  .catch(() => undefined)
const requestImageDimensions = attachment?.requestImageDimensions

// Local mirror of the runtime's aspect-preserving scale, used when an older
// runtime does not export it. Kept byte-for-byte equivalent to
// dsh-attachment's requestImageDimensions so both paths agree exactly.
function fallbackImageDimensions(width, height, maxPixels) {
  const scale = Math.min(1, Math.sqrt(maxPixels / (width * height)))
  if (scale === 1) return { width, height }
  if (width >= height) {
    let projectedWidth = Math.max(1, Math.floor(width * scale))
    let projectedHeight = Math.max(1, Math.round(projectedWidth * height / width))
    while (projectedWidth * projectedHeight > maxPixels && projectedWidth > 1) {
      projectedWidth -= 1
      projectedHeight = Math.max(1, Math.round(projectedWidth * height / width))
    }
    return { width: projectedWidth, height: projectedHeight }
  }
  let projectedHeight = Math.max(1, Math.floor(height * scale))
  let projectedWidth = Math.max(1, Math.round(projectedHeight * width / height))
  while (projectedWidth * projectedHeight > maxPixels && projectedHeight > 1) {
    projectedHeight -= 1
    projectedWidth = Math.max(1, Math.round(projectedHeight * width / height))
  }
  return { width: projectedWidth, height: projectedHeight }
}

export const name = 'pixel-api'
export const inject = ['llm']

// Runtime 0.2.2: a plugin's settings namespace IS its composition entry id
// (this plugin's `id: pixel-api` in cordis.patch.yml). Only schema fields
// marked `.volatile()` are editable through settings.mutate — volatile edits
// commit into live config cells in place without a fiber restart.
// Account summary shown on the settings page. Amounts are pre-formatted with
// the site's own display settings (/api/status), so the page never guesses a
// currency or quota unit.
const EMPTY_PROFILE = { id: 0, name: '', group: '', balance: '', used: '', requests: 0, updatedAt: 0 }
const Profile = z.object({
  id: z.number().default(0),
  name: z.string().default(''),
  group: z.string().default(''),
  balance: z.string().default(''),
  used: z.string().default(''),
  requests: z.number().default(0),
  updatedAt: z.number().default(0),
}).default({ ...EMPTY_PROFILE })

// Fallback context capacity for unrecognized models. Known model families
// resolve automatically via MODEL_CONTEXT_RULES; explicit YAML overrides in
// `contextWindow` / `contextWindows` remain supported for backward
// compatibility. Harness compaction needs a declared capacity: a route without
// one cannot be switched to mid-session (MODEL_SWITCH_COMPACTION_FAILED) and
// never compacts automatically.
const DEFAULT_CONTEXT_WINDOW = 272_000

// ---------------------------------------------------------------------------
// Self-update: stable release tags (vMAJOR.MINOR.PATCH) on the repository this
// copy was installed from, applied through the Harness plugin manager — the
// same replacement its Discover page performs for a Git-installed bundle.
// ---------------------------------------------------------------------------

const PACKAGE_NAME = 'dsh-pixel-api'
// Where the check reads tags when this copy did not come from Git: a local
// link or an npm copy cannot be updated from here, but the page still shows
// the newest release. PIXEL_API_UPDATE_REPO points it elsewhere (a fork, or a
// local repository in tests).
const CANONICAL_REPOSITORY = process.env.PIXEL_API_UPDATE_REPO || 'https://github.com/PIXEL-AI-API/dsh-pixel-api'
const UPDATE_CHECK_TIMEOUT_MS = 20_000
const EMPTY_UPDATE = {
  state: 'idle', message: '', current: '', latest: '', target: '', spec: '',
  checkedAt: 0, servedCheckAt: 0, servedApplyAt: 0,
}

// The running copy's manifest version — the one updateBundle replaces.
const OWN_VERSION = (() => {
  try {
    return String(JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version ?? '')
  } catch {
    return ''
  }
})()

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/
const FULL_COMMIT = /^[0-9a-f]{40}$/i
const RELEASE_TAG = /^refs\/tags\/v(\d+\.\d+\.\d+)(\^\{\})?$/

// Whether stable `candidate` is newer than `current` (which may be a prerelease).
function newerRelease(candidate, current) {
  const a = SEMVER.exec(candidate ?? '')
  const b = SEMVER.exec(current ?? '')
  if (!a || !b || a[4] !== undefined) return false
  for (let i = 1; i <= 3; i++) {
    if (Number(a[i]) !== Number(b[i])) return Number(a[i]) > Number(b[i])
  }
  return b[4] !== undefined
}

// The newest stable release among tag refs ([sha, ref] pairs). An annotated
// tag lists its tag object and, as `^{}`, the commit it points to; a
// lightweight tag lists the commit itself.
function newestRelease(refs) {
  const tags = new Map()
  for (const [sha, ref] of refs) {
    const match = RELEASE_TAG.exec(ref)
    if (!match || !FULL_COMMIT.test(sha)) continue
    const entry = tags.get(match[1]) ?? {}
    entry[match[2] ? 'peeled' : 'direct'] = sha.toLowerCase()
    tags.set(match[1], entry)
  }
  let newest
  for (const [version, entry] of tags) {
    if (newest === undefined || newerRelease(version, newest.version)) {
      newest = { version, commit: entry.peeled ?? entry.direct }
    }
  }
  return newest
}

// The repository a saved Git spec installs from, in a form `git ls-remote`
// reads without credentials: host shortcuts and scp-like SSH become HTTPS.
function repositoryOf(source) {
  if (typeof source !== 'string') return undefined
  const base = source.split('#')[0].trim()
  const shortcut = /^(github|gitlab|bitbucket):(.+)$/i.exec(base)
  if (shortcut) {
    const host = { github: 'github.com', gitlab: 'gitlab.com', bitbucket: 'bitbucket.org' }[shortcut[1].toLowerCase()]
    return `https://${host}/${shortcut[2].replace(/\.git$/i, '')}`
  }
  const url = base.replace(/^git\+/i, '')
  const scp = /^(?:ssh:\/\/)?git@([^:/]+)[:/](.+)$/i.exec(url)
  if (scp) return `https://${scp[1]}/${scp[2].replace(/\.git$/i, '')}`
  if (/^https?:\/\//i.test(url)) return url.replace(/\.git$/i, '')
  if (/^file:\/\//i.test(url)) return url
  return undefined
}

// The update target: the installed copy's own saved spec with only the commit
// replaced. The plugin manager accepts a Git update only for the same
// repository and `path:` directory, and compares the repository path
// case-sensitively, so the URL is never rebuilt.
function retargetGitSpec(source, commit) {
  const hash = source.indexOf('#')
  if (hash === -1 || !FULL_COMMIT.test(commit)) return undefined
  const paths = source.slice(hash + 1).split('&').filter((part) => part.startsWith('path:'))
  return `${source.slice(0, hash)}#${[commit, ...paths].join('&')}`
}

// Tag refs through git, which carries the user's Git proxy and network
// settings — the same path pnpm takes to fetch the update itself.
function gitTagRefs(repository) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-c', 'credential.helper=', '-c', 'core.askPass=', 'ls-remote', '--tags', '--', repository], {
      timeout: UPDATE_CHECK_TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 1 << 20,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    }, (error, stdout) => {
      if (error) {
        reject(error)
        return
      }
      resolve(String(stdout).split(/\r?\n/).map((line) => line.split('\t')).filter((parts) => parts.length === 2))
    })
  })
}

// The same ref advertisement over git's smart HTTP, for when git cannot run.
async function httpTagRefs(repository) {
  const res = await fetch(`${repository.replace(/\/+$/, '')}.git/info/refs?service=git-upload-pack`, {
    headers: { 'user-agent': 'git/2.0 dsh-pixel-api' },
    signal: AbortSignal.timeout(UPDATE_CHECK_TIMEOUT_MS),
  })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  const buf = Buffer.from(await res.arrayBuffer())
  const refs = []
  for (let pos = 0; pos + 4 <= buf.length;) {
    const length = Number.parseInt(buf.toString('ascii', pos, pos + 4), 16)
    if (!Number.isFinite(length)) break
    if (length < 4) {
      pos += 4 // flush / delimiter packet
      continue
    }
    const line = buf.toString('utf8', pos + 4, pos + length).replace(/\n$/, '')
    pos += length
    if (line.startsWith('#') || line.length < 42) continue
    refs.push([line.slice(0, 40), line.slice(41).split('\0')[0]])
  }
  return refs
}

// One short line for the settings page; no URL user information can appear:
// the plugin manager strips it from saved specs.
function describeFailure(error) {
  if (error?.code === 'ENOENT') return '找不到 git 命令'
  if (error?.killed || error?.name === 'TimeoutError') return '连接超时'
  const lines = String(error?.stderr || error?.message || error).split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
  return (lines.at(-1) ?? '未知原因').slice(0, 200)
}

async function remoteTagRefs(repository) {
  try {
    return await gitTagRefs(repository)
  } catch (gitError) {
    if (!/^https:\/\//i.test(repository)) throw gitError
    try {
      return await httpTagRefs(repository)
    } catch (httpError) {
      throw new Error(`git：${describeFailure(gitError)}；https：${describeFailure(httpError)}`)
    }
  }
}

export const Config = z.object({
  username: z.string().default('').volatile(),
  // Context window (tokens) declared to the Harness for PIXEL models.
  contextWindow: z.natural().default(DEFAULT_CONTEXT_WINDOW).volatile(),
  // Per-model context windows keyed by an exact model id or a `prefix*`
  // pattern (case-insensitive; exact beats prefix, longer prefix wins).
  contextWindows: z.dict(z.natural()).default({}).volatile(),
  // Sends GPT's encrypted reasoning back with each later step. On by default
  // with automatic self-healing: if a multi-channel group rotates upstream
  // accounts and returns invalid_encrypted_content, the adapter strips the
  // rejected token, retries transparently once, and skips that token on later
  // turns. Explicit `false` in cordis.patch.yml still disables passback.
  openaiReasoningReplay: z.boolean().default(true).volatile(),
  // Settings page "刷新" bumps this; the host refetches profile + groups.
  refreshAt: z.number().default(0).volatile(),
  // Settings page "退出登录" bumps this; the host revokes the site session.
  signOutAt: z.number().default(0).volatile(),
  // Settings page "返回" on the 2FA step bumps this; the host drops the pending
  // challenge and the sign-in credentials that came with it.
  cancelChallengeAt: z.number().default(0).volatile(),
  // Writes ~/.dsh/pixel-api/debug.log (no secrets) for troubleshooting.
  debug: z.boolean().default(false).volatile(),
  auth: z.object({
    state: z.string().default('none'),
    message: z.string().default(''),
    user: z.string().default(''),
    // Legacy field (group display names); no longer written.
    groups: z.array(z.string()).default([]),
    groupCount: z.number().default(0),
    models: z.number().default(-1),
    // Highest signOutAt request already served; kept so an ordinary reload
    // never replays a sign-out whose revoke already happened.
    signOutAt: z.number().default(0),
    // Highest cancelChallengeAt request already served, kept the same way so a
    // reload never replays a cancel against a newer challenge.
    cancelChallengeAt: z.number().default(0),
    profile: Profile,
  }).default({ state: 'none', message: '', user: '', groups: [], groupCount: 0, models: -1, signOutAt: 0, cancelChallengeAt: 0, profile: { ...EMPTY_PROFILE } }).volatile(),
  // Settings page "检查更新" / "更新" bump these; the host serves each newer
  // value once and records the served value in `update`.
  updateCheckAt: z.number().default(0).volatile(),
  updateApplyAt: z.number().default(0).volatile(),
  // Host-written update status the settings page renders. The served stamps
  // persist so a restart — including the one an update causes — never
  // repeats a check or an update.
  update: z.object({
    state: z.string().default('idle'),
    message: z.string().default(''),
    current: z.string().default(''),
    latest: z.string().default(''),
    target: z.string().default(''),
    spec: z.string().default(''),
    checkedAt: z.number().default(0),
    servedCheckAt: z.number().default(0),
    servedApplyAt: z.number().default(0),
  }).default({ ...EMPTY_UPDATE }).volatile(),
})

const SITE = 'https://api.ai-pixel.online'
// Every request to the site refuses redirects: a 307/308 would re-send the
// Authorization header (and a login body, password included) to whatever host
// the redirect names.
const siteFetch = (url, init) => fetch(url, { redirect: 'error', ...init })
// A site call that did not succeed; `status` is 0 when the site could not be
// reached at all. Only a 4xx other than 408, 409 and 429 is the site refusing
// outright. Anything else may pass on its own, and taking a passing failure
// for a refusal signs the user out, so it counts as retryable.
class SiteError extends Error {
  constructor(message, status, options) {
    super(message, options)
    this.name = 'SiteError'
    this.status = status
    this.retryable = !(status >= 400 && status < 500 && status !== 408 && status !== 409 && status !== 429)
  }
}
const isRetryableSiteError = (error) => error instanceof SiteError && error.retryable
// The site could not be reached, or stopped answering mid-call: status 0.
// describeFailure turns a TimeoutError into 连接超时.
const siteUnreachable = (reason, cause) =>
  new SiteError(`连不上 PIXEL 主站：${describeFailure(reason)}`, 0, { cause })
// The refresh cookie a sign-in or refresh issued could not be stored. The site
// rotates that cookie each time and revokes the session when the replaced one
// comes back more than 30 s later, so such a session cannot be kept. This is
// the local credential store failing — never the site refusing, never a wrong
// password. The text is fixed: the store's reason (it names a random temp
// file) goes to the log, since every status write re-runs reconcile. An
// LlmError, so a chat request it fails shows this text under its own code.
class CredentialWriteError extends LlmError {
  constructor(cause) {
    super('PIXEL 登录会话保存失败：本机凭据写入出错，登录无法保持', 'NO_CREDENTIAL_STORE', { cause })
    this.name = 'CredentialWriteError'
  }
}
// Password login rejected by the site's 429 lockout (LOGIN_RATE_LIMITED).
// Carries the server's Retry-After window so loginFlow honours it directly
// instead of guessing an unrelated local exponential delay.
class LoginRateLimitError extends Error {
  constructor(message, waitMs) {
    super(message)
    this.name = 'LoginRateLimitError'
    this.waitMs = waitMs
  }
}
// Self-hosted LocalCaptcha escalated to an interactive jigsaw slider puzzle.
// Never auto-solved: surfaced to the settings UI so the user completes it.
class SliderRequiredError extends Error {
  constructor(challenge, message = '需要完成滑块人机验证，请在下方拖动滑块后重试') {
    super(message)
    this.name = 'SliderRequiredError'
    this.challenge = challenge
  }
}

// Local host bridge endpoints (mounted only when `webServer` is present).
// Keeps rich plaza metadata (~350 groups), pending price changes, favorites,
// slider captcha verification, and SMS auth out of cordis.patch.yml.
const BRIDGE_META_PATH = '/__pixel_api/meta'
const BRIDGE_ACTION_PATH = '/__pixel_api/action'
const BRIDGE_MAX_BODY_BYTES = 64 * 1024
const BRIDGE_HEADER = 'x-requested-with'
const BRIDGE_HEADER_VALUE = 'pixel-api'

// Chat-compatible endpoint types from /api/pricing supported_endpoint_types
// (new-api-main relaykit/types/endpoint_type.go).
const CHAT_ENDPOINT_TYPES = new Set(['openai', 'openai-response', 'anthropic', 'gemini'])
// Video / audio-only models are excluded from the DSH chat/image picker.
const VIDEO_MODEL_NAME = /(?:^|\/)(?:seedance|muse-video|grok-imagine-video|minimax-(?:hailuo|h\d)|sora-|kling-|vidu-|veo-|runway-|luma-)/i
const AUDIO_ONLY_MODEL_NAME = /(?:^|\/)(?:whisper|tts-|gpt-4o-.*tts|fish-audio|cosyvoice)/i
// Dedicated image generation models routed to /pg/images/generations & /pg/images/edits
// (mirrors new-api-main common/model.go ImageGenerationModels + PIXEL site image models).
const DEDICATED_IMAGE_MODEL_NAME = /(?:^|\/)(?:dall-e|gpt-image-|chatgpt-image-|qwen-image|z-image|wan(?:x)?[\d.]+-(?:image|t2i)|imagen-|flux(?:\.1)?-|.*seedream|grok-(?:2|imagine)-image|cogview|glm-image|image-01|kolors|muse-image|minimax-image)/i
// Native multimodal chat image models routed through /pg/chat/completions
// with tools/coding system prompt stripped and inline base64 images saved locally.
const CHAT_IMAGE_MODEL_NAME = /(?:^|\/)(?:gemini-.*(?:nano-banana|image)|nano-banana)/i
const MAX_GENERATED_IMAGE_BYTES = 50 * 1024 * 1024
const IMAGE_DOWNLOAD_TIMEOUT_MS = 60_000
const IMAGE_DOWNLOAD_MAX_REDIRECTS = 5

// Site status (display + auth capabilities) cache TTL.
const SITE_STATUS_TTL_MS = 60_000
// Pending price changes cache TTL.
const PRICE_CHANGES_TTL_MS = 60_000
const DEFAULT_SITE_FLAGS = {
  passwordLoginEnabled: true,
  passwordLoginEncryptionEnabled: false,
  localCaptchaEnabled: false,
  localCaptchaLoginEnabled: false,
  turnstileCheck: false,
  aliyunCaptchaEnabled: false,
  smsVerification: false,
  smsSendInterval: 60,
  smsCodeLength: 6,
}

// Encrypt a plaintext login password with the site's RSA-OAEP public key
// (new-api-main common/password_crypto.go DecryptPassword):
//   - UTF-8 <= modulusBytes - 66: standard Base64 of RSA-OAEP(SHA-256)
//   - longer Unicode passwords: v2.<wrappedKey>.<nonce12>.<aes256gcm+tag16>
//     with OAEP label "password-v2" and GCM AAD "password-v2:<kid>".
function encryptLoginPassword(password, kid, publicKeyPem) {
  const keyObj = createPublicKey(publicKeyPem)
  const modulusBits = keyObj.asymmetricKeyDetails?.modulusLength ?? 2048
  const modulusBytes = Math.floor(modulusBits / 8)
  const plain = Buffer.from(String(password), 'utf8')
  if (plain.length <= modulusBytes - 66) {
    return publicEncrypt({
      key: keyObj,
      padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: 'sha256',
    }, plain).toString('base64')
  }
  const secret = randomBytes(32)
  const nonce = randomBytes(12)
  const wrapped = publicEncrypt({
    key: keyObj,
    padding: cryptoConstants.RSA_PKCS1_OAEP_PADDING,
    oaepHash: 'sha256',
    oaepLabel: Buffer.from('password-v2', 'utf8'),
  }, secret)
  const cipher = createCipheriv('aes-256-gcm', secret, nonce)
  cipher.setAAD(Buffer.from(`password-v2:${kid}`, 'utf8'))
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()])
  return ['v2', wrapped.toString('base64'), nonce.toString('base64'), ciphertext.toString('base64')].join('.')
}

// Whether SHA-256 digest `buf` begins with at least `bits` zero bits.
function hasLeadingZeroBits(buf, bits) {
  const full = Math.floor(bits / 8)
  for (let i = 0; i < full; i++) {
    if (buf[i] !== 0) return false
  }
  const rem = bits % 8
  if (rem === 0) return true
  return (buf[full] >> (8 - rem)) === 0
}

// Compute a nonce satisfying SHA-256(`${salt}:${nonce}`) leading zero bits for
// the PIXEL main site's first-party LocalCaptcha PoW challenge. Yields every
// 4096 attempts so the host event loop stays responsive.
async function solveLocalCaptchaPoW(salt, difficulty, signal) {
  const diff = Number(difficulty)
  if (typeof salt !== 'string' || salt.length === 0 || !Number.isSafeInteger(diff) || diff < 1 || diff > 24) {
    throw new Error('人机验证参数异常，请稍后重试')
  }
  const maxAttempts = 1 << 24
  for (let n = 0; n < maxAttempts; n++) {
    if ((n & 4095) === 0 && n > 0) {
      if (signal?.aborted) throw signal.reason ?? new Error('已取消')
      await new Promise((resolve) => setImmediate(resolve))
    }
    const nonce = n.toString(36)
    const digest = createHash('sha256').update(`${salt}:${nonce}`).digest()
    if (hasLeadingZeroBits(digest, diff)) return nonce
  }
  throw new Error('人机验证计算超时，请重试')
}

// Mainland China mobile number normalization, matching new-api-main model/user.go.
function normalizeMainlandPhone(raw) {
  let s = String(raw ?? '').replace(/[\s-]+/g, '')
  if (s.startsWith('+')) s = s.slice(1)
  if (s.length === 13 && s.startsWith('86')) s = s.slice(2)
  return /^1[3-9]\d{9}$/.test(s) ? s : ''
}

// Classify a /api/pricing entry into:
//   'chat'       — ordinary chat/coding model (/pg/chat/completions)
//   'image-gen'  — dedicated image model (/pg/images/generations & /pg/images/edits)
//   'chat-image' — chat multimodal image model (/pg/chat/completions, no tools, local image persistence)
//   'exclude'    — video / audio-only / embedding / rerank / search / fetch (hidden from picker)
function classifyPricingItem(item) {
  const id = String(item?.model_name ?? '')
  const cat = String(item?.price_category ?? '').toLowerCase()
  const endpoints = Array.isArray(item?.supported_endpoint_types)
    ? item.supported_endpoint_types.map((ep) => String(ep).toLowerCase())
    : []
  if (cat === 'media_video') return 'exclude'
  if (endpoints.includes('openai-video') && !endpoints.includes('image-generation')) return 'exclude'
  if (VIDEO_MODEL_NAME.test(id)) return 'exclude'
  if (CHAT_IMAGE_MODEL_NAME.test(id)) return 'chat-image'
  if (endpoints.includes('image-generation')) return 'image-gen'
  if (DEDICATED_IMAGE_MODEL_NAME.test(id)) return 'image-gen'
  if (cat === 'standard_image_audio' && !AUDIO_ONLY_MODEL_NAME.test(id) && /(?:image|draw|paint|img)/i.test(id)) {
    return 'image-gen'
  }
  if (AUDIO_ONLY_MODEL_NAME.test(id)) return 'exclude'
  // Entries without supported_endpoint_types (legacy servers/tests) stay as chat.
  if (endpoints.length === 0) return 'chat'
  return endpoints.some((ep) => CHAT_ENDPOINT_TYPES.has(ep)) ? 'chat' : 'exclude'
}

// Resolve whether a model id is a dedicated image model, chat image model, or regular chat model.
function inferModelImageMode(modelId, catalog) {
  const id = String(modelId ?? '')
  if (!id) return null
  if (catalog?.imageModes?.has(id)) return catalog.imageModes.get(id)
  if (CHAT_IMAGE_MODEL_NAME.test(id)) return 'chat-image'
  if (DEDICATED_IMAGE_MODEL_NAME.test(id)) return 'image-gen'
  return null
}

function isExcludedModelId(modelId, catalog) {
  const id = String(modelId ?? '')
  if (!id) return true
  if (catalog?.excludedModels?.has(id)) return true
  return VIDEO_MODEL_NAME.test(id) || AUDIO_ONLY_MODEL_NAME.test(id)
}

// ---------------------------------------------------------------------------
// Generated image persistence (~/.dsh/pixel-api/generated) & Markdown encoding.
// DSH's MarkdownText renders local absolute image paths natively via /api/file
// (with click-to-zoom Lightbox and permanent chat-history retention), whereas
// inline `data:image/...` URLs are stripped to plain alt text. Saving generated
// images locally avoids both data-URL stripping and multi-MB history bloat.
// ---------------------------------------------------------------------------

function generatedImagesDir() {
  return process.env.PIXEL_API_IMAGE_DIR || join(homedir(), '.dsh', 'pixel-api', 'generated')
}

function detectImageExt(buf, mimeHint) {
  if (buf && buf.length >= 12) {
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png'
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg'
    if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
      && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'webp'
    if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return 'gif'
  }
  const lower = String(mimeHint ?? '').toLowerCase()
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'jpg'
  if (lower.includes('webp')) return 'webp'
  if (lower.includes('gif')) return 'gif'
  if (lower.includes('png')) return 'png'
  return 'png'
}

function hasImageMagicBytes(buf) {
  if (!buf || buf.length < 12) return false
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46
    && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return true
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) return true
  return false
}

function saveGeneratedImage(buffer, mimeHint) {
  if (!buffer || buffer.length === 0) throw new Error('empty image payload')
  if (buffer.length > MAX_GENERATED_IMAGE_BYTES) throw new Error('generated image exceeds size limit')
  const dir = generatedImagesDir()
  mkdirSync(dir, { recursive: true })
  const ext = detectImageExt(buffer, mimeHint)
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  const filename = `${stamp}-${randomBytes(4).toString('hex')}.${ext}`
  const fullPath = join(dir, filename)
  writeFileSync(fullPath, buffer)
  return fullPath
}

// Encode a local absolute path as a CommonMark-safe destination that DSH's
// local-file image resolver (`decodeURIComponent` + `/^[a-z]:[\\/]/i`) parses
// cleanly even when user directories contain CJK characters, spaces, `#`, `?`,
// `%`, or parentheses.
function toMarkdownImageDestination(filePath) {
  const posix = String(filePath).replace(/\\/g, '/')
  return posix
    .split('/')
    .map((seg, i) => {
      if (i === 0 && /^[a-zA-Z]:$/.test(seg)) return seg
      return encodeURIComponent(seg).replace(/[()]/g, (ch) => (ch === '(' ? '%28' : '%29'))
    })
    .join('/')
}

function sanitizeImageAlt(altText) {
  const clean = String(altText ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\[\]]/g, '')
    .trim()
  return clean ? clean.slice(0, 80) : 'Generated image'
}

function formatGeneratedImageMarkdown(filePath, altText) {
  return `![${sanitizeImageAlt(altText)}](${toMarkdownImageDestination(filePath)})`
}

function escapeMarkdownUrl(rawUrl) {
  return String(rawUrl ?? '')
    .replace(/[\r\n]+/g, '')
    .trim()
    .replace(/\s/g, '%20')
    .replace(/[()<>]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`)
}

function decodeBase64ToBuffer(rawBase64) {
  const cleaned = String(rawBase64 ?? '').replace(/\s+/g, '')
  if (cleaned.length < 4 || cleaned.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    return null
  }
  const buf = Buffer.from(cleaned, 'base64')
  return buf.length > 0 ? buf : null
}

function saveDataImageUrl(dataUrl) {
  const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]+)$/i.exec(String(dataUrl ?? '').trim())
  if (!match) return null
  const buf = decodeBase64ToBuffer(match[2])
  if (!buf || buf.length > MAX_GENERATED_IMAGE_BYTES || !hasImageMagicBytes(buf)) return null
  return saveGeneratedImage(buf, match[1])
}

function isBlockedIpv4(ip) {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a >= 224) return true
  return false
}

function isBlockedImageHost(rawHostname) {
  const host = String(rawHostname ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')
  if (!host) return true
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    return true
  }
  const ipKind = isIP(host)
  if (ipKind === 4) return isBlockedIpv4(host)
  if (ipKind === 6) {
    const clean = host.split('%', 1)[0]
    if (clean === '::' || clean === '::1') return true
    if (clean.startsWith('fc') || clean.startsWith('fd') || /^fe[89ab]/.test(clean) || clean.startsWith('ff')) {
      return true
    }
    const mappedDotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(clean)
    if (mappedDotted) return isBlockedIpv4(mappedDotted[1])
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(clean)
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16)
      const lo = parseInt(mappedHex[2], 16)
      return isBlockedIpv4(`${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`)
    }
    if (/^(?:0+:)+0*[01]$/.test(clean)) return true
  }
  return false
}

async function downloadAndSaveImageUrl(rawUrl, signal) {
  let current
  try {
    current = new URL(String(rawUrl ?? ''))
  } catch {
    return null
  }
  const timeout = AbortSignal.timeout(IMAGE_DOWNLOAD_TIMEOUT_MS)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  try {
    let res = null
    for (let hop = 0; hop <= IMAGE_DOWNLOAD_MAX_REDIRECTS; hop++) {
      if ((current.protocol !== 'http:' && current.protocol !== 'https:') || isBlockedImageHost(current.hostname)) {
        return null
      }
      res = await fetch(current.href, { redirect: 'manual', signal: combined })
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get('location')
        await res.body?.cancel?.().catch(() => {})
        if (!loc || hop === IMAGE_DOWNLOAD_MAX_REDIRECTS) return null
        try {
          current = new URL(loc, current)
        } catch {
          return null
        }
        continue
      }
      break
    }
    if (!res || !res.ok) {
      await res?.body?.cancel?.().catch(() => {})
      return null
    }
    const declaredLen = Number(res.headers.get('content-length') || 0)
    if (declaredLen > MAX_GENERATED_IMAGE_BYTES) {
      await res.body?.cancel?.().catch(() => {})
      return null
    }
    const contentType = String(res.headers.get('content-type') ?? '').split(';', 1)[0].trim().toLowerCase()
    const chunks = []
    let total = 0
    if (!res.body) {
      const buf = Buffer.from(await res.arrayBuffer())
      if (buf.length === 0 || buf.length > MAX_GENERATED_IMAGE_BYTES) return null
      if (!contentType.startsWith('image/') && !hasImageMagicBytes(buf)) return null
      return saveGeneratedImage(buf, contentType)
    }
    const reader = res.body.getReader()
    let overflowed = false
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        total += value.byteLength
        if (total > MAX_GENERATED_IMAGE_BYTES) {
          overflowed = true
          await reader.cancel().catch(() => {})
          break
        }
        chunks.push(Buffer.from(value))
      }
    } finally {
      try { reader.releaseLock() } catch {}
    }
    if (overflowed) return null
    const buf = Buffer.concat(chunks, total)
    if (buf.length === 0) return null
    if (!contentType.startsWith('image/') && !hasImageMagicBytes(buf)) return null
    return saveGeneratedImage(buf, contentType)
  } catch (error) {
    trace('image url download fallback', String(error?.message ?? error).slice(0, 200))
    return null
  }
}

// Streaming Markdown filter: passes ordinary text through immediately, while
// buffering and rewriting `![alt](data:image/<type>;base64,<payload>)` in prose
// into a saved local file path so DSH renders inline images instead of stripping
// them. Skips fenced code blocks and inline code spans so coding examples stay
// intact, and tracks scan progress so multi-MB base64 payloads run in O(N).
function createInlineImageRewriter(saveDataUrl = saveDataImageUrl) {
  const DATA_PREFIX = 'data:image/'
  const MAX_BUFFERED_DATA_URL_CHARS = Math.ceil(MAX_GENERATED_IMAGE_BYTES * 1.4)
  let buf = ''
  let atLineStart = true
  let fenceChar = ''
  let fenceLen = 0
  let inlineTicks = 0
  let prevWasNewline = false
  // Active capture for `![alt](data:image/...)`: stores payload chunks in an
  // array and scans only each incoming chunk for `)` so V8 never flattens a
  // multi-MB string per chunk (true O(N) instead of O(N^2)).
  let capture = null

  const countRun = (str, start, ch) => {
    let i = start
    while (i < str.length && str[i] === ch) i++
    return i - start
  }

  const nextSpecialIndex = (str) => {
    for (let i = 0; i < str.length; i++) {
      const ch = str[i]
      if (ch === '\n' || ch === '`' || ch === '!') return i
    }
    return -1
  }

  const nextInlineCodeIndex = (str) => {
    for (let i = 0; i < str.length; i++) {
      const ch = str[i]
      if (ch === '\n' || ch === '`') return i
    }
    return -1
  }

  const process = (final) => {
    let out = ''
    while (buf.length > 0) {
      // 1. Inside a fenced code block: stream untouched until a matching closing fence.
      if (fenceLen > 0) {
        if (!atLineStart) {
          const nl = buf.indexOf('\n')
          if (nl === -1) {
            out += buf
            buf = ''
            break
          }
          out += buf.slice(0, nl + 1)
          buf = buf.slice(nl + 1)
          atLineStart = true
          continue
        }
        if (buf[0] === '\n') {
          out += '\n'
          buf = buf.slice(1)
          atLineStart = true
          continue
        }
        const sp = countRun(buf, 0, ' ')
        if (!final && sp <= 3 && sp === buf.length) break
        if (sp <= 3 && buf[sp] === fenceChar) {
          const run = countRun(buf, sp, fenceChar)
          if (!final && sp + run === buf.length) break
          if (run >= fenceLen) {
            let tail = sp + run
            while (tail < buf.length && (buf[tail] === ' ' || buf[tail] === '\t' || buf[tail] === '\r')) tail++
            if (tail === buf.length && !final) break
            if (tail === buf.length || buf[tail] === '\n') {
              const end = tail < buf.length ? tail + 1 : buf.length
              out += buf.slice(0, end)
              buf = buf.slice(end)
              fenceChar = ''
              fenceLen = 0
              atLineStart = tail < end
              continue
            }
          }
        }
        const nl = buf.indexOf('\n')
        if (nl === -1) {
          out += buf
          buf = ''
          atLineStart = false
          break
        }
        out += buf.slice(0, nl + 1)
        buf = buf.slice(nl + 1)
        atLineStart = true
        continue
      }

      // 2. Inside an inline backtick code span: stream untouched until matching backticks or blank line.
      if (inlineTicks > 0) {
        const idx = nextInlineCodeIndex(buf)
        if (idx === -1) {
          out += buf
          buf = ''
          atLineStart = false
          prevWasNewline = false
          break
        }
        if (idx > 0) {
          out += buf.slice(0, idx)
          buf = buf.slice(idx)
          atLineStart = false
          prevWasNewline = false
        }
        if (buf[0] === '\n') {
          out += '\n'
          buf = buf.slice(1)
          atLineStart = true
          if (prevWasNewline) {
            inlineTicks = 0
            prevWasNewline = false
          } else {
            prevWasNewline = true
          }
          continue
        }
        const run = countRun(buf, 0, '`')
        if (!final && run === buf.length) break
        out += buf.slice(0, run)
        buf = buf.slice(run)
        atLineStart = false
        prevWasNewline = false
        if (run === inlineTicks) inlineTicks = 0
        continue
      }

      // 3. Normal prose: check line-start fenced code block opener (` or ~).
      if (atLineStart) {
        if (buf[0] === '\n') {
          out += '\n'
          buf = buf.slice(1)
          continue
        }
        const sp = countRun(buf, 0, ' ')
        if (!final && sp <= 3 && sp === buf.length) break
        if (sp <= 3 && (buf[sp] === '`' || buf[sp] === '~')) {
          const ch = buf[sp]
          const run = countRun(buf, sp, ch)
          if (!final && sp + run === buf.length) break
          if (run >= 3) {
            const nl = buf.indexOf('\n', sp + run)
            if (nl === -1 && !final && buf.length - (sp + run) < 128) break
            const infoEnd = nl === -1 ? buf.length : nl
            const info = buf.slice(sp + run, infoEnd)
            if (ch === '~' || !info.includes('`')) {
              const end = nl === -1 ? buf.length : nl + 1
              out += buf.slice(0, end)
              buf = buf.slice(end)
              fenceChar = ch
              fenceLen = run
              atLineStart = nl !== -1
              continue
            }
            out += buf.slice(0, sp + run)
            buf = buf.slice(sp + run)
            inlineTicks = run
            atLineStart = false
            prevWasNewline = false
            continue
          }
        }
      }

      // 4. Normal prose: scan to next '\n', '`', or '!'.
      const idx = nextSpecialIndex(buf)
      if (idx === -1) {
        out += buf
        buf = ''
        atLineStart = false
        break
      }
      if (idx > 0) {
        out += buf.slice(0, idx)
        buf = buf.slice(idx)
        atLineStart = false
      }
      if (buf[0] === '\n') {
        out += '\n'
        buf = buf.slice(1)
        atLineStart = true
        continue
      }
      if (buf[0] === '`') {
        const run = countRun(buf, 0, '`')
        if (!final && run === buf.length) break
        out += buf.slice(0, run)
        buf = buf.slice(run)
        inlineTicks = run
        atLineStart = false
        prevWasNewline = false
        continue
      }

      // 5. buf[0] === '!': inspect potential `![alt](data:image/...;base64,...)`.
      if (buf.length === 1) {
        if (!final) break
        out += '!'
        buf = ''
        atLineStart = false
        break
      }
      if (buf[1] !== '[') {
        out += '!'
        buf = buf.slice(1)
        atLineStart = false
        continue
      }
      const closeBracket = buf.indexOf(']', 2)
      if (closeBracket === -1) {
        if (final || buf.length > 512) {
          out += buf.slice(0, 2)
          buf = buf.slice(2)
          atLineStart = false
          continue
        }
        break
      }
      if (closeBracket + 1 >= buf.length) {
        if (final) {
          out += buf
          atLineStart = buf.endsWith('\n')
          buf = ''
        }
        break
      }
      if (buf[closeBracket + 1] !== '(') {
        out += buf.slice(0, 2)
        buf = buf.slice(2)
        atLineStart = false
        continue
      }
      const destStart = closeBracket + 2
      const avail = buf.length - destStart
      const lowerHead = buf.slice(destStart, destStart + DATA_PREFIX.length).toLowerCase()
      if (avail < DATA_PREFIX.length) {
        if (!DATA_PREFIX.startsWith(lowerHead) || final) {
          out += buf.slice(0, 2)
          buf = buf.slice(2)
          atLineStart = false
          continue
        }
        break
      }
      if (lowerHead !== DATA_PREFIX) {
        out += buf.slice(0, 2)
        buf = buf.slice(2)
        atLineStart = false
        continue
      }
      const closeParen = buf.indexOf(')', destStart)
      if (closeParen === -1) {
        if (final || buf.length > MAX_BUFFERED_DATA_URL_CHARS) {
          out += buf
          atLineStart = buf.endsWith('\n')
          buf = ''
        } else {
          const destPart = buf.slice(destStart)
          capture = {
            alt: buf.slice(2, closeBracket),
            rawHeader: buf.slice(0, destStart),
            chunks: [destPart],
            len: destPart.length,
          }
          buf = ''
        }
        break
      }
      const alt = buf.slice(2, closeBracket)
      const dest = buf.slice(destStart, closeParen)
      let replacement = null
      try {
        const savedPath = saveDataUrl(dest)
        if (savedPath) replacement = formatGeneratedImageMarkdown(savedPath, alt)
      } catch (error) {
        trace('inline image save FAILED', String(error?.message ?? error).slice(0, 200))
      }
      out += replacement ?? buf.slice(0, closeParen + 1)
      buf = buf.slice(closeParen + 1)
      atLineStart = false
    }
    return out
  }
  const finishCapture = (dest) => {
    const cap = capture
    capture = null
    let replacement = null
    try {
      const savedPath = saveDataUrl(dest)
      if (savedPath) replacement = formatGeneratedImageMarkdown(savedPath, cap.alt)
    } catch (error) {
      trace('inline image save FAILED', String(error?.message ?? error).slice(0, 200))
    }
    atLineStart = false
    return replacement ?? `${cap.rawHeader}${dest})`
  }
  return {
    push(chunk) {
      if (!chunk) return ''
      if (capture !== null) {
        const closeParen = chunk.indexOf(')')
        if (closeParen === -1) {
          capture.chunks.push(chunk)
          capture.len += chunk.length
          if (capture.len > MAX_BUFFERED_DATA_URL_CHARS) {
            const raw = capture.rawHeader + capture.chunks.join('')
            capture = null
            atLineStart = raw.endsWith('\n')
            return raw
          }
          return ''
        }
        capture.chunks.push(chunk.slice(0, closeParen))
        const head = finishCapture(capture.chunks.join(''))
        const rest = chunk.slice(closeParen + 1)
        if (!rest) return head
        buf += rest
        return head + process(false)
      }
      buf += chunk
      return process(false)
    },
    flush() {
      if (capture !== null) {
        const raw = capture.rawHeader + capture.chunks.join('')
        capture = null
        atLineStart = raw.endsWith('\n')
        return raw + process(true)
      }
      return process(true)
    },
  }
}

function mapImageUsage(usage) {
  if (!isRecord(usage)) return undefined
  const count = (v) => (Number.isSafeInteger(v) && v > 0 ? v : 0)
  const input = count(usage.input_tokens) || count(usage.prompt_tokens)
  const output = count(usage.output_tokens) || count(usage.completion_tokens)
  const total = count(usage.total_tokens)
  if (input === 0 && output === 0 && total === 0) return undefined
  return {
    inputTokens: input,
    outputTokens: output,
    ...(total === input + output ? { totalTokens: total } : {}),
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  }
}

// Build a model rank map from /api/pricing model_order (recommended first,
// then requests for any remaining models).
function buildModelRank(modelOrder) {
  const rank = new Map()
  if (!isRecord(modelOrder)) return rank
  for (const list of [modelOrder.recommended, modelOrder.requests]) {
    if (!Array.isArray(list)) continue
    for (const id of list) {
      if (typeof id === 'string' && id.length > 0 && !rank.has(id)) {
        rank.set(id, rank.size)
      }
    }
  }
  return rank
}

// Sort model ids using the site's model_order rank map, preserving original
// relative order for unranked models.
function sortModelIds(ids, modelRank) {
  const list = [...ids]
  if (!modelRank || modelRank.size === 0) return list
  return list
    .map((id, index) => ({ id, index, rank: modelRank.has(id) ? modelRank.get(id) : Number.MAX_SAFE_INTEGER }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map((entry) => entry.id)
}

const NS = 'pixel-api'
const ROUTE_PREFIX = 'pixel/'
const REFRESH_COOKIE = 'new_api_refresh'
// Separator between a group name and its billing ratio in the provider name;
// client.js splits on the same mark.
const RATIO_MARK = '×'

// Site ratios arrive as numbers (or "auto" for the pseudo-group); render a
// compact multiplier, dropping float noise like 0.30000000000000004.
function formatRatio(ratio) {
  if (ratio === 'auto') return '自动'
  const n = typeof ratio === 'string' ? Number(ratio) : ratio
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return ''
  return String(Number(n.toFixed(4)))
}

// What the runtime keeps of each route: its id and display name, read through
// providerInfo only when routes are registered or replaced. A changed name (a
// group's ratio or room name) thus needs a replace as much as a changed route
// list. JSON quotes every string, so two different lists never compare equal.
function routeSignature(routes) {
  return JSON.stringify([...routes].map(([id, route]) => [id, route.name]))
}

const isContextWindow = (value) => Number.isSafeInteger(value) && value > 0

// The smallest capacity ever declared: compaction-basic keeps 65536 tokens of
// headroom, so a window at or under that never compacts and cannot be switched
// to. The Config schema still accepts smaller numbers — refusing them there
// would stop a profile that already holds one from loading — so the floor
// applies where the window is declared.
const MIN_CONTEXT_WINDOW = 65_537

// Built-in capacity heuristics for known model families when no explicit YAML
// override is configured. DSH's compaction-basic also catches
// CONTEXT_WINDOW_EXCEEDED and auto-compacts + retries if an upstream channel
// enforces a smaller window than published.
const MODEL_CONTEXT_RULES = [
  [/^gemini-(?:1\.5-(?:pro|flash)|2|3|4|flash|pro)/i, 1_048_576],
  [/^claude-(?:opus-4-[6-9]|sonnet-4-[6-9]|(?:opus|sonnet|haiku|fable|mythos)-5|fable-|mythos)/i, 1_000_000],
  [/^claude-/i, 200_000],
  [/^gpt-4\.1/i, 1_047_576],
  [/^gpt-5\.[45]-pro/i, 1_050_000],
  [/^gpt-(?:5\.[4-9]|6)/i, 272_000],
  [/^gpt-5.*(?:chat-latest|spark)/i, 128_000],
  [/^gpt-5/i, 400_000],
  [/^codex-/i, 400_000],
  [/^gpt-4(?:o|-turbo)/i, 128_000],
  [/^o[134](?:$|[-_])/i, 200_000],
  [/^deepseek-(?:v4|flash)/i, 1_000_000],
  [/^deepseek/i, 128_000],
  [/^grok-4\.3/i, 1_000_000],
  [/^grok-4\.[5-9]/i, 500_000],
  [/^grok-4/i, 256_000],
  [/^grok-3/i, 131_072],
  [/^kimi-k3/i, 1_048_576],
  [/^kimi-k2/i, 262_144],
  [/^glm-5\.[2-9]/i, 1_000_000],
  [/^glm-(?:4\.7|5)/i, 200_000],
  [/^glm-4/i, 128_000],
  [/^minimax-m3/i, 1_000_000],
  [/^minimax-m2/i, 204_800],
  [/^qwen3/i, 262_144],
  [/^qwq/i, 131_072],
]

function inferContextWindow(model) {
  const raw = String(model ?? '').trim().toLowerCase()
  const bare = raw.includes('/') ? raw.slice(raw.lastIndexOf('/') + 1) : raw
  for (const [pattern, window] of MODEL_CONTEXT_RULES) {
    if (pattern.test(bare)) return window
  }
  return DEFAULT_CONTEXT_WINDOW
}

// Capacity declared for one model id: the configured one, raised to the floor.
function contextWindowFor(model, defaultWindow, overrides) {
  return Math.max(configuredContextWindow(model, defaultWindow, overrides), MIN_CONTEXT_WINDOW)
}

// Configured capacity for one model id: an exact override, else the longest
// matching `prefix*` override, else an explicit non-default `contextWindow`,
// else automatic model-family inference. Unusable entries are skipped rather
// than reported — resolveModel runs before every request, and an invalid
// capacity would fail each one with INVALID_MODEL_CONTEXT.
function configuredContextWindow(model, defaultWindow, overrides) {
  const id = String(model).toLowerCase()
  let prefixWindow
  let prefixLength = 0
  for (const [pattern, value] of Object.entries(overrides ?? {})) {
    if (!isContextWindow(value)) continue
    const key = pattern.trim().toLowerCase()
    if (!key.endsWith('*')) {
      if (key === id) return value
      continue
    }
    // A bare `*` is not a pattern: the default already covers every model.
    const prefix = key.slice(0, -1)
    if (prefix.length > prefixLength && id.startsWith(prefix)) {
      prefixWindow = value
      prefixLength = prefix.length
    }
  }
  if (prefixWindow !== undefined) return prefixWindow
  if (isContextWindow(defaultWindow) && defaultWindow !== DEFAULT_CONTEXT_WINDOW) return defaultWindow
  return inferContextWindow(model)
}

const REFS = {
  password: 'PIXEL_API_PASSWORD',
  refresh: 'PIXEL_API_REFRESH',
  otp: 'PIXEL_API_2FA',
}
const OWN_REFS = new Set(Object.values(REFS))

const STREAM_IDLE_TIMEOUT_MS = 300_000
const STREAM_IDLE_TIMEOUT_CODE = 'pixel-stream-idle'
// Re-resolve the session this long before access_expires_at so an in-flight
// stream never hands out a token that dies mid-response.
const ACCESS_REFRESH_MARGIN_MS = 60_000
const DONE = '[DONE]'
// Bound each per-group model lookup so one slow group cannot stall the picker.
const GROUP_MODELS_TIMEOUT_MS = 15_000
// Bound every other site API call (body read included): undici's default
// 300 s waits would let one stuck call hold the serial reconcile queue for minutes.
const SITE_API_TIMEOUT_MS = 20_000
// A failed per-group lookup is not retried until this cooldown elapses.
const GROUP_FAILURE_COOLDOWN_MS = 3 * 60_000
// Without the pricing catalog, per-group lookups are allowed only when the
// account has at most this many groups; larger accounts retry the single
// /api/pricing call (at most once per cooldown) instead of fanning out.
const FALLBACK_MAX_GROUPS = 20
const CATALOG_RETRY_MS = 5 * 60_000
// Balance/profile cache lifetime, and the floor between failed refetches.
const PROFILE_TTL_MS = 5 * 60_000
const PROFILE_RETRY_MS = 60_000
// Floor between two full (groups + pricing) reloads triggered by the settings
// page; a refresh inside this window only refetches the profile.
const FULL_REFRESH_MIN_INTERVAL_MS = 30_000
// new-api defaults when /api/status is unreachable.
const DEFAULT_DISPLAY = { perUnit: 500_000, type: 'USD', usdRate: 1, symbol: '¤', customRate: 1 }

// Mirror of the site's renderQuota: quota → display string per quota_display_type.
function formatQuota(quota, display) {
  const q = Number(quota) || 0
  if (display.type === 'TOKENS') return q.toLocaleString('en-US')
  const units = q / display.perUnit
  if (display.type === 'CNY') return '¥' + (units * display.usdRate).toFixed(2)
  if (display.type === 'CUSTOM') return display.symbol + (units * display.customRate).toFixed(2)
  return '$' + units.toFixed(2)
}

// Password logins the site answered with a failure back off exponentially:
// 1m, 2m, 4m … capped at 30m (an unreachable site is not counted, see loginFlow).
const LOGIN_BACKOFF_BASE_MS = 60_000
const LOGIN_BACKOFF_MAX_MS = 30 * 60_000
// After a passing site failure, reconcile retries on a delay that doubles from
// 15 s to at most 5 min: an outage costs no sign-in, and a long one no flood.
const SITE_RETRY_BASE_MS = 15_000
const SITE_RETRY_MAX_MS = 5 * 60_000
// Fixed text: every status write re-runs reconcile, so a message carrying the
// failure's changing reason would loop. The reason goes to the log instead.
const SITE_RETRY_MESSAGE = '暂时连不上 PIXEL 主站，登录状态已保留，稍后自动重试'

// ---------------------------------------------------------------------------
// Wire serialization (OpenAI chat-completions shape plus the playground
// `group` field the site's controller routes on).
// ---------------------------------------------------------------------------

// Join one block list's text blocks (user/system/tool content).
function flattenText(blocks) {
  return blocks
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

// Stands in for an image the Harness offloaded to fit the request limits, so
// the model still learns an image was there.
const OFFLOADED_IMAGE_TEXT = '[image omitted to fit the request limits]'
// OpenAI tool messages carry text only: a run of tool results is followed by
// one user message holding their images under this label, the same layout and
// wording the shipped pi-ai adapter sends.
const TOOL_RESULT_IMAGES_LABEL = 'Attached image(s) from tool result:'

// Request-image budget: the attachment store takes a target size and a byte
// bound, not a pixel budget. Width/height come from the source aspect ratio
// scaled to fit IMAGE_MAX_PIXELS, which is what the shipped pi-ai adapter does.
// MAX_REQUEST_IMAGE_BYTES caps total inline base64 image payload per request
// (20 MiB, matching shipped pi-ai/deepseek adapters) so dsh-compaction-image-
// offload can automatically offload the oldest images instead of hitting 413.
const IMAGE_MAX_PIXELS = 1_048_576
const IMAGE_MAX_BYTES = 1_500_000
const IMAGE_FALLBACK_EDGE = 1024
const MAX_REQUEST_IMAGE_BYTES = 20 * 1024 * 1024

function imageTarget(ref) {
  const width = Number(ref?.width)
  const height = Number(ref?.height)
  // A source without usable intrinsic dimensions (older attachment) still needs
  // a positive size: fall back to a square target and let the store scale.
  // Carries both DSH 0.2 (`maxBytes`) and DSH 0.3 (`maxImageBytes` /
  // `imageTargetBytes`) fields so readImageRequest works across both runtimes.
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    return {
      width: IMAGE_FALLBACK_EDGE,
      height: IMAGE_FALLBACK_EDGE,
      maxBytes: IMAGE_MAX_BYTES,
      maxImageBytes: IMAGE_MAX_BYTES,
      imageTargetBytes: IMAGE_MAX_BYTES,
    }
  }
  const scale = requestImageDimensions ?? fallbackImageDimensions
  return {
    ...scale(width, height, IMAGE_MAX_PIXELS),
    maxBytes: IMAGE_MAX_BYTES,
    maxImageBytes: IMAGE_MAX_BYTES,
    imageTargetBytes: IMAGE_MAX_BYTES,
  }
}

// Fallback base64 total-byte offload calculator when an older runtime omits
// `requiredImageOffload` from `@deepseek-ai/dsh-llm`.
function fallbackRequiredImageOffload(messages, maxBytes, versionBytes) {
  const lengths = []
  for (const message of messages) {
    for (const block of message.content ?? []) {
      if (block.type === 'image' && block.offloaded !== true) {
        lengths.push(Math.ceil(versionBytes(block) / 3) * 4)
      }
    }
  }
  let total = lengths.reduce((sum, n) => sum + n, 0)
  let offload = 0
  while (total > maxBytes && offload < lengths.length) {
    total -= lengths[offload]
    offload += 1
  }
  return offload
}

function offloadedPlaceholder(block, images) {
  const access = images.access?.(block.attachment)
  if (access !== undefined && typeof offloadedImageText === 'function') {
    return offloadedImageText(block.attachment, access)
  }
  return OFFLOADED_IMAGE_TEXT
}

// One retained image as OpenAI content part(s): optional handle text when a
// local readonly workspace path is available, plus the `image_url` data URL.
async function imageParts(block, images) {
  const version = await images.read(block.attachment)
  const access = images.access?.(block.attachment)
  const urlPart = {
    type: 'image_url',
    image_url: { url: `data:${version.mediaType};base64,${Buffer.from(version.data).toString('base64')}` },
  }
  if (access !== undefined && typeof requestImageHandleText === 'function') {
    return [{ type: 'text', text: requestImageHandleText(block.attachment, version, access) }, urlPart]
  }
  return [urlPart]
}

// Pre-read retained input images and enforce the per-request inline base64
// byte budget before serializing. Throws IMAGE_OFFLOAD_REQUIRED so
// dsh-compaction-image-offload can omit the oldest occurrences and retry.
async function enforceImageBudget(messages, images) {
  const retained = new Map()
  for (const message of messages) {
    if (message.role === 'system' || message.role === 'developer') continue
    for (const block of message.content ?? []) {
      if (block.type === 'image' && block.offloaded !== true) {
        retained.set(block.attachment.attachmentId, block.attachment)
      } else if (block.type === 'tool-result' && Array.isArray(block.content)) {
        for (const inner of block.content) {
          if (inner.type === 'image' && inner.offloaded !== true) {
            retained.set(inner.attachment.attachmentId, inner.attachment)
          }
        }
      }
    }
  }
  if (retained.size === 0) return
  const prepared = new Map()
  for (const [id, ref] of retained) {
    prepared.set(id, await images.read(ref))
  }
  const versionBytes = (block) => {
    const version = prepared.get(block.attachment.attachmentId)
    return Number.isSafeInteger(version?.bytes) ? version.bytes : (version?.data?.length ?? 0)
  }
  const offloadImages = typeof requiredImageOffload === 'function'
    ? requiredImageOffload(messages, { representation: 'base64', maxBytes: MAX_REQUEST_IMAGE_BYTES }, versionBytes)
    : fallbackRequiredImageOffload(messages, MAX_REQUEST_IMAGE_BYTES, versionBytes)
  if (offloadImages > 0) {
    throw new LlmError(
      `pixel-api: request images exceed the ${MAX_REQUEST_IMAGE_BYTES}-byte base64 bound; ${offloadImages} more oldest occurrence(s) must be offloaded.`,
      IMAGE_OFFLOAD_CODE,
      { offloadImages },
    )
  }
}

// OpenAI chat-completions content parts for one block list. Text-only content
// stays a plain string (smaller payload, accepted by every upstream model);
// image blocks become `image_url` parts.
async function serializeContent(blocks, images) {
  if (!contentHasImage(blocks)) return flattenText(blocks)
  const parts = []
  for (const block of blocks) {
    if (block.type === 'text') {
      if (block.text.length > 0) parts.push({ type: 'text', text: block.text })
      continue
    }
    if (block.type !== 'image') continue
    if (block.offloaded === true) {
      parts.push({ type: 'text', text: offloadedPlaceholder(block, images) })
      continue
    }
    parts.push(...await imageParts(block, images))
  }
  // An image-only turn must still carry a text part: some upstream models
  // reject a content array without one.
  if (!parts.some((part) => part.type === 'text')) parts.unshift({ type: 'text', text: '' })
  return parts
}

// One tool result as an OpenAI `tool` message plus the image parts it leaves
// for the user message after the run of results (tool content is text only).
// An offloaded image keeps its placeholder where it stood. A failed result
// (isError) is sent as is: OpenAI has no field for it, and the text already
// says what went wrong.
async function serializeToolResult(toolCallId, blocks, images) {
  const text = flattenText(blocks.map((block) => (block.type === 'image' && block.offloaded === true
    ? { type: 'text', text: offloadedPlaceholder(block, images) }
    : block)))
  const attached = []
  for (const block of blocks) {
    if (block.type === 'image' && block.offloaded !== true) attached.push(...await imageParts(block, images))
  }
  // Never empty: a blank tool message reads like a lost result to the model.
  const content = text.length > 0 ? text : attached.length > 0 ? '(see attached image)' : '(no output)'
  return { message: { role: 'tool', tool_call_id: toolCallId, content }, attached }
}

// ---------------------------------------------------------------------------
// Replay: per-response data the site hands out for later requests — Gemini
// thought signatures and its replay token, GPT encrypted reasoning — kept on
// the turn's finish chunk as replayState and sent back with that turn. The
// stored content stays the authoritative record: replay data that no longer
// fits the turn is left out and the turn goes as ordinary history, the rule
// the shipped pi-ai adapter follows.
// ---------------------------------------------------------------------------

// The response half of the replay envelope this plugin writes; DSH stores the
// envelope on the assistant message as source.replayState.
const REPLAY_KIND = 'pixel-api'
const REPLAY_VERSION = 1

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
const isNonEmptyString = (value) => typeof value === 'string' && value.length > 0

// What replay data was issued for: the turn's text and its tool calls, the
// content the site checks a token against. The stream's closed blocks and a
// stored message both go through here, so the two sides hash the same thing.
function replayDigest(blocks) {
  const calls = blocks
    .filter((block) => block.type === 'tool-call')
    .map((block) => [String(block.id), block.name, block.arguments])
  return createHash('sha256').update(JSON.stringify([flattenText(blocks), calls])).digest('hex')
}

// The finish chunk's replay envelope for one response: `blocks` are its
// closed content blocks, the rest the replay data its stream carried;
// undefined when it carried none. No per-block half: DSH then keeps the
// envelope whole, and the digest ties it to the turn's content instead.
function replayEnvelope(blocks, { openai, gemini, signatures }) {
  const signed = Object.keys(signatures).length > 0
  if (openai === undefined && gemini === undefined && !signed) return undefined
  return {
    response: {
      kind: REPLAY_KIND,
      version: REPLAY_VERSION,
      digest: replayDigest(blocks),
      ...(openai === undefined ? {} : { openai }),
      ...(gemini === undefined ? {} : { gemini }),
      ...(signed ? { signatures } : {}),
    },
  }
}

// Whether `value` is a response half this plugin version wrote. Another
// adapter's state, another version or a damaged value is not used.
function isReplayResponse(value) {
  if (!isRecord(value) || value.kind !== REPLAY_KIND || value.version !== REPLAY_VERSION) return false
  if (typeof value.digest !== 'string') return false
  if (value.openai !== undefined && typeof value.openai !== 'string') return false
  if (value.gemini !== undefined && typeof value.gemini !== 'string') return false
  return value.signatures === undefined
    || (isRecord(value.signatures) && Object.values(value.signatures).every((signature) => typeof signature === 'string'))
}

// The replay data stored on one assistant turn, when it may go back with a
// request to `target`: the turn came from the same route and model, and it
// still holds the text and tool calls the data was issued for. The runtime
// hands this adapter the replay state of every route it serves, so the route
// check is the plugin's own: another group may sit on another upstream account.
function storedReplay(message, target) {
  const source = message.source
  if (source.provider !== target.provider || source.model !== target.model) return undefined
  const response = source.replayState?.response
  if (!isReplayResponse(response) || response.digest !== replayDigest(message.content)) return undefined
  return response
}

// `target` is where this request goes (storedReplay).
function serializeAssistant(message, target) {
  const text = flattenText(message.content)
  const reasoning = message.content
    .filter((block) => block.type === 'reasoning')
    .map((block) => block.text)
    .join('')
  const replay = storedReplay(message, target)
  const signatures = replay?.signatures ?? {}
  const toolCalls = message.content
    .filter((block) => block.type === 'tool-call')
    .map((block) => ({
      id: block.id,
      type: 'function',
      function: { name: block.name, arguments: block.arguments },
      // A Gemini thought signature goes back on the call it signed.
      ...(Object.hasOwn(signatures, block.id)
        ? { extra_content: { google: { thought_signature: signatures[block.id] } } }
        : {}),
    }))
  // Turn-level replay data. GPT's encrypted reasoning goes back automatically
  // unless disabled in config or previously rejected by an upstream account
  // rotation (self-healing).
  const sendOpenAiReplay = replay?.openai !== undefined
    && target.openaiReasoningReplay
    && !target.rejectedOpenAiReplays?.has(replay.openai)
  if (sendOpenAiReplay) target.sentOpenAiReplays?.push(replay.openai)
  const extra = {
    ...(replay?.gemini === undefined ? {} : { google: { new_api_gemini_replay: replay.gemini } }),
    ...(sendOpenAiReplay ? { openai: { new_api_openai_replay: replay.openai } } : {}),
  }

  return {
    role: 'assistant',
    // Text-less turns send "" — NEVER null: pure tool-call turns replay
    // message.content verbatim, and reasoning-only turns with null content
    // are rejected by the live API, bricking every later turn of the session.
    content: text,
    // thinking-mode passback: reasoning_content returns on tool-call turns;
    // it is ignored on plain turns, so we drop it there to save tokens.
    ...(toolCalls.length > 0 && reasoning.length > 0 ? { reasoning_content: reasoning } : {}),
    ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    ...(Object.keys(extra).length > 0 ? { extra_content: extra } : {}),
  }
}

async function serializeMessages(messages, images, target) {
  for (const message of messages) {
    if (message.role === 'system' && contentHasImage(message.content)) {
      throw new LlmError('pixel-api: a system message cannot carry an image', 'UNSUPPORTED_CONTENT')
    }
    if (message.role === 'developer' && contentHasImage(message.content)) {
      throw new LlmError('pixel-api: a developer message cannot carry an image', 'UNSUPPORTED_CONTENT')
    }
  }
  await enforceImageBudget(messages, images)
  const wire = []
  // Images of the current run of tool results. They go out together after
  // the run: a user message between two tool messages would cut the answers
  // to one assistant turn apart.
  let toolImages = []
  const flushToolImages = () => {
    if (toolImages.length === 0) return
    wire.push({ role: 'user', content: [{ type: 'text', text: TOOL_RESULT_IMAGES_LABEL }, ...toolImages] })
    toolImages = []
  }
  const pushToolResult = async (toolCallId, blocks) => {
    const { message, attached } = await serializeToolResult(toolCallId, blocks, images)
    wire.push(message)
    toolImages.push(...attached)
  }
  for (const message of messages) {
    if (message.role === 'tool') {
      await pushToolResult(message.toolCallId, message.content)
      continue
    }
    flushToolImages()
    if (message.role === 'system') {
      if (contentHasImage(message.content)) {
        throw new LlmError('pixel-api: a system message cannot carry an image', 'UNSUPPORTED_CONTENT')
      }
      // Empty content is the Harness's record of "no system prompt", not a
      // prompt to send.
      const text = flattenText(message.content)
      if (text.length > 0) wire.push({ role: 'system', content: text })
      continue
    }
    // Harness 0.3.0 carries mid-conversation instructions / tool updates under
    // role 'developer'. Mirror official llm-pi-ai by forwarding text blocks as
    // a system message (non-OpenAI upstreams reject role 'developer'), ignoring
    // tool-addition / tool-removal metadata blocks already projected by runtime.
    if (message.role === 'developer') {
      if (contentHasImage(message.content)) {
        throw new LlmError('pixel-api: a developer message cannot carry an image', 'UNSUPPORTED_CONTENT')
      }
      const text = message.content
        .filter((block) => block.type === 'text' && block.text.length > 0)
        .map((block) => block.text)
        .join('\n\n')
      if (text.length > 0) wire.push({ role: 'system', content: text })
      continue
    }
    if (message.role === 'assistant') {
      wire.push(serializeAssistant(message, target))
      continue
    }
    // Older runtimes carry tool results as `tool-result` blocks inside a user
    // message. The wire wants each answer right after the assistant turn that
    // called it, so the results go out first and the rest of the user message
    // follows.
    const toolResults = message.content.filter((block) => block.type === 'tool-result')
    for (const result of toolResults) await pushToolResult(result.toolCallId, result.content)
    flushToolImages()
    const content = await serializeContent(message.content.filter((block) => block.type !== 'tool-result'), images)
    const hasContent = typeof content === 'string' ? content.length > 0 : true
    if (hasContent || toolResults.length === 0) {
      wire.push({ role: 'user', content })
    }
  }
  flushToolImages()
  return wire
}

// ---------------------------------------------------------------------------
// Claude prompt caching. The site's chat→Claude conversion
// (new-api-main relaykit/relayconvert/internal/oai_chat/to_claude_messages_req.go)
// preserves cache_control on tool definitions, on system / user / assistant
// text parts, and on a tool message's array content. Marking the last tool,
// the first system prompt, and the last conversation message uses at most 3
// breakpoints (within Anthropic's 4-breakpoint limit) so DSH's large tool
// schema prefix hits cache too. Only claude routes are touched.
// ---------------------------------------------------------------------------

const CACHE_CONTROL = { type: 'ephemeral' }

// Matches new-api-main setting/operation_setting/channel_affinity_setting.go
// DefaultCodexAffinityModelRegex for prompt_cache_key pass-through.
const PROMPT_CACHE_KEY_MODEL = /^(?:.*\/)?(?:gpt-|chatgpt-|codex-|o[1-9](?:[-_].*|$)|computer-use-|grok-)/i

// Add one cache breakpoint to a wire message in place. A non-empty string body
// becomes a single text part carrying it; an array body takes it on its last
// text part with non-empty text. Returns whether anything was marked — an
// empty string or an array with no non-empty text (an image-only turn) marks
// nothing, so the caller keeps looking.
function markCacheBreakpoint(message) {
  const content = message.content
  if (typeof content === 'string') {
    if (content.length === 0) return false
    message.content = [{ type: 'text', text: content, cache_control: CACHE_CONTROL }]
    return true
  }
  for (let i = content.length - 1; i >= 0; i--) {
    const part = content[i]
    if (part.type === 'text' && part.text.length > 0) {
      content[i] = { ...part, cache_control: CACHE_CONTROL }
      return true
    }
  }
  return false
}

// Mark the last tool definition (when present), the first system message, and
// the last user / assistant / tool message. Mutates `messages` and `tools`.
function markClaudeCache(messages, tools) {
  if (Array.isArray(tools) && tools.length > 0) {
    const last = tools.length - 1
    tools[last] = { ...tools[last], cache_control: CACHE_CONTROL }
  }
  const system = messages.find((message) => message.role === 'system')
  if (system !== undefined) markCacheBreakpoint(system)
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.role !== 'user' && message.role !== 'assistant' && message.role !== 'tool') continue
    if (markCacheBreakpoint(message)) break
  }
}

// DSH appends synthetic role:"user" messages (runtime-context, skill-catalog,
// time-context, etc., wrapped in <system-reminder>...</system-reminder>) after
// the real human message, and also invokes auxiliary calls like session-title
// generation on the active model. Image models must ignore synthetic harness
// reminders and handle title generation locally instead of generating images.
const SYSTEM_REMINDER_BLOCK = /^\s*<system-reminder>[\s\S]*<\/system-reminder>\s*$/i
const INLINE_SYSTEM_REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/gi

function stripReminderBlocks(blocks) {
  return (blocks ?? []).filter((b) => !(b.type === 'text' && SYSTEM_REMINDER_BLOCK.test(String(b.text ?? ''))))
}

function cleanHumanText(blocks) {
  return stripReminderBlocks(blocks)
    .filter((b) => b.type === 'text')
    .map((b) => String(b.text ?? '').replace(INLINE_SYSTEM_REMINDER, ''))
    .join('')
    .trim()
}

function isSyntheticUserMessage(message) {
  if (!message || message.role !== 'user') return false
  const kind = message.source?.kind
  if (typeof kind === 'string' && kind.length > 0 && kind !== 'user') return true
  const blocks = (message.content ?? []).filter((b) => b.type !== 'tool-result')
  if (blocks.some((b) => b.type === 'image' && b.offloaded !== true)) return false
  const raw = flattenText(blocks).trim()
  return raw.length > 0 && cleanHumanText(blocks).length === 0
}

function isSessionTitleRequest(options) {
  if (options?.purpose === 'session-title') return true
  const msgs = options?.messages ?? []
  if (msgs.length !== 1 || msgs[0]?.role !== 'user') return false
  if (msgs[0]?.source?.kind === 'dsh-session-title-llm') return true
  const text = flattenText(msgs[0].content ?? '')
  return /^\s*(?:Generate|Update) the session title from this JSON /i.test(text)
}

function synthesizeImageSessionTitle(options) {
  const raw = flattenText(options?.messages?.[0]?.content ?? '')
  const nl = raw.indexOf('\n')
  let candidate = ''
  if (nl !== -1) {
    try {
      const payload = JSON.parse(raw.slice(nl + 1).trim())
      const list = Array.isArray(payload)
        ? payload
        : (isRecord(payload) && Array.isArray(payload.messages) ? payload.messages : [])
      const texts = list
        .map((item) => (typeof item?.text === 'string' ? item.text.replace(INLINE_SYSTEM_REMINDER, '').trim() : ''))
        .filter(Boolean)
      if (texts.length > 0) {
        candidate = texts[0]
      } else if (isRecord(payload) && typeof payload.currentTitle === 'string' && !payload.currentTitle.trim().startsWith('![')) {
        candidate = payload.currentTitle.trim()
      }
    } catch {
      // ignore malformed JSON and fall back below
    }
  }
  const clean = candidate
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^["'`“”‘’]+|["'`“”‘’]+$/g, '')
    .trim()
  if (!clean) return '生图对话'
  const chars = Array.from(clean)
  return chars.length > 24 ? chars.slice(0, 24).join('') : clean
}

// Serialize one Harness chat request into the site's /pg/chat/completions body.
// Also returns `sentOpenAiReplays` so request() can self-heal if an upstream
// account rotation rejects encrypted reasoning. When `chatImageModel` is true
// (e.g. gemini-nano-banana-*), DSH's coding-agent system prompt, synthetic
// <system-reminder> messages, and tools are omitted so the multimodal image
// model focuses purely on human turns and reference images.
async function serializeRequest(options, group, images, opts) {
  const openaiReasoningReplay = typeof opts === 'boolean' ? opts : opts?.openaiReasoningReplay === true
  const rejectedOpenAiReplays = typeof opts === 'object' ? opts?.rejectedOpenAiReplays : undefined
  const omitReasoningEffort = typeof opts === 'object' && opts?.omitReasoningEffort === true
  const chatImageModel = typeof opts === 'object' && opts?.chatImageModel === true
  const sentOpenAiReplays = []
  const messages = []
  if (!chatImageModel && options.system !== undefined && options.system.length > 0) {
    messages.push({ role: 'system', content: options.system })
  }
  const target = {
    provider: options.provider,
    model: options.model,
    openaiReasoningReplay,
    rejectedOpenAiReplays,
    sentOpenAiReplays,
  }
  const sourceMessages = chatImageModel
    ? (options.messages ?? [])
      .filter((m) => m.role !== 'system' && m.role !== 'developer' && m.role !== 'tool' && !isSyntheticUserMessage(m))
      .map((m) => {
        if (m.role === 'user') {
          const cleaned = stripReminderBlocks((m.content ?? []).filter((b) => b.type !== 'tool-result'))
            .map((b) => (b.type === 'text' ? { ...b, text: String(b.text ?? '').replace(INLINE_SYSTEM_REMINDER, '') } : b))
            .filter((b) => b.type !== 'text' || b.text.trim().length > 0)
          return { ...m, content: cleaned }
        }
        if (m.role === 'assistant') {
          const textOnly = (m.content ?? []).filter((b) => b.type === 'text')
          return { ...m, content: textOnly }
        }
        return m
      })
      .filter((m) => (m.content ?? []).length > 0)
    : options.messages
  messages.push(...await serializeMessages(sourceMessages, images, target))

  const tools = chatImageModel
    ? undefined
    : options.tools?.map((tool) => ({
      type: 'function',
      function: { name: tool.name, description: tool.description, parameters: tool.parameters },
    }))
  // Claude routes get cache breakpoints; every other model's body is unchanged.
  if (!chatImageModel && /claude/i.test(options.model)) markClaudeCache(messages, tools)

  return {
    body: {
      model: options.model,
      group,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      ...(tools !== undefined && tools.length > 0 ? { tools } : {}),
      ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...(options.maxTokens === undefined ? {} : { max_tokens: options.maxTokens }),
      ...(options.stop !== undefined ? { stop: options.stop } : {}),
      // Sent only when the user picked a level (and not stripped by fallback).
      ...(!chatImageModel && !omitReasoningEffort && options.reasoningEffort !== undefined
        ? { reasoning_effort: options.reasoningEffort }
        : {}),
      // The session id as the upstream's prompt cache key for OpenAI/Codex/Grok
      // families — the site passes it through to Responses/Codex upstreams.
      // Clamped to 64 code points, matching pi-ai's clampOpenAIPromptCacheKey.
      // It is an opaque id, never conversation text.
      ...(!chatImageModel && PROMPT_CACHE_KEY_MODEL.test(options.model) && options.sessionId !== undefined
        ? { prompt_cache_key: Array.from(String(options.sessionId)).slice(0, 64).join('') }
        : {}),
    },
    sentOpenAiReplays,
  }
}

// Reasoning ladder the site accepts (relaykit ParseEffort): none … max. Every
// route declares the same set because the model behind a group is chosen
// server-side; the site maps or ignores a level per upstream model.
const REASONING_EFFORTS = [
  { id: 'minimal', name: 'Minimal' },
  { id: 'low', name: 'Low' },
  { id: 'medium', name: 'Medium' },
  { id: 'high', name: 'High' },
  { id: 'xhigh', name: 'Xhigh' },
  { id: 'max', name: 'Max' },
]
// No defaultEffort: an unpicked level sends no field, so the upstream uses its
// own default instead of being forced to one rung of the ladder. Every list and
// resolve site spreads this same ladder, so the picker agrees with the call.

// ---------------------------------------------------------------------------
// SSE — minimal self-contained parser over the response body. Yields each
// `data:` payload; returns after yielding the `[DONE]` sentinel, throws
// STREAM_CLOSED if the body ends without it (truncation must not look like
// success). `facts` are the response's provider facts (its request id), which
// every failure of that response carries.
// ---------------------------------------------------------------------------

async function* parseSse(stream, onComment, facts) {
  const reader = stream.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const drainEvent = function* (raw) {
    const dataLines = []
    for (const line of raw.split('\n')) {
      if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
      else if (line.startsWith(':') && onComment !== undefined) onComment(line.slice(1).trim())
    }
    if (dataLines.length === 0) return
    yield dataLines.join('\n')
  }
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, '\n')
      if (buffer.startsWith('﻿')) buffer = buffer.slice(1)
      let idx
      while ((idx = buffer.indexOf('\n\n')) !== -1) {
        const raw = buffer.slice(0, idx)
        buffer = buffer.slice(idx + 2)
        for (const data of drainEvent(raw)) {
          yield data
          if (data === DONE) return
        }
      }
    }
    // EOF: flush any trailing unterminated event — some providers close the
    // body right after `data: [DONE]\n` without the final blank line.
    buffer += decoder.decode().replace(/\r\n/g, '\n')
    for (const data of drainEvent(buffer)) {
      yield data
      if (data === DONE) return
    }
    throw new LlmError('pixel-api: SSE stream ended without [DONE]', 'TRANSPORT', facts)
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // The lock is already released when the reader was cancelled mid-flight.
    }
  }
}

// ---------------------------------------------------------------------------
// Chunk translation — wire deltas to DSH StreamChunks, keeping block ordering.
// ---------------------------------------------------------------------------

// Provider refusal code. Harness 0.2.2-rc.4 registered CONTENT_REFUSED for
// content-safety stops (its DeepSeek adapter's `refusal`); earlier runtimes
// carry the same string as an ordinary provider code.
const CONTENT_REFUSED_CODE = 'CONTENT_REFUSED'
// OpenAI / gateway error codes that represent a content-policy or moderation
// refusal (new-api-main pkg/errpresent + relaykit/types/error.go).
const REFUSAL_ERROR_CODES = new Set([
  'content_policy_violation',
  'content_filter',
  'invalid_prompt',
  'cyber_policy',
  'prompt_blocked',
  'sensitive_words_detected',
  'request_rejected',
  'response_rejected',
  'violation_fee.grok.csam',
])
// Sentinel finish: the stream is ended as a CONTENT_REFUSED failure at [DONE].
const REFUSED = Symbol('pixel-api refused')

function mapFinishReason(reason, facts) {
  switch (reason) {
    case 'stop':
      return { kind: 'stop' }
    case 'length':
      return { kind: 'max-tokens' }
    case 'tool_calls':
      return { kind: 'tool-calls' }
    case 'content_filter':
      return REFUSED
    default:
      return { kind: 'error', failure: { message: `unknown finish_reason "${reason}"`, code: 'UNKNOWN_FINISH_REASON', ...facts } }
  }
}

// Wire usage → Harness TokenUsage. The site answers OpenAI-shaped usage for
// every upstream: prompt_tokens counts the whole prompt INCLUDING cache reads
// and writes, and prompt_tokens_details splits the cache out — cached_tokens
// for reads; cache_write_tokens / cached_creation_tokens /
// cache_creation_input_tokens for writes (one count under several names, so
// the largest wins). DeepSeek-type channels may carry prompt_cache_hit_tokens
// instead. usage_semantic 'anthropic' marks a prompt_tokens that already
// excludes the cache.
// The Harness wants disjoint buckets — inputTokens is the uncached remainder —
// whose sum equals totalTokens - outputTokens; turn usage that breaks that
// identity is discarded, so the split is clamped to the prompt and an
// inconsistent provider total is left for the runtime to derive.
function mapUsage(usage) {
  const count = (value) => (Number.isSafeInteger(value) && value > 0 ? value : 0)
  const details = usage.prompt_tokens_details ?? {}
  const output = count(usage.completion_tokens)
  let read = count(details.cached_tokens) || count(usage.prompt_cache_hit_tokens)
  let write = Math.max(
    count(details.cache_write_tokens),
    count(details.cached_creation_tokens),
    count(details.cache_creation_input_tokens),
  )
  const reported = count(usage.prompt_tokens)
  const prompt = usage.usage_semantic === 'anthropic' ? reported + read + write : reported
  read = Math.min(read, prompt)
  write = Math.min(write, prompt - read)
  const total = count(usage.total_tokens)
  // completion_tokens already counts the reasoning (the site adds Gemini's
  // thoughts in, maps Claude thinking_tokens into reasoning_tokens, and
  // OpenAI's output includes it), and the Harness reads reasoningTokens as
  // that part of outputTokens, dropping a usage whose reasoning exceeds its
  // output. The site sends 0 when an upstream does not break reasoning out,
  // so only a positive count that fits is kept.
  const reasoning = count(usage.completion_tokens_details?.reasoning_tokens)
  return {
    inputTokens: prompt - read - write,
    outputTokens: output,
    ...(total === prompt + output ? { totalTokens: total } : {}),
    cacheReadTokens: read,
    cacheWriteTokens: write,
    ...(reasoning > 0 && reasoning <= output ? { reasoningTokens: reasoning } : {}),
  }
}

// `facts` are the response's provider facts (its request id), which every
// failure of that response carries.
async function* translate(payloads, facts) {
  let nextIndex = 0
  let reasoningBlock
  let textBlock
  const toolBlocks = new Map()
  const order = []
  let pendingFinish
  let pendingUsage
  // Turn-level replay data of this response (Replay above); thought
  // signatures sit on their tool blocks.
  let openaiReplay
  let geminiReplay
  // Rewrites inline `![alt](data:image/...;base64,...)` (e.g. from Gemini
  // multimodal image models) into saved local file paths that DSH renders.
  const inlineImages = createInlineImageRewriter()

  const open = (kind) => {
    const block = { index: nextIndex++, kind, text: '' }
    order.push(block)
    return block
  }
  const emitText = function* (chunk) {
    if (!chunk) return
    if (!textBlock) {
      textBlock = open('text')
      yield { type: 'block-start', index: textBlock.index, blockType: 'text' }
    }
    textBlock.text += chunk
    yield { type: 'text-delta', index: textBlock.index, text: chunk }
  }
  const closeBlock = (block) => (block.kind === 'tool-call'
    ? {
      type: 'tool-call',
      id: ToolCallId(block.callId ?? ''),
      name: block.name ?? '',
      arguments: block.text.trim() === '' ? '{}' : block.text,
    }
    : { type: block.kind, text: block.text })
  // Ahead of any terminal outcome, a failure included: flush buffered text,
  // end the open blocks and report the usage, so streamed output and billed
  // usage are kept.
  const settle = function* () {
    yield* emitText(inlineImages.flush())
    for (const block of order) {
      yield { type: 'block-end', index: block.index, block: closeBlock(block) }
    }
    if (pendingUsage) yield { type: 'usage', usage: pendingUsage }
  }
  // Built from the blocks exactly as they were closed, so the digest matches
  // the turn DSH stores from them.
  const replayOf = () => {
    const blocks = order.map(closeBlock)
    const signatures = Object.fromEntries(order.flatMap((block, position) =>
      (block.signature === undefined ? [] : [[blocks[position].id, block.signature]])))
    return replayEnvelope(blocks, { openai: openaiReplay, gemini: geminiReplay, signatures })
  }

  for await (const payload of payloads) {
    if (payload === DONE) {
      yield* settle()
      // A content-filter stop is a refusal, not a completed answer: report the
      // billed usage above, then fail the attempt the way the Harness's own
      // DeepSeek adapter fails a `refusal` stop.
      if (pendingFinish === REFUSED) {
        throw new LlmError(
          'pixel-api: the upstream model refused to answer under its content policy (finish_reason content_filter)',
          CONTENT_REFUSED_CODE,
          facts,
        )
      }
      const pending = pendingFinish ?? { kind: 'stop' }
      const reason = pending.kind === 'stop' && order.length === 0
        ? { kind: 'error', failure: { message: 'model returned a completed response with no content', code: EMPTY_RESPONSE_CODE, ...facts } }
        : pending
      // Only a response that finished is kept for replay.
      const replayState = reason.kind === 'error' ? undefined : replayOf()
      yield { type: 'finish', reason, ...(replayState === undefined ? {} : { replayState }) }
      return
    }

    let chunk
    try {
      chunk = JSON.parse(payload)
    } catch {
      throw new LlmError(`pixel-api: malformed SSE payload: ${payload.slice(0, 120)}`, 'MALFORMED_RESPONSE', facts)
    }

    // The site ends a stream that failed after the response began with an
    // `error` frame (an OpenAI error object, or a bare message string), with
    // or without [DONE] after it. That frame is the attempt's outcome,
    // classified like the HTTP error it stands for — not a truncated stream,
    // an empty answer, or, after some text, a finished one. Only an object or
    // a non-empty string counts: a falsy `error` field reports nothing.
    if ((typeof chunk.error === 'object' && chunk.error !== null)
      || (typeof chunk.error === 'string' && chunk.error.length > 0)) {
      yield* settle()
      const error = typeof chunk.error === 'string' ? { message: chunk.error } : chunk.error
      const message = typeof error.message === 'string' && error.message.length > 0
        ? error.message
        : 'pixel-api: the site reported a stream error'
      throw new LlmError(message, providerErrorCode(undefined, error), facts)
    }

    for (const choice of chunk.choices ?? []) {
      const delta = choice.delta

      // GPT's encrypted reasoning comes in a chunk of its own, the Gemini
      // token with the finish reason; either is taken wherever it appears.
      const openaiToken = delta?.extra_content?.openai?.new_api_openai_replay
      if (isNonEmptyString(openaiToken)) openaiReplay = openaiToken
      const geminiToken = delta?.extra_content?.google?.new_api_gemini_replay
      if (isNonEmptyString(geminiToken)) geminiReplay = geminiToken

      const reasoning = delta?.reasoning_content
      if (typeof reasoning === 'string' && reasoning.length > 0) {
        if (!reasoningBlock) {
          reasoningBlock = open('reasoning')
          yield { type: 'block-start', index: reasoningBlock.index, blockType: 'reasoning' }
        }
        reasoningBlock.text += reasoning
        yield { type: 'reasoning-delta', index: reasoningBlock.index, text: reasoning }
      }

      const content = delta?.content
      if (typeof content === 'string' && content.length > 0) {
        yield* emitText(inlineImages.push(content))
      }

      for (const call of delta?.tool_calls ?? []) {
        let block = toolBlocks.get(call.index)
        if (!block) {
          block = open('tool-call')
          toolBlocks.set(call.index, block)
          yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
        }
        if (call.id !== undefined) block.callId = call.id
        if (call.function?.name !== undefined) block.name = call.function.name
        const signature = call.extra_content?.google?.thought_signature
        if (isNonEmptyString(signature)) block.signature = signature
        const fragment = call.function?.arguments ?? ''
        block.text += fragment
        yield {
          type: 'tool-call-delta',
          index: block.index,
          id: ToolCallId(block.callId ?? ''),
          ...(block.name !== undefined ? { name: block.name } : {}),
          argumentsDelta: fragment,
        }
      }

      if (typeof choice.finish_reason === 'string') pendingFinish = mapFinishReason(choice.finish_reason, facts)
    }

    if (chunk.usage) pendingUsage = mapUsage(chunk.usage)
  }

  throw new LlmError('pixel-api: SSE payload stream ended without [DONE]', 'TRANSPORT', facts)
}

// ---------------------------------------------------------------------------
// Provider error mapping: one classification for HTTP errors and stream error
// frames, in the Harness's own codes, so its retry policy repeats only what a
// repeat can fix (EMPTY_RESPONSE, RATE_LIMIT, SERVER, TIMEOUT, TRANSPORT).
// ---------------------------------------------------------------------------

// The group's ratio or the model's price went up; not retried: every attempt fails until the user confirms it on the site.
const PRICE_CONFIRMATION_REQUIRED_CODE = 'PRICE_CONFIRMATION_REQUIRED'
// The upstream blocked this conversation; not retried: the same session fails every time, only a new one gets through.
const SESSION_BLOCKED_CODE = 'SESSION_BLOCKED'
// Encrypted reasoning / session continuation state rejected by upstream (e.g.
// request routed to a different upstream account); not retried: user should
// start a new session or disable GPT encrypted-reasoning passback.
const INVALID_ENCRYPTED_CONTENT_CODE = 'INVALID_ENCRYPTED_CONTENT'
// The site denies this account the group (blocked, outside its open hours,
// token price/ratio cap exceeded …); not retried: a repeat is denied the same way.
const ACCESS_DENIED_CODE = 'ACCESS_DENIED'
// The requested model is not configured / not served on this group (404);
// matches DSH 0.3 LLM_FAILURE_CODES.UNKNOWN_MODEL and is never retried.
const UNKNOWN_MODEL_CODE = 'UNKNOWN_MODEL'
// Site codes that decide the class whatever the status: a member limit answers
// 429, yet no wait short of its reset lifts it.
const QUOTA_ERROR_CODES = new Set(['insufficient_user_quota', 'pre_consume_token_quota_failed', 'room_member_limit_exceeded'])
const PRICE_CHANGED_ERROR_CODES = new Set(['group_ratio_changed', 'model_price_changed'])
const INVALID_ENCRYPTED_CONTENT_CODES = new Set([
  'invalid_encrypted_content',
  'codex_session_failover_context_required',
  'session_cannot_continue',
  'codex_session_identity_conflict',
])
const ACCESS_DENIED_ERROR_CODES = new Set([
  'access_denied',
  'token_ratio_cap_exceeded',
  'token_price_cap_exceeded',
])
const RETRYABLE_GATEWAY_SERVER_CODES = new Set([
  'moderation_unavailable',
  'moderation_invalid_result',
  'request_plugin_failed',
  'model_not_available',
])
const UNSUPPORTED_CONTENT_ERROR_CODES = new Set(['moderation_unsupported_input'])
const INVALID_REQUEST_ERROR_CODES = new Set(['moderation_input_limit_exceeded'])

// `status` is undefined for a stream error frame (that response was a 200).
function providerErrorCode(status, error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  const key = code.toLowerCase()
  if (QUOTA_ERROR_CODES.has(key)) return QUOTA_EXCEEDED_CODE
  if (PRICE_CHANGED_ERROR_CODES.has(key)) return PRICE_CONFIRMATION_REQUIRED_CODE
  if (key === 'session_blocked') return SESSION_BLOCKED_CODE
  if (INVALID_ENCRYPTED_CONTENT_CODES.has(key)) return INVALID_ENCRYPTED_CONTENT_CODE
  if (ACCESS_DENIED_ERROR_CODES.has(key)) return ACCESS_DENIED_CODE
  if (UNSUPPORTED_CONTENT_ERROR_CODES.has(key)) return 'UNSUPPORTED_CONTENT'
  if (INVALID_REQUEST_ERROR_CODES.has(key)) return 'INVALID_REQUEST'
  if (RETRYABLE_GATEWAY_SERVER_CODES.has(key)) return 'SERVER'
  if (key === 'model_not_found') {
    // new-api returns 503 when a model is configured but its channel pool is
    // temporarily exhausted (retryable) and 404 when the model is unconfigured.
    return status === 503 || error?.type === 'server_error' ? 'SERVER' : UNKNOWN_MODEL_CODE
  }
  // Classify on code, type and message together, as the runtime's classifiers
  // expect. The site tags a context overflow with code context_length_exceeded
  // but may pass the upstream's own wording through as the message (Claude
  // "prompt is too long: …", Gemini "The input token count …"), which a
  // message-only check misses — and overflow recovery keys on this code.
  const detail = [code, error?.type, error?.message]
    .filter((part) => typeof part === 'string' && part.length > 0)
    .join(' ')
  if (isQuotaExceededError(detail)) return QUOTA_EXCEEDED_CODE
  if (isContextWindowExceededError(detail)) return CONTEXT_WINDOW_EXCEEDED_CODE
  if (REFUSAL_ERROR_CODES.has(key)) return CONTENT_REFUSED_CODE
  if (status === undefined) {
    // The frame's type is all that tells a passing failure from a request the
    // site would refuse again.
    if (error?.type === 'rate_limit_error') return 'RATE_LIMIT'
    if (error?.type === 'invalid_request_error') return 'INVALID_REQUEST'
    return 'SERVER'
  }
  if (status === 401) return 'AUTH'
  // The chat surface blanks an AUTH failure's text, so only a dead login may
  // claim it; any other 403 is the site refusing this account something.
  if (status === 403) return ACCESS_DENIED_CODE
  if (status === 429) return 'RATE_LIMIT'
  if (status >= 500) return 'SERVER'
  return 'INVALID_REQUEST'
}

// Whether a 400/422 error explicitly rejects `reasoning_effort` so request()
// can strip it and retry transparently on non-reasoning models.
function isUnsupportedReasoningEffortError(status, error) {
  if (status !== 400 && status !== 422) return false
  const text = [error?.code, error?.param, error?.message]
    .filter((part) => typeof part === 'string' && part.length > 0)
    .join(' ')
  if (!/\breasoning_effort\b|\breasoning\.effort\b/i.test(text)) return false
  return /\b(?:unsupported|unknown|unrecognized|not\s+supported|does\s+not\s+support|invalid\s+(?:parameter|field|argument)|extra_forbidden|not\s+allowed)\b/i.test(text)
}

function priceConfirmationMessage(message) {
  return message.includes('设置 → PIXEL API')
    ? message
    : `${message}（请前往 设置 → PIXEL API 一键确认后重试）`
}

// Safe HTTP header value for `x-deepseek-harness-session-id` (recognized by
// new-api-main relay/channel/api_request.go for upstream session affinity
// across every model family, not only GPT/Grok prompt_cache_key).
function sessionAffinityHeaders(sessionId) {
  if (sessionId === undefined || sessionId === null) return {}
  const clean = String(sessionId).replace(/[\r\n\u0000-\u001f\u007f]+/g, '').trim()
  if (!clean) return {}
  return { 'x-deepseek-harness-session-id': Array.from(clean).slice(0, 128).join('') }
}

// A Retry-After header as the delay the site asks for: delay-seconds, or an
// HTTP date still ahead. Anything else asks for nothing, leaving the
// Harness's own backoff in charge.
function retryAfterMs(header) {
  if (header === null) return undefined
  const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now()
  return Number.isFinite(ms) && ms > 0 ? ms : undefined
}

// ---------------------------------------------------------------------------
// Adapter.
// ---------------------------------------------------------------------------

function buildModelListEntry(provider, id, catalog) {
  const imageMode = inferModelImageMode(id, catalog)
  return {
    provider,
    id,
    name: id,
    inputModalities: ['text', 'image'],
    ...(imageMode === null ? { reasoning: { efforts: REASONING_EFFORTS.map((effort) => ({ ...effort })) } } : {}),
    ...(catalog?.meta?.has(id) ? { description: catalog.meta.get(id) } : {}),
  }
}

function extractImagePromptAndRefs(messages) {
  const list = messages ?? []
  // Collect real human user messages belonging to the latest turn (skipping DSH's
  // trailing synthetic <system-reminder> user messages: runtime-context,
  // skill-catalog, time-context, etc.).
  const turnUsers = []
  for (let i = list.length - 1; i >= 0; i--) {
    const msg = list[i]
    if (!msg) continue
    if (msg.role === 'assistant') {
      if (turnUsers.length > 0) break
      continue
    }
    if (msg.role !== 'user' || isSyntheticUserMessage(msg)) continue
    const blocks = (msg.content ?? []).filter((b) => b.type !== 'tool-result')
    const text = cleanHumanText(blocks)
    const images = blocks.filter((b) => b.type === 'image' && b.offloaded !== true)
    if (text.length === 0 && images.length === 0) continue
    turnUsers.unshift({ text, images })
  }
  if (turnUsers.length === 0) return { prompt: '', imageBlocks: [] }
  const prompt = turnUsers.map((u) => u.text).filter(Boolean).join('\n').trim()
  const imageBlocks = turnUsers.flatMap((u) => u.images)
  return { prompt, imageBlocks }
}

class PixelAdapter extends LlmAdapter {
  constructor(deps) {
    super()
    this.deps = deps
  }

  providerInfo(provider) {
    const route = this.deps.routes().get(provider)
    return { id: provider, name: route?.name ?? provider }
  }

  // Harness 0.3.0 queries this synchronously for token-meter / image-offload
  // projection; matches the exact target passed to readImageRequest().
  imageRequestTarget(_provider, _model, image) {
    return imageTarget(image)
  }

  async listModels(provider) {
    const route = this.deps.routes().get(provider)
    if (!route) return []
    // Account rooms (kind "account") narrow the provider registry through
    // their AllowedModels whitelist, which /api/pricing does not apply — the
    // authoritative list must be fetched per group. These fetches serialize
    // through deps.groupQueue so a catalog sweep stays under ~4 in-flight.
    if (route.account) return this.deps.groupModels(route.group, provider).catch(() => [])
    const catalog = this.deps.catalog()
    if (catalog) {
      const ids = sortModelIds(catalog.byGroup.get(route.group) ?? [], catalog.modelRank)
      return ids.map((id) => buildModelListEntry(provider, id, catalog))
    }
    return this.deps.fallbackModels(route.group, provider).catch(() => [])
  }

  async resolveModel(provider, model) {
    // The site routes each request to whatever upstream model the group
    // offers; vision-capable and image-editing models accept image parts.
    // Declaring image input keeps the composer's attach button usable.
    const imageMode = inferModelImageMode(model, this.deps.catalog())
    return {
      provider,
      id: model,
      name: model,
      inputModalities: ['text', 'image'],
      ...(imageMode === null ? { reasoning: { efforts: REASONING_EFFORTS.map((effort) => ({ ...effort })) } } : {}),
      // new-api-main supports mid-conversation system/developer updates across
      // Claude, Gemini, OpenAI Responses and DeepSeek without mutating the
      // leading system prompt, preserving prompt-cache prefixes.
      systemPromptUpdate: 'in-history',
      // compaction-basic prices switches and step pressure against this
      // capacity. No defaultMaxTokens: the runtime would materialize it as
      // max_tokens on every request, and the site leaves the cap upstream.
      context: { contextWindow: this.deps.contextWindow(model) },
    }
  }

  // Harness 0.3.0 calls prepareCall so model metadata and stream dispatch bind
  // to one consistent settings snapshot even if volatile edits land in between.
  async prepareCall(provider, model, signal) {
    signal?.throwIfAborted()
    const route = this.deps.routes().get(provider)
    const openaiReasoningReplay = this.deps.openaiReasoningReplay()
    const resolved = await this.resolveModel(provider, model)
    return {
      model: resolved,
      stream: (options) => this.streamWithSnapshot(options, { route, openaiReasoningReplay }),
    }
  }

  async *stream(options) {
    yield* this.streamWithSnapshot(options, undefined)
  }

  async *streamWithSnapshot(options, snapshot) {
    const route = snapshot?.route ?? this.deps.routes().get(options.provider)
    if (!route) {
      throw new LlmError(`pixel-api: provider "${options.provider}" is not routed`, 'NO_ADAPTER')
    }
    const openaiReasoningReplay = snapshot !== undefined
      ? snapshot.openaiReasoningReplay
      : this.deps.openaiReasoningReplay()
    const consumer = new AbortController()
    const upstream = options.signal === undefined
      ? consumer.signal
      : AbortSignal.any([options.signal, consumer.signal])
    using watchdog = idleWatchdog(upstream, STREAM_IDLE_TIMEOUT_MS, STREAM_IDLE_TIMEOUT_CODE)
    const iterator = this.request(
      options,
      route.group,
      watchdog.signal,
      () => watchdog.pulse(),
      openaiReasoningReplay,
    )[Symbol.asyncIterator]()
    let exhausted = false
    try {
      while (true) {
        const result = await watchdog.next(iterator)
        if (result.done) {
          exhausted = true
          return
        }
        yield result.value
      }
    } catch (error) {
      if (timeoutOf(watchdog.signal, STREAM_IDLE_TIMEOUT_CODE) !== undefined) {
        throw new LlmError('pixel-api: stream idle timeout', 'TIMEOUT', { cause: error })
      }
      if (options.signal?.aborted) {
        throw new LlmError('pixel-api: request aborted by caller', 'ABORTED', { cause: error })
      }
      if (error instanceof LlmError) throw error
      throw new LlmError(`pixel-api: stream to ${SITE} failed`, 'TRANSPORT', { cause: error })
    } finally {
      consumer.abort('pixel-api stream consumer stopped')
      if (!exhausted && iterator.return !== undefined) {
        try {
          await iterator.return()
        } catch {
          // The consumer controller already owns termination.
        }
      }
    }
  }

  async *requestImageGeneration(options, group, signal, onPulse) {
    const imageReader = this.deps.images()
    const sessionHeaders = sessionAffinityHeaders(options.sessionId)
    const { prompt, imageBlocks } = extractImagePromptAndRefs(options.messages)
    if (!prompt) {
      throw new LlmError('请输入生图提示词（例如：画一只在草地上晒太阳的兔子）', 'INVALID_REQUEST')
    }
    const isEdit = imageBlocks.length > 0
    const refImages = []
    if (isEdit) {
      for (let i = 0; i < imageBlocks.length; i++) {
        const version = await imageReader.read(imageBlocks[i].attachment)
        const buf = Buffer.from(version.data)
        const mediaType = version.mediaType || 'image/png'
        const ext = detectImageExt(buf, mediaType)
        refImages.push({ buf, mediaType, filename: `reference-${i + 1}.${ext}` })
      }
    }

    const endpoint = isEdit ? '/pg/images/edits' : '/pg/images/generations'
    const jsonPayload = isEdit ? null : JSON.stringify({ model: options.model, prompt, n: 1 })
    const buildEditForm = () => {
      const form = new FormData()
      form.append('model', options.model)
      form.append('prompt', prompt)
      form.append('n', '1')
      const field = refImages.length > 1 ? 'image[]' : 'image'
      for (const ref of refImages) {
        form.append(field, new Blob([ref.buf], { type: ref.mediaType }), ref.filename)
      }
      return form
    }

    let response
    for (let attempt = 0; attempt < 2; attempt++) {
      const token = await this.deps.ensureAccess()
      try {
        response = await siteFetch(`${SITE}${endpoint}`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'new-api-group': group,
            accept: 'application/json',
            ...(isEdit ? {} : { 'content-type': 'application/json' }),
            ...sessionHeaders,
            ...attributionHeaders(),
          },
          body: isEdit ? buildEditForm() : jsonPayload,
          signal,
        })
      } catch (error) {
        if (signal.aborted) throw error
        throw new LlmError(`pixel-api: image request to ${SITE} failed`, 'TRANSPORT', { cause: error })
      }
      if (response.status === 401 && attempt === 0) {
        await this.deps.invalidateAccess(token)
        continue
      }
      break
    }

    const requestId = response.headers.get('x-oneapi-request-id')
    const facts = requestId ? { requestId } : {}
    if (!response.ok) {
      let message = `pixel-api: site error (HTTP ${response.status})`
      let providerError
      try {
        const parsed = await response.json()
        providerError = parsed?.error ?? parsed
        if (providerError?.message) message = providerError.message
        else if (parsed?.message) message = parsed.message
      } catch {
        // ignore non-JSON error body
      }
      if (response.status === 404 && !providerError) {
        throw new LlmError(
          `主站尚未开启免 Key 生图接口（${endpoint}），请等待主站升级后再试`,
          'INVALID_REQUEST',
          { status: 404, ...facts },
        )
      }
      const code = providerErrorCode(response.status, providerError)
      if (code === PRICE_CONFIRMATION_REQUIRED_CODE) {
        this.deps.onPriceConfirmationRequired?.()
        message = priceConfirmationMessage(message)
      }
      const delay = retryAfterMs(response.headers.get('retry-after'))
      throw new LlmError(message, code, {
        status: response.status,
        ...(delay === undefined ? {} : { providerRetryAfterMs: delay }),
        ...facts,
      })
    }

    let parsed
    try {
      parsed = await response.json()
    } catch (error) {
      throw new LlmError('pixel-api: malformed image response JSON', 'MALFORMED_RESPONSE', { cause: error, ...facts })
    }
    if (isRecord(parsed?.error) && isNonEmptyString(parsed.error.message)) {
      throw new LlmError(parsed.error.message, providerErrorCode(undefined, parsed.error), facts)
    }

    const items = Array.isArray(parsed?.data)
      ? parsed.data
      : isRecord(parsed?.data)
        ? [parsed.data]
        : []
    const rendered = []
    let saveError = null
    for (const item of items) {
      const alt = isNonEmptyString(item?.revised_prompt) ? item.revised_prompt : prompt
      if (isNonEmptyString(item?.b64_json)) {
        const buf = decodeBase64ToBuffer(item.b64_json)
        if (!buf) continue
        try {
          const savedPath = saveGeneratedImage(buf, item.mime_type || item.output_format || parsed?.output_format)
          rendered.push(formatGeneratedImageMarkdown(savedPath, alt))
        } catch (error) {
          saveError = error
          trace('generated image save FAILED', String(error?.message ?? error).slice(0, 200))
        }
      } else if (isNonEmptyString(item?.url)) {
        if (/^data:image\//i.test(item.url)) {
          try {
            const savedPath = saveDataImageUrl(item.url)
            if (savedPath) rendered.push(formatGeneratedImageMarkdown(savedPath, alt))
          } catch (error) {
            saveError = error
            trace('generated data-url image save FAILED', String(error?.message ?? error).slice(0, 200))
          }
        } else if (/^https?:\/\//i.test(item.url)) {
          onPulse?.()
          const savedPath = await downloadAndSaveImageUrl(item.url, signal)
          rendered.push(savedPath
            ? formatGeneratedImageMarkdown(savedPath, alt)
            : `![${sanitizeImageAlt(alt)}](${escapeMarkdownUrl(item.url)})`)
        }
      }
    }
    if (rendered.length === 0) {
      if (saveError) {
        throw new LlmError(
          `图片已生成，但保存到本地失败：${describeFailure(saveError)}`,
          'IMAGE_SAVE_FAILED',
          { cause: saveError, ...facts },
        )
      }
      throw new LlmError('生图接口未返回有效图片数据', 'MALFORMED_RESPONSE', facts)
    }

    const markdown = rendered.join('\n\n')
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: markdown }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: markdown } }
    const usage = mapImageUsage(parsed?.usage)
    if (usage !== undefined) yield { type: 'usage', usage }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }

  async *request(options, group, signal, onComment, openaiReasoningReplay) {
    const imageMode = inferModelImageMode(options.model, this.deps.catalog())
    if (imageMode !== null && isSessionTitleRequest(options)) {
      const title = synthesizeImageSessionTitle(options)
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: title }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: title } }
      yield { type: 'finish', reason: { kind: 'stop' } }
      return
    }
    if (imageMode === 'image-gen') {
      if (typeof options.purpose === 'string' && options.purpose.length > 0) {
        throw new LlmError(
          `当前选中的生图模型不支持后台文本任务（${options.purpose}），请切换到对话模型后再试`,
          'UNSUPPORTED_CONTENT',
        )
      }
      yield* this.requestImageGeneration(options, group, signal, onComment)
      return
    }
    const imageReader = this.deps.images()
    const sessionHeaders = sessionAffinityHeaders(options.sessionId)
    let allowReplay = openaiReasoningReplay
    let omitReasoningEffort = false

    for (let pass = 0; pass < 3; pass++) {
      const { body, sentOpenAiReplays } = await serializeRequest(options, group, imageReader, {
        openaiReasoningReplay: allowReplay,
        rejectedOpenAiReplays: this.deps.rejectedOpenAiReplays?.(),
        omitReasoningEffort,
        chatImageModel: imageMode === 'chat-image',
      })
      const payload = JSON.stringify(body)
      let response
      // A stale access token answers 401 once: invalidate it, re-resolve the
      // session (refresh or re-login), and retry the identical payload.
      for (let attempt = 0; attempt < 2; attempt++) {
        const token = await this.deps.ensureAccess()
        try {
          response = await siteFetch(`${SITE}/pg/chat/completions`, {
            method: 'POST',
            headers: {
              authorization: `Bearer ${token}`,
              'content-type': 'application/json',
              accept: 'text/event-stream',
              ...sessionHeaders,
              ...attributionHeaders(),
            },
            body: payload,
            signal,
          })
        } catch (error) {
          if (signal.aborted) throw error
          throw new LlmError(`pixel-api: request to ${SITE} failed`, 'TRANSPORT', { cause: error })
        }
        if (response.status === 401 && attempt === 0) {
          await this.deps.invalidateAccess(token)
          continue
        }
        break
      }

      // Every failure of this response names the site's request id, the key to
      // the matching entry in the site's logs.
      const requestId = response.headers.get('x-oneapi-request-id')
      const facts = requestId ? { requestId } : {}
      if (!response.ok) {
        let message = `pixel-api: site error (HTTP ${response.status})`
        let providerError
        try {
          const parsed = await response.json()
          providerError = parsed?.error ?? parsed
          if (providerError?.message) message = providerError.message
          else if (parsed?.message) message = parsed.message
        } catch {
          // Only swallow error-body parsing: the HTTP status still identifies the failure.
        }
        const code = providerErrorCode(response.status, providerError)
        // Self-heal 1: upstream account rotation rejected an old encrypted
        // reasoning envelope — strip it, remember those tokens, and retry once.
        if (code === INVALID_ENCRYPTED_CONTENT_CODE && allowReplay && sentOpenAiReplays.length > 0) {
          trace('invalid_encrypted_content — stripping openai replay and retrying once', {
            model: options.model, count: sentOpenAiReplays.length,
          })
          this.deps.markRejectedOpenAiReplays?.(sentOpenAiReplays)
          allowReplay = false
          continue
        }
        // Self-heal 2: non-reasoning upstream rejected `reasoning_effort` —
        // drop the field and retry once transparently.
        if (!omitReasoningEffort && options.reasoningEffort !== undefined
          && isUnsupportedReasoningEffortError(response.status, providerError)) {
          trace('reasoning_effort unsupported — retrying without it', {
            model: options.model, effort: options.reasoningEffort,
          })
          omitReasoningEffort = true
          continue
        }
        if (code === PRICE_CONFIRMATION_REQUIRED_CODE) {
          this.deps.onPriceConfirmationRequired?.()
          message = priceConfirmationMessage(message)
        }
        const delay = retryAfterMs(response.headers.get('retry-after'))
        throw new LlmError(message, code, {
          status: response.status,
          ...(delay === undefined ? {} : { providerRetryAfterMs: delay }),
          ...facts,
        })
      }
      if (!response.body) {
        throw new LlmError('pixel-api: site returned no response body', 'EMPTY_RESPONSE', facts)
      }
      let yieldedAny = false
      try {
        for await (const chunk of translate(parseSse(response.body, onComment, facts), facts)) {
          yieldedAny = true
          yield chunk
        }
        return
      } catch (error) {
        if (error instanceof LlmError) {
          if (error.code === INVALID_ENCRYPTED_CONTENT_CODE && !yieldedAny && allowReplay && sentOpenAiReplays.length > 0) {
            trace('stream invalid_encrypted_content — stripping openai replay and retrying once', {
              model: options.model, count: sentOpenAiReplays.length,
            })
            this.deps.markRejectedOpenAiReplays?.(sentOpenAiReplays)
            allowReplay = false
            continue
          }
          if (error.code === PRICE_CONFIRMATION_REQUIRED_CODE) {
            this.deps.onPriceConfirmationRequired?.()
            throw new LlmError(priceConfirmationMessage(error.message), error.code, {
              ...error.failure,
              cause: error,
            })
          }
          throw error
        }
        if (signal.aborted) throw error
        throw new LlmError(`pixel-api: stream to ${SITE} failed`, 'TRANSPORT', { cause: error, ...facts })
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Plugin: settings wiring, session lifecycle, route mirroring.
// ---------------------------------------------------------------------------

export function apply(ctx, config) {
  let disposed = false
  // `debug` is volatile, so read it through the live cell rather than the
  // snapshot handed to apply.
  const debugCell = config?.debug
  const debugOn = debugCell && typeof debugCell.get === 'function' ? debugCell.get() : debugCell
  if (debugOn === true) DEBUG_ENABLED = true
  trace('apply start')
  // The pending reconcile retry after a passing site failure (scheduleRetry).
  let retryTimer
  ctx.effect(() => () => {
    disposed = true
    clearTimeout(retryTimer)
    trace('fiber disposed')
  }, 'pixel-api: teardown')

  const state = {
    accessToken: '',
    accessExpiresAt: 0,
    sid: '',
    user: '',
    challenge: null,
    routes: new Map(),
    appliedKey: '',
    catalog: null,
    catalogFailedAt: 0,
    profile: { ...EMPTY_PROFILE },
    profileTriedAt: 0,
    // Last settings-page refresh request (config refreshAt) already served.
    handledRefreshAt: 0,
    // Last settings-page sign-out request (config signOutAt) already served;
    // mirrored into the status so a reload does not replay the revoke.
    statusSignOutAt: 0,
    // Last settings-page 2FA cancel (config cancelChallengeAt) already served;
    // mirrored into the status the same way.
    statusCancelChallengeAt: 0,
    // When the group list + pricing catalog were last refetched from the site.
    lastFullRefreshAt: 0,
    groupModels: new Map(),
    // group key -> timestamp before which a failed lookup is not retried
    groupFailures: new Map(),
    // route id (`pixel/<group>`) -> rich plaza metadata from /api/user/self/groups
    // (kept in memory and served over the local webServer bridge; never written to YAML).
    groupMeta: new Map(),
    // Pending group-ratio and model-price changes awaiting user acknowledgement.
    priceChanges: { groupRatio: [], modelPrice: [], updatedAt: 0, error: '' },
    // Active interactive slider challenges awaiting user drag (challengeId -> { scene, salt, difficulty, expiresAt }).
    pendingChallenges: new Map(),
    // Latest slider challenge surfaced during a credential-driven login (cleared on verify/cancel/login).
    pendingSlider: null,
    // Single-use verified LocalCaptcha tokens ready for the next matching scene call.
    readyCaptchaTokens: new Map(),
    // GPT encrypted-reasoning replay tokens rejected by an upstream account
    // rotation; skipped automatically on later turns so sessions self-heal.
    rejectedOpenAiReplays: new Set(),
  }
  const accessFresh = () =>
    state.accessToken !== '' && state.accessExpiresAt - ACCESS_REFRESH_MARGIN_MS > Date.now()

  const creds = () => ctx.get('credentials')
  const resolveCred = async (ref) => {
    const c = creds()
    if (!c) return undefined
    const hit = await c.resolve(ref)
    const value = hit?.value?.trim()
    return value || undefined
  }
  // A write refuses without a credentials service: a session whose cookie went
  // nowhere would look signed in until its next refresh. Reads and deletes
  // without one find nothing to read or remove.
  const setCred = async (ref, value) => {
    const store = creds()
    if (!store) throw new Error('this profile mounts no credentials service')
    await store.set(ref, value)
  }
  const unsetCred = async (ref) => creds()?.unset(ref)

  // Volatile config cells commit in place; unwrap the shared reference to read.
  const cell = (v) => (v && typeof v === 'object' && typeof v.get === 'function' ? v.get() : v)
  const sectionOf = () => {
    const cfg = config ?? ctx.config ?? {}
    return {
      username: cell(cfg.username) ?? '',
      refreshAt: Number(cell(cfg.refreshAt) ?? 0) || 0,
      signOutAt: Number(cell(cfg.signOutAt) ?? 0) || 0,
      cancelChallengeAt: Number(cell(cfg.cancelChallengeAt) ?? 0) || 0,
      auth: cell(cfg.auth) ?? {},
    }
  }
  // Read per call: the settings page commits these volatile cells in place,
  // so a changed window or replay switch applies to the next request without
  // a fiber restart.
  const contextWindowOf = (model) => {
    const cfg = config ?? ctx.config ?? {}
    return contextWindowFor(model, Number(cell(cfg.contextWindow)), cell(cfg.contextWindows))
  }
  const openaiReasoningReplayOf = () => cell((config ?? ctx.config ?? {}).openaiReasoningReplay) !== false

  // Canonical auth shape: fixed key order so the dedupe compare below is a
  // plain string compare, and nothing unbounded (no group-name list) is
  // persisted into the profile patch.
  const normProfile = (p) => ({
    id: Number(p?.id ?? 0) || 0,
    name: String(p?.name ?? ''),
    group: String(p?.group ?? ''),
    balance: String(p?.balance ?? ''),
    used: String(p?.used ?? ''),
    requests: Number(p?.requests ?? 0) || 0,
    updatedAt: Number(p?.updatedAt ?? 0) || 0,
  })
  const normAuth = (a) => ({
    state: String(a?.state ?? 'none'),
    message: String(a?.message ?? ''),
    user: String(a?.user ?? ''),
    groups: [],
    groupCount: Number(a?.groupCount ?? 0) || 0,
    models: typeof a?.models === 'number' ? a.models : -1,
    signOutAt: Number(a?.signOutAt ?? 0) || 0,
    cancelChallengeAt: Number(a?.cancelChallengeAt ?? 0) || 0,
    profile: normProfile(a?.profile),
  })

  // Work started from apply() (inside a reload) or from loader/volatile-update
  // (inside a settings commit) inherits the HMR service's `executing`
  // AsyncLocalStorage, and anything that opens an HMR transaction — a
  // configEditor edit, a plugin-manager update — then rejects with "HMR
  // transactions cannot be nested". Leave that async context, the same escape
  // HMR uses for its own config watcher; the operation is queued behind the
  // running transaction. Nothing that transaction waits on awaits the result,
  // so it cannot deadlock.
  const outsideHmr = (fn) => {
    const hmrExec = ctx.get('hmr')?.executing
    return hmrExec && typeof hmrExec.exit === 'function' && hmrExec.getStore?.()
      ? hmrExec.exit(fn)
      : fn()
  }

  // Host→config status writes go through the config editor seam: it validates,
  // persists to the profile patch, and commits volatile cells in place.
  // Identical status is never rewritten: each write fires volatile-update →
  // reconcile, so an unconditional write would loop.
  const writeAuth = (patch) => {
    const next = normAuth({
      ...patch,
      signOutAt: Math.max(Number(patch?.signOutAt ?? 0) || 0, state.statusSignOutAt),
      cancelChallengeAt: state.statusCancelChallengeAt,
    })
    if (JSON.stringify(next) === JSON.stringify(normAuth(sectionOf().auth))) {
      trace('writeAuth skip (unchanged)', next.state)
      return
    }
    const editor = ctx.get('configEditor')
    const entry = ctx.fiber?.entry
    if (editor === undefined || entry === undefined) {
      trace('writeAuth NO EDITOR', { editor: editor !== undefined, entry: entry !== undefined })
      ctx.logger.warn('pixel-api: configEditor unavailable — auth status not persisted')
      return
    }
    trace('writeAuth edit', { state: next.state, groupCount: next.groupCount, models: next.models,
      hasBalance: next.profile.balance !== '', profileAt: next.profile.updatedAt })
    outsideHmr(() => editor.edit(entry, (raw) => ({ ...(raw ?? {}), auth: next }))).then(
      () => trace('writeAuth edit ok'),
      (err) => {
        trace('writeAuth edit FAILED', String(err?.message ?? err))
        ctx.logger.warn('pixel-api: status write failed:', err)
      })
  }

  // ---- self-update ------------------------------------------------------
  // The settings page bumps updateCheckAt / updateApplyAt; this fiber serves
  // each newer value once and records it in `update`. Nothing here touches the
  // network unless the user asked for a check.
  const normUpdate = (u) => ({
    state: String(u?.state ?? 'idle'),
    message: String(u?.message ?? ''),
    current: String(u?.current ?? ''),
    latest: String(u?.latest ?? ''),
    target: String(u?.target ?? ''),
    spec: String(u?.spec ?? ''),
    checkedAt: Number(u?.checkedAt ?? 0) || 0,
    servedCheckAt: Number(u?.servedCheckAt ?? 0) || 0,
    servedApplyAt: Number(u?.servedApplyAt ?? 0) || 0,
  })
  const updateSection = () => {
    const cfg = config ?? ctx.config ?? {}
    return {
      status: normUpdate(cell(cfg.update)),
      checkAt: Number(cell(cfg.updateCheckAt) ?? 0) || 0,
      applyAt: Number(cell(cfg.updateApplyAt) ?? 0) || 0,
    }
  }
  // Same seam as writeAuth, but resolves to whether the status was persisted:
  // an update must not start unless its record survives the removal of this
  // copy, because the version that starts next reads it.
  const writeUpdate = (patch) => {
    const current = updateSection().status
    const next = normUpdate({ ...current, ...patch, current: OWN_VERSION })
    if (JSON.stringify(next) === JSON.stringify(current)) return Promise.resolve(true)
    const editor = ctx.get('configEditor')
    const entry = ctx.fiber?.entry
    if (editor === undefined || entry === undefined) return Promise.resolve(false)
    trace('writeUpdate', { state: next.state, latest: next.latest, target: next.target })
    return outsideHmr(() => editor.edit(entry, (raw) => ({ ...(raw ?? {}), update: next }))).then(
      () => true,
      (err) => {
        ctx.logger.warn('pixel-api: update status write failed:', err)
        return false
      })
  }

  const unsupportedReason = (manager, bundle) => {
    if (manager === undefined) return '这个 Harness 没有插件管理服务，请手动更新'
    if (bundle === undefined) return '插件管理里找不到 dsh-pixel-api'
    if (bundle.update === 'registry') return '这份插件是从 npm 安装的，请在 插件 → 已安装 里更新'
    if (typeof bundle.source === 'string' && /^(?:link|file):/i.test(bundle.source)) {
      return '这份插件是从本地目录安装的，请在本地仓库更新代码'
    }
    return '安装来源没有固定到具体提交，请在 插件 页移除后，用 GitHub 地址重新添加'
  }

  const checkForUpdate = async () => {
    const empty = { latest: '', target: '', spec: '' }
    if (!SEMVER.test(OWN_VERSION)) return { ...empty, state: 'error', message: '读不到插件自己的版本号' }
    const manager = ctx.get('pluginManager')
    let bundle
    if (manager !== undefined && typeof manager.listBundles === 'function') {
      try {
        bundle = (await outsideHmr(() => manager.listBundles())).find((item) => item?.name === PACKAGE_NAME)
      } catch (error) {
        trace('update listBundles FAILED', String(error?.message ?? error).slice(0, 200))
      }
    }
    const fromGit = bundle?.update === 'git' && typeof bundle.source === 'string'
    const repository = (fromGit ? repositoryOf(bundle.source) : undefined) ?? CANONICAL_REPOSITORY
    let newest
    try {
      newest = newestRelease(await remoteTagRefs(repository))
    } catch (error) {
      return { ...empty, state: 'error', message: `读取 ${repository} 的版本失败：${describeFailure(error)}` }
    }
    // Up to date — including a build newer than every release tag.
    if (newest === undefined || !newerRelease(newest.version, OWN_VERSION)) {
      return { ...empty, state: 'latest', message: '', latest: OWN_VERSION }
    }
    const spec = fromGit ? retargetGitSpec(bundle.source, newest.commit) : undefined
    if (spec === undefined) {
      return { ...empty, state: 'unsupported', message: unsupportedReason(manager, bundle), latest: newest.version }
    }
    return { state: 'available', message: '', latest: newest.version, target: newest.version, spec }
  }

  const updateFailure = (outcome) => {
    if (outcome?.error !== undefined) return describeFailure(outcome.error)
    const result = outcome?.result
    const reason = result?.error?.diagnostic || result?.error?.code || result?.packageResult?.kind || '未知原因'
    return `${String(reason).slice(0, 200)}${outcome?.restore !== undefined ? '（已恢复原版本）' : ''}`
  }

  let updateRunning = false
  const applyUpdate = async (status, applyAt) => {
    const manager = ctx.get('pluginManager')
    if (status.state !== 'available' || status.spec === '' || !newerRelease(status.target, OWN_VERSION)
      || manager === undefined || typeof manager.updateBundle !== 'function') {
      await writeUpdate({ state: 'error', message: '没有可以安装的新版本，请先检查更新', servedApplyAt: applyAt })
      return
    }
    // Durable before anything is removed: the copy that starts next — the new
    // version, or this one restored after a failure — settles the status.
    const persisted = await writeUpdate({ state: 'updating', message: '', servedApplyAt: applyAt })
    if (!persisted || disposed) return
    updateRunning = true
    let outcome
    try {
      outcome = await outsideHmr(() => manager.updateBundle(PACKAGE_NAME, status.target, {
        spec: status.spec,
        requestId: randomUUID(),
      }))
    } catch (error) {
      outcome = { error }
    } finally {
      updateRunning = false
    }
    trace('update outcome', { step: outcome?.step, application: outcome?.result?.application, error: !!outcome?.error })
    // With HMR the update removed this copy; the next start settles the status.
    if (disposed) return
    const application = outcome?.result?.application
    if (application === 'restart-required') {
      await writeUpdate({ state: 'restart', message: '' })
    } else if (outcome?.error !== undefined || application === 'failed' || application === 'cancelled') {
      await writeUpdate({ state: 'failed', message: updateFailure(outcome) })
    }
  }

  const serveUpdate = async () => {
    if (disposed) return
    const { status, checkAt, applyAt } = updateSection()
    // Settle what an earlier start left behind.
    if (status.state === 'updating' && !updateRunning) {
      await writeUpdate(status.target !== '' && status.target === OWN_VERSION
        ? { state: 'updated', message: '', latest: OWN_VERSION, target: '', spec: '' }
        : { state: 'failed', message: `更新没有完成，当前仍是 v${OWN_VERSION}，可以在 插件 页查看安装日志后重试` })
    } else if (status.state === 'restart' && status.target === OWN_VERSION) {
      await writeUpdate({ state: 'updated', message: '', latest: OWN_VERSION, target: '', spec: '' })
    } else if (status.state === 'checking') {
      await writeUpdate({ state: 'idle', message: '' })
    } else if (status.state === 'available' && !newerRelease(status.latest, OWN_VERSION)) {
      await writeUpdate({ state: 'latest', message: '', target: '', spec: '' })
    } else if (status.current !== OWN_VERSION) {
      await writeUpdate({})
    }
    if (checkAt > status.servedCheckAt) {
      await writeUpdate({ state: 'checking', message: '', servedCheckAt: checkAt })
      const result = await checkForUpdate()
      if (disposed) return
      await writeUpdate({ ...result, checkedAt: Date.now(), servedCheckAt: checkAt })
    }
    const now = updateSection().status
    if (applyAt > now.servedApplyAt) await applyUpdate(now, applyAt)
  }

  let updateChain = Promise.resolve()
  const reconcileUpdate = () => {
    const run = updateChain.then(serveUpdate, serveUpdate)
    updateChain = run.then(() => undefined, () => undefined)
    run.catch((error) => {
      trace('update FAILED', String(error?.message ?? error).slice(0, 300))
      ctx.logger.warn('pixel-api: update handling failed:', error)
    })
  }

  let registration
  // Registers the routes, or replaces them, whenever their ids or display
  // names change: a replace re-reads every route's providerInfo and announces
  // the change (llm/adapters-updated), which is how a new ratio or room name
  // reaches the model pickers. state.routes is set first: providerInfo reads it.
  const applyRoutes = (routes) => {
    const changed = routeSignature(routes) !== routeSignature(state.routes)
    state.routes = routes
    if (!changed) return
    const ids = [...routes.keys()]
    if (registration === undefined) {
      if (ids.length === 0) return
      registration = ctx.llm.registerAdapter(ids, adapter)
    } else {
      registration.replace(ids)
    }
  }

  const readRefreshCookie = (res) => {
    for (const cookie of res.headers.getSetCookie?.() ?? []) {
      const [pair] = cookie.split(';')
      const eq = pair.indexOf('=')
      if (eq === -1) continue
      if (pair.slice(0, eq).trim() === REFRESH_COOKIE) return pair.slice(eq + 1).trim()
    }
    return undefined
  }

  // Takes on a session the site issued. The refresh cookie it carries is stored
  // first, and only a stored one makes the session this plugin's: the site
  // rotated the old cookie and honours it for 30 s only, so a session whose new
  // cookie was lost would work until its next refresh and then be revoked. A
  // failed write leaves the session untaken and fails the caller; a refresh
  // with the old cookie inside those 30 s gets the same new cookie again.
  const adoptBundle = async (data, res) => {
    const refresh = readRefreshCookie(res)
    if (refresh) {
      try {
        await setCred(REFS.refresh, refresh)
      } catch (error) {
        trace('refresh credential write FAILED', String(error?.message ?? error).slice(0, 200))
        ctx.logger.warn('pixel-api: refresh credential write failed:', error)
        throw new CredentialWriteError(error)
      }
    }
    state.accessToken = data.access_token
    const exp = Number(data.access_expires_at ?? 0)
    state.accessExpiresAt = exp > 1e13 ? exp : exp * 1000
    state.sid = data.session?.sid ?? ''
    state.user = data.user?.username ?? ''
    state.challenge = null
    state.pendingSlider = null
  }

  const apiJson = async (path, init) => {
    // One timer bounds the whole call, body read included. A caller's own
    // signal is merged in, never silently replaced by the timer.
    const timeout = AbortSignal.timeout(SITE_API_TIMEOUT_MS)
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout
    let res
    try {
      res = await siteFetch(`${SITE}${path}`, {
        ...init,
        headers: { ...attributionHeaders(), ...init?.headers },
        signal,
      })
    } catch (error) {
      // undici reports every network failure as "fetch failed" and keeps the
      // reason (DNS, refused, reset, TLS) in `cause`; a timeout rejects with
      // the signal's own TimeoutError.
      throw siteUnreachable(error?.cause ?? error, error)
    }
    let body = null
    try {
      body = await res.json()
    } catch (error) {
      // A body that is not JSON (a gateway's HTML page) stays null for the
      // caller to report with the status. One the timer cut off is the site
      // not answering — the same failure as a timed-out connect, never a
      // misleading "HTTP 200" or a refusal.
      if (timeout.aborted) throw siteUnreachable(timeout.reason, error)
    }
    return { res, body }
  }

  // Site display settings & auth capabilities (/api/status). Display settings
  // stay cached across the fiber; auth capability flags refresh after
  // SITE_STATUS_TTL_MS so admin toggles (RSA encryption, LocalCaptcha, SMS) are
  // picked up promptly.
  let siteStatusCache = null
  const loadSiteStatus = async (force = false) => {
    const now = Date.now()
    if (!force && siteStatusCache && now - siteStatusCache.fetchedAt < SITE_STATUS_TTL_MS) {
      return siteStatusCache
    }
    const { body } = await apiJson('/api/status')
    if (!body?.success) {
      return siteStatusCache ?? { display: DEFAULT_DISPLAY, flags: { ...DEFAULT_SITE_FLAGS }, fetchedAt: 0 }
    }
    const d = body.data ?? {}
    siteStatusCache = {
      display: {
        perUnit: Number(d.quota_per_unit) || DEFAULT_DISPLAY.perUnit,
        type: d.quota_display_type || (d.display_in_currency === false ? 'TOKENS' : 'USD'),
        usdRate: Number(d.usd_exchange_rate) || 1,
        symbol: d.custom_currency_symbol || '¤',
        customRate: Number(d.custom_currency_exchange_rate) || 1,
      },
      flags: {
        passwordLoginEnabled: d.password_login_enabled !== false,
        passwordLoginEncryptionEnabled: d.password_login_encryption_enabled === true,
        localCaptchaEnabled: d.local_captcha_enabled === true,
        localCaptchaLoginEnabled: d.local_captcha_login_enabled === true,
        turnstileCheck: d.turnstile_check === true,
        aliyunCaptchaEnabled: d.aliyun_captcha_enabled === true,
        smsVerification: d.sms_verification === true,
        smsSendInterval: Number(d.sms_send_interval) || DEFAULT_SITE_FLAGS.smsSendInterval,
        smsCodeLength: Number(d.sms_code_length) || DEFAULT_SITE_FLAGS.smsCodeLength,
      },
      fetchedAt: now,
    }
    return siteStatusCache
  }
  const loadDisplay = async () => (await loadSiteStatus()).display

  const pruneChallenges = () => {
    const now = Date.now()
    for (const [id, entry] of state.pendingChallenges) {
      if (entry.expiresAt <= now) state.pendingChallenges.delete(id)
    }
    while (state.pendingChallenges.size > 16) {
      const oldest = state.pendingChallenges.keys().next().value
      state.pendingChallenges.delete(oldest)
    }
    for (const [scene, entry] of state.readyCaptchaTokens) {
      if (entry.expiresAt <= now) state.readyCaptchaTokens.delete(scene)
    }
    if (state.pendingSlider && state.pendingSlider.expiresAt <= now) {
      state.pendingSlider = null
    }
  }

  const takeReadyCaptchaToken = (scene) => {
    pruneChallenges()
    const entry = state.readyCaptchaTokens.get(scene)
    if (!entry) return ''
    state.readyCaptchaTokens.delete(scene)
    return entry.token
  }

  // Obtain a single-use X-Local-Captcha-Token for `scene`. PoW challenges are
  // solved locally; slider challenges are NEVER auto-solved — they are stored
  // for the user to complete interactively in the settings UI.
  const solveCaptchaOrRequestSlider = async (scene, providedToken) => {
    if (isNonEmptyString(providedToken)) return { token: providedToken }
    const cached = takeReadyCaptchaToken(scene)
    if (cached) return { token: cached }
    const { res, body } = await apiJson('/api/captcha/challenge', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scene }),
    })
    if (!body?.success) {
      if (body?.code === 'LOCAL_CAPTCHA_DISABLED') return { token: '' }
      throw new SiteError(body?.message || '人机验证服务不可用，请稍后重试', res.status || 503)
    }
    const ch = body.data ?? {}
    if (!isNonEmptyString(ch.challenge_id) || !isNonEmptyString(ch.salt)) {
      throw new Error('主站返回的人机验证数据不完整，请重试')
    }
    const expiresAt = Date.now() + (Number(ch.expires_in) || 120) * 1000
    if (ch.mode === 'slider') {
      pruneChallenges()
      state.pendingChallenges.set(ch.challenge_id, {
        scene,
        salt: ch.salt,
        difficulty: Number(ch.difficulty) || 15,
        expiresAt,
      })
      const sliderChallenge = {
        challengeId: ch.challenge_id,
        scene,
        bgImage: String(ch.bg_image ?? ''),
        pieceImage: String(ch.piece_image ?? ''),
        pieceY: Number(ch.piece_y) || 0,
        bgWidth: Number(ch.bg_width) || 320,
        bgHeight: Number(ch.bg_height) || 160,
        pieceSize: Number(ch.piece_size) || 60,
        expiresAt,
      }
      return { slider: sliderChallenge }
    }
    const nonce = await solveLocalCaptchaPoW(ch.salt, Number(ch.difficulty) || 17)
    const verify = await apiJson('/api/captcha/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challenge_id: ch.challenge_id, nonce }),
    })
    if (!verify.body?.success || !isNonEmptyString(verify.body?.data?.token)) {
      throw new Error(verify.body?.message || '人机验证未通过，请重试')
    }
    return { token: verify.body.data.token }
  }

  // Complete a user-dragged interactive slider challenge: compute the required
  // PoW nonce for that challenge and forward the user's real sliderX + track.
  const verifySliderChallenge = async ({ challengeId, sliderX, track }) => {
    pruneChallenges()
    const id = String(challengeId ?? '').trim()
    const entry = state.pendingChallenges.get(id)
    if (!entry) throw new Error('验证拼图已过期，请刷新后重试')
    const x = Math.round(Number(sliderX))
    if (!Number.isFinite(x)) throw new Error('滑块位置无效，请重新拖动')
    const cleanTrack = Array.isArray(track)
      ? track.slice(0, 1000).map((pt) => ({
        x: Math.round(Number(pt?.x) || 0),
        y: Math.round(Number(pt?.y) || 0),
        t: Math.max(0, Math.round(Number(pt?.t) || 0)),
      }))
      : []
    const nonce = await solveLocalCaptchaPoW(entry.salt, entry.difficulty)
    state.pendingChallenges.delete(id)
    const { res, body } = await apiJson('/api/captcha/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        challenge_id: id,
        nonce,
        slider_x: x,
        track: cleanTrack,
      }),
    })
    if (!body?.success || !isNonEmptyString(body?.data?.token)) {
      throw new Error(body?.message || `滑块验证未通过 (HTTP ${res.status})`)
    }
    const token = body.data.token
    const expiresIn = Number(body.data.expires_in) || 120
    if (entry.scene === 'login') {
      state.readyCaptchaTokens.set('login', { token, expiresAt: Date.now() + expiresIn * 1000 })
      state.pendingSlider = null
    }
    return { token, expiresIn, scene: entry.scene }
  }

  // Handle `require_verification: true` returned by password login or SMS login.
  // Validates `data.methods` when present so Passkey-only or locked accounts get
  // an immediate, actionable message instead of a dead-end TOTP prompt.
  const handleVerificationChallenge = (data, displayUser) => {
    if (Array.isArray(data.methods)) {
      const totp = data.methods.find((item) => item?.method === '2fa')
      if (!totp) {
        throw new Error('该账号仅启用了 Passkey 两步验证，插件暂不支持 Passkey，请先在主站绑定验证器（2FA）后再登录')
      }
      if (totp.available === false) {
        throw new Error(totp.reason ? `两步验证暂不可用：${totp.reason}` : '该账号的两步验证暂不可用，请稍后重试')
      }
    }
    state.challenge = {
      flowToken: data.flow_token,
      expiresAt: Number(data.expires_at) || 0,
      user: displayUser,
    }
    writeAuth({ state: '2fa', message: '该账号启用了两步验证，请输入 TOTP 验证码', user: displayUser, groups: [] })
  }

  // Persist a non-empty username into config when signing in via SMS (the
  // password login path already writes username before storing the credential).
  const persistUsername = async (value) => {
    const clean = String(value ?? '').trim()
    if (!clean || clean === (sectionOf().username ?? '').trim()) return
    const editor = ctx.get('configEditor')
    const entry = ctx.fiber?.entry
    if (editor === undefined || entry === undefined) return
    await outsideHmr(() => editor.edit(entry, (raw) => ({ ...(raw ?? {}), username: clean }))).catch(() => {})
  }

  // Login backoff: a password login the site answered with a failure (a
  // refusal, a non-JSON 5xx page) blocks further automatic attempts for the
  // SAME username+password (compared by hash, never stored in clear) with
  // exponential delay. A site that could not be reached (SiteError status 0,
  // a timeout included), a CredentialWriteError, or an interactive slider
  // prompt is not counted: none says anything about the password. A 429
  // LOGIN_RATE_LIMITED honours the server's Retry-After window directly.
  const loginGuard = { key: '', failures: 0, until: 0 }
  const loginKey = (username, password) =>
    createHash('sha256').update(`${username}\u0000${password}`).digest('hex')
  const loginFlow = async (username, password, opts) => {
    const key = loginKey(username, password)
    if (loginGuard.key !== key) {
      loginGuard.key = key
      loginGuard.failures = 0
      loginGuard.until = 0
    }
    if (loginGuard.until > Date.now()) {
      // Stable text (absolute time, not a countdown): this message lands in
      // the auth status, and a changing string would re-fire the
      // write → volatile-update → reconcile loop.
      const at = new Date(loginGuard.until).toLocaleTimeString('zh-CN', { hour12: false })
      throw new Error(`登录连续失败，${at} 之前暂停自动重试；如密码有误请重新输入`)
    }
    try {
      await loginOnce(username, password, opts)
      loginGuard.failures = 0
      loginGuard.until = 0
    } catch (error) {
      if (error instanceof LoginRateLimitError) {
        const wait = error.waitMs > 0 ? error.waitMs : LOGIN_BACKOFF_BASE_MS
        loginGuard.until = Date.now() + wait
      } else if (
        !(error instanceof SiteError && error.status === 0)
        && !(error instanceof CredentialWriteError)
        && !(error instanceof SliderRequiredError)
      ) {
        loginGuard.failures++
        const delay = Math.min(LOGIN_BACKOFF_BASE_MS * 2 ** (loginGuard.failures - 1), LOGIN_BACKOFF_MAX_MS)
        loginGuard.until = Date.now() + delay
      }
      throw error
    } finally {
      // The password is consumed by exactly one sign-in and never kept: the
      // refresh cookie issued by the site is the durable secret. Leaving it in
      // the credential store would park a plaintext account password on disk.
      await unsetCred(REFS.password)
    }
  }

  const buildPasswordLoginPayload = async (username, password, encryptionEnabled) => {
    if (!encryptionEnabled) return { username, password }
    const { res, body } = await apiJson('/api/user/login/encryption-key')
    if (!body?.success) {
      throw new SiteError(body?.message ?? `获取登录加密公钥失败 (HTTP ${res.status})`, res.status)
    }
    const ek = body.data ?? {}
    if (!ek.enabled || !isNonEmptyString(ek.kid) || !isNonEmptyString(ek.public_key)) {
      return { username, password }
    }
    return {
      username,
      password_encrypted: encryptLoginPassword(password, ek.kid, ek.public_key),
      encryption_key_id: ek.kid,
    }
  }

  const loginOnce = async (username, password, { captchaToken } = {}) => {
    let flags = siteStatusCache?.flags ?? DEFAULT_SITE_FLAGS
    try {
      flags = (await loadSiteStatus()).flags
    } catch (error) {
      if (!siteStatusCache && error instanceof SiteError && error.status === 0) throw error
    }
    let payload = await buildPasswordLoginPayload(username, password, flags.passwordLoginEncryptionEnabled)
    let token = isNonEmptyString(captchaToken) ? captchaToken : takeReadyCaptchaToken('login')
    if (!token && flags.localCaptchaEnabled && flags.localCaptchaLoginEnabled) {
      const cap = await solveCaptchaOrRequestSlider('login')
      if (cap.slider) {
        state.pendingSlider = { scene: 'login', challenge: cap.slider, expiresAt: cap.slider.expiresAt }
        throw new SliderRequiredError(cap.slider)
      }
      token = cap.token
    }
    const postLogin = (bodyObj, capToken) => apiJson('/api/user/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(capToken ? { 'x-local-captcha-token': capToken } : {}),
      },
      body: JSON.stringify(bodyObj),
    })
    let { res, body } = await postLogin(payload, token)
    // Reactive fallback if the site enabled LocalCaptcha or RSA encryption
    // after our status cache was fetched.
    if (!body?.success && !token && body?.code === 'LOCAL_CAPTCHA_REQUIRED') {
      const cap = await solveCaptchaOrRequestSlider('login')
      if (cap.slider) {
        state.pendingSlider = { scene: 'login', challenge: cap.slider, expiresAt: cap.slider.expiresAt }
        throw new SliderRequiredError(cap.slider)
      }
      token = cap.token
      ;({ res, body } = await postLogin(payload, token))
    }
    if (res.status === 429 || body?.code === 'LOGIN_RATE_LIMITED') {
      const waitMs = retryAfterMs(res.headers.get('retry-after'))
        ?? (Number(body?.retry_after) > 0 ? Number(body.retry_after) * 1000 : 0)
      const base = body?.message || '登录尝试过于频繁，请稍后重试'
      const msg = waitMs > 0
        ? `${base}（请在 ${new Date(Date.now() + waitMs).toLocaleTimeString('zh-CN', { hour12: false })} 后再试）`
        : base
      throw new LoginRateLimitError(msg, waitMs)
    }
    if (!body?.success) {
      throw new Error(body?.message ?? `login failed (HTTP ${res.status})`)
    }
    const data = body.data ?? {}
    if (data.require_verification) {
      handleVerificationChallenge(data, username)
      return
    }
    await adoptBundle(data, res)
  }

  const completeChallenge = async (code) => {
    const { res, body } = await apiJson('/api/user/login/verify', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ flow_token: state.challenge.flowToken, method: '2fa', code }),
    })
    if (!body?.success) {
      if (body?.code === 'AUTH_FLOW_INVALID') {
        throw new Error('两步验证已过期，请重新登录')
      }
      throw new Error(body?.message ?? `verification failed (HTTP ${res.status})`)
    }
    await adoptBundle(body.data ?? {}, res)
  }

  // Send SMS verification code for login (GET /api/sms_verification?phone=...&purpose=login).
  const sendSmsCode = async (rawPhone, { captchaToken } = {}) => {
    const phone = normalizeMainlandPhone(rawPhone)
    if (!phone) {
      return { ok: false, code: 'INVALID_PHONE', message: '请输入有效的中国大陆 11 位手机号' }
    }
    const status = await loadSiteStatus(true).catch(() => null)
    const flags = status?.flags ?? DEFAULT_SITE_FLAGS
    if (status && !flags.smsVerification) {
      return { ok: false, code: 'SMS_DISABLED', message: '主站当前未开启短信验证码登录' }
    }
    let token = isNonEmptyString(captchaToken) ? captchaToken : ''
    if (!token && flags.localCaptchaEnabled) {
      const cap = await solveCaptchaOrRequestSlider('sms_verification')
      if (cap.slider) {
        return { ok: false, code: 'SLIDER_REQUIRED', challenge: cap.slider, message: '请先完成滑块人机验证' }
      }
      token = cap.token
    }
    const path = `/api/sms_verification?phone=${encodeURIComponent(phone)}&purpose=login`
    const callSms = (capToken) => apiJson(path, {
      method: 'GET',
      headers: capToken ? { 'x-local-captcha-token': capToken } : {},
    })
    let { res, body } = await callSms(token)
    if (!body?.success && !token && body?.code === 'LOCAL_CAPTCHA_REQUIRED') {
      const cap = await solveCaptchaOrRequestSlider('sms_verification')
      if (cap.slider) {
        return { ok: false, code: 'SLIDER_REQUIRED', challenge: cap.slider, message: '请先完成滑块人机验证' }
      }
      token = cap.token
      ;({ res, body } = await callSms(token))
    }
    if (res.status === 429) {
      const retryAfter = Number(body?.retry_after)
        || Math.ceil((retryAfterMs(res.headers.get('retry-after')) ?? (flags.smsSendInterval * 1000)) / 1000)
      return {
        ok: false,
        code: body?.code || 'SMS_RATE_LIMITED',
        retryAfter,
        message: body?.message || `发送过于频繁，请 ${retryAfter} 秒后重试`,
      }
    }
    if (body?.code === 'ALIYUN_CAPTCHA_REQUIRED' || body?.code === 'ALIYUN_CAPTCHA_VERIFY_FAILED') {
      return {
        ok: false,
        code: body.code,
        message: '主站开启了第三方人机验证，插件暂不支持短信验证码自动过检，请改用密码登录',
      }
    }
    if (!body?.success) {
      return {
        ok: false,
        code: body?.code || 'SMS_SEND_FAILED',
        message: body?.message || `发送短信验证码失败 (HTTP ${res.status})`,
      }
    }
    return {
      ok: true,
      interval: flags.smsSendInterval || 60,
      codeLength: flags.smsCodeLength || 6,
      message: body?.message || '',
    }
  }

  // Sign in via SMS verification code (POST /api/user/login/sms).
  const loginBySms = (rawPhone, rawCode, { captchaToken } = {}) => enqueue(async () => {
    const phone = normalizeMainlandPhone(rawPhone)
    const code = String(rawCode ?? '').trim()
    if (!phone) return { ok: false, code: 'INVALID_PHONE', message: '请输入有效的中国大陆 11 位手机号' }
    if (!code) return { ok: false, code: 'INVALID_CODE', message: '请输入短信验证码' }
    const status = await loadSiteStatus().catch(() => null)
    const flags = status?.flags ?? DEFAULT_SITE_FLAGS
    let token = isNonEmptyString(captchaToken) ? captchaToken : ''
    if (!token && flags.localCaptchaEnabled && flags.localCaptchaLoginEnabled) {
      const cap = await solveCaptchaOrRequestSlider('login_sms')
      if (cap.slider) {
        return { ok: false, code: 'SLIDER_REQUIRED', challenge: cap.slider, message: '请先完成滑块人机验证' }
      }
      token = cap.token
    }
    const callLogin = (capToken) => apiJson('/api/user/login/sms', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(capToken ? { 'x-local-captcha-token': capToken } : {}),
      },
      body: JSON.stringify({ phone, code }),
    })
    let { res, body } = await callLogin(token)
    if (!body?.success && !token && body?.code === 'LOCAL_CAPTCHA_REQUIRED') {
      const cap = await solveCaptchaOrRequestSlider('login_sms')
      if (cap.slider) {
        return { ok: false, code: 'SLIDER_REQUIRED', challenge: cap.slider, message: '请先完成滑块人机验证' }
      }
      token = cap.token
      ;({ res, body } = await callLogin(token))
    }
    if (res.status === 429 || body?.code === 'LOGIN_RATE_LIMITED') {
      const retryAfter = Number(body?.retry_after)
        || Math.ceil((retryAfterMs(res.headers.get('retry-after')) ?? 60_000) / 1000)
      return {
        ok: false,
        code: body?.code || 'LOGIN_RATE_LIMITED',
        retryAfter,
        message: body?.message || '尝试次数过多，请稍后重试',
      }
    }
    if (!body?.success) {
      return {
        ok: false,
        code: body?.code || 'SMS_LOGIN_FAILED',
        message: body?.message || `短信登录失败 (HTTP ${res.status})`,
      }
    }
    const data = body.data ?? {}
    if (data.require_verification) {
      try {
        handleVerificationChallenge(data, phone)
      } catch (error) {
        return { ok: false, code: 'VERIFICATION_UNSUPPORTED', message: String(error?.message ?? error) }
      }
      await persistUsername(phone)
      return { ok: true, requireVerification: true, user: phone }
    }
    await adoptBundle(data, res)
    const effectiveUser = state.user || phone
    await persistUsername(effectiveUser)
    await applyGroups(effectiveUser, true)
    return { ok: true, requireVerification: false, user: effectiveUser }
  })

  const refreshSession = async (refreshToken) => {
    const { res, body } = await apiJson('/api/user/auth/refresh', {
      method: 'POST',
      headers: {
        cookie: `${REFRESH_COOKIE}=${refreshToken}`,
        origin: SITE,
        referer: `${SITE}/`,
        ...(state.sid ? { 'x-auth-session': state.sid } : {}),
      },
    })
    if (!body?.success) {
      throw new SiteError(body?.message ?? `session refresh failed (HTTP ${res.status})`, res.status)
    }
    await adoptBundle(body.data ?? {}, res)
  }

  const serverLogout = async () => {
    const refresh = await resolveCred(REFS.refresh)
    if (!state.accessToken && !refresh) return
    await siteFetch(`${SITE}/api/user/auth/logout`, {
      method: 'POST',
      headers: {
        ...(state.accessToken ? { authorization: `Bearer ${state.accessToken}` } : {}),
        ...(refresh ? { cookie: `${REFRESH_COOKIE}=${refresh}` } : {}),
        ...(state.sid ? { 'x-auth-session': state.sid } : {}),
        origin: SITE,
        referer: `${SITE}/`,
        ...attributionHeaders(),
      },
      signal: AbortSignal.timeout(SITE_API_TIMEOUT_MS),
    }).then(
      (res) => trace('serverLogout', { http: res.status }),
      (error) => trace('serverLogout FAILED', String(error?.message ?? error).slice(0, 200)),
    ).catch(() => {})
  }

  // The model picker enumerates EVERY registered route's listModels in one
  // Promise.all (session/modelCatalog). Per-group fetches across ~380 routes
  // burst past the site's request limiter, so the catalog is inverted from a
  // single /api/pricing call: each model's enable_groups already covers
  // ability-table models and account-room registry/custom models alike.
  // `null` means the pricing surface is unavailable (module disabled) and
  // listModels falls back to the site's lazy per-group endpoint.
  const fetchCatalog = async () => {
    const { res, body } = await apiJson('/api/pricing', {
      headers: { authorization: `Bearer ${state.accessToken}` },
    })
    if (!body?.success) return null
    const items = Array.isArray(body.data) ? body.data : []
    const meta = new Map()
    const byGroup = new Map()
    const excludedModels = new Set()
    const imageModes = new Map()
    const keptModels = new Set()
    const modelRank = buildModelRank(body.model_order)
    const attach = (group, id) => {
      let set = byGroup.get(group)
      if (!set) byGroup.set(group, (set = new Set()))
      set.add(id)
    }
    for (const item of items) {
      const id = item?.model_name
      if (typeof id !== 'string' || id.length === 0) continue
      const kind = classifyPricingItem(item)
      if (kind === 'exclude') {
        excludedModels.add(id)
        continue
      }
      if (kind === 'image-gen' || kind === 'chat-image') {
        imageModes.set(id, kind)
      }
      keptModels.add(id)
      if (typeof item.description === 'string' && item.description.length > 0) {
        meta.set(id, item.description)
      }
      const enabled = Array.isArray(item.enable_groups) ? item.enable_groups : []
      if (enabled.includes('all')) {
        for (const route of state.routes.values()) attach(route.group, id)
        continue
      }
      for (const group of enabled) attach(group, id)
    }
    // `auto` is a pseudo-group resolved server-side over a configured pool;
    // the response carries that pool in auto_groups.
    if (state.routes.has(`${ROUTE_PREFIX}auto`)) {
      for (const pool of Array.isArray(body.auto_groups) ? body.auto_groups : []) {
        for (const id of byGroup.get(pool) ?? []) attach('auto', id)
      }
    }
    return { byGroup, meta, excludedModels, imageModes, modelRank, total: keptModels.size }
  }

  const fetchProfile = async () => {
    state.profileTriedAt = Date.now()
    const display = await loadDisplay().catch(() => DEFAULT_DISPLAY)
    const { res, body } = await apiJson('/api/user/self', {
      headers: { authorization: `Bearer ${state.accessToken}` },
    })
    if (!body?.success) {
      trace('profile FAILED', { http: res.status, message: String(body?.message ?? '').slice(0, 200) })
      throw new Error(body?.message ?? `profile failed (HTTP ${res.status})`)
    }
    const u = body.data ?? {}
    trace('profile ok', { http: res.status, display: display.type, hasQuota: typeof u.quota === 'number' })
    state.profile = normProfile({
      id: u.id,
      name: u.display_name || u.username || state.user,
      group: u.group,
      balance: formatQuota(u.quota, display),
      used: formatQuota(u.used_quota, display),
      requests: u.request_count,
      updatedAt: Date.now(),
    })
  }

  // At most one pending retry; each consecutive passing failure doubles the
  // delay. A successful group load or a teardown ends the series.
  let retryRound = 0
  const scheduleRetry = () => {
    if (retryTimer !== undefined || disposed) return
    const delay = Math.min(SITE_RETRY_BASE_MS * 2 ** retryRound, SITE_RETRY_MAX_MS)
    retryRound++
    trace('reconcile retry scheduled', { delayS: delay / 1000 })
    retryTimer = setTimeout(() => {
      retryTimer = undefined
      reconcile()
    }, delay)
    // A pending retry must not keep the host process alive.
    retryTimer.unref?.()
  }
  const cancelRetry = () => {
    clearTimeout(retryTimer)
    retryTimer = undefined
    retryRound = 0
  }

  const applyGroups = async (username, force = false) => {
    const key = `${state.sid}::${username}`
    // Full reloads (groups + pricing catalog) are the expensive ones on the
    // site: /api/user/self/groups runs room listings with recommendation,
    // review and supply aggregation. A settings-page refresh more often than
    // FULL_REFRESH_MIN_INTERVAL_MS therefore refreshes only the profile.
    const reload = force && Date.now() - state.lastFullRefreshAt >= FULL_REFRESH_MIN_INTERVAL_MS
    const fresh = state.appliedKey !== key || reload
    trace('applyGroups', { fresh, force, reload, profileAgeS: Math.round((Date.now() - state.profile.updatedAt) / 1000) })
    if (fresh) {
      if (reload) {
        state.lastFullRefreshAt = Date.now()
        state.groupModels = new Map()
        state.groupFailures = new Map()
      }
      const { res, body } = await apiJson('/api/user/self/groups', {
        headers: { authorization: `Bearer ${state.accessToken}` },
      })
      if (!body?.success) {
        throw new SiteError(body?.message ?? `group list failed (HTTP ${res.status})`, res.status)
      }
      const routes = new Map()
      const groupMeta = new Map()
      for (const [groupKey, info] of Object.entries(body.data ?? {})) {
        const base = info?.is_room ? (info.room_name || groupKey) : groupKey
        // The billing ratio rides the provider display name (`名称 ×0.5`) so
        // every picker shows it; the client splits it back out for styling.
        const ratio = formatRatio(info?.ratio)
        const label = ratio ? `${base} ${RATIO_MARK}${ratio}` : base
        const routeId = `${ROUTE_PREFIX}${groupKey}`
        // Account rooms serve a provider-registry model set narrowed by an
        // AllowedModels whitelist — the one surface pricing does not reflect.
        routes.set(routeId, {
          group: groupKey,
          name: label,
          account: info?.is_room === true && info?.kind === 'account',
        })
        const rec = isRecord(info?.recommendation) ? info.recommendation : null
        const svc = isRecord(info?.service) ? info.service : null
        const rat = isRecord(info?.rating) ? info.rating : null
        const sup = isRecord(info?.account_supply) ? info.account_supply : null
        groupMeta.set(routeId, {
          id: routeId,
          key: groupKey,
          name: base,
          ratio,
          rawRatio: typeof info?.ratio === 'number' && Number.isFinite(info.ratio) ? info.ratio : null,
          isRoom: info?.is_room === true,
          roomId: Number(info?.room_id) || 0,
          kind: String(info?.kind ?? ''),
          scope: String(info?.scope ?? ''),
          provider: String(info?.provider ?? ''),
          description: String(info?.description || info?.desc || ''),
          platforms: Array.isArray(info?.platforms) ? info.platforms.filter((p) => Number.isSafeInteger(p)) : [],
          isFavorited: info?.is_favorited === true,
          accessRestriction: String(info?.access_restriction ?? ''),
          nextOpenAt: Number(info?.next_open_at) || 0,
          anomalyFlags: Array.isArray(info?.anomaly_flags) ? info.anomaly_flags.filter((f) => typeof f === 'string') : [],
          rating: rat ? {
            avg: Number(rat.avg_rating) || 0,
            count: Number(rat.review_count) || 0,
          } : null,
          service: svc ? {
            status: String(svc.status ?? ''),
            availability24h: Number(svc.availability_24h) || 0,
            avgLatencyMs: Number(svc.avg_latency_ms) || 0,
            probes24h: Number(svc.probes_24h) || 0,
          } : null,
          accountSupply: sup ? {
            available: Number(sup.available) || 0,
            total: Number(sup.total) || 0,
          } : null,
          recommendation: rec ? {
            rank: Number(rec.rank) || 0,
            eligible: rec.eligible === true,
            pool: String(rec.pool ?? ''),
            qualityLowerBound: Number(rec.quality_lower_bound) || 0,
            labels: Array.isArray(rec.labels) ? rec.labels.filter((l) => typeof l === 'string') : [],
            status: String(rec.status ?? ''),
            reason: String(rec.reason ?? ''),
            availability: typeof rec.availability === 'number' ? rec.availability : null,
            latencyMs: typeof rec.latency_ms === 'number' ? rec.latency_ms : null,
            cacheHitRate: typeof rec.cache_hit_rate === 'number' ? rec.cache_hit_rate : null,
          } : null,
        })
      }
      state.groupMeta = groupMeta
      applyRoutes(routes)
      state.catalog = await fetchCatalog().catch(() => null)
      state.catalogFailedAt = state.catalog ? 0 : Date.now()
      state.appliedKey = key
    }
    // Profile (balance etc.): on login, on explicit refresh, and when the
    // cached copy is older than PROFILE_TTL_MS. Failures keep the previous
    // copy and are retried at most once a minute unless forced.
    const now = Date.now()
    if (
      fresh
      || force
      || (now - state.profile.updatedAt > PROFILE_TTL_MS && now - state.profileTriedAt > PROFILE_RETRY_MS)
    ) {
      await fetchProfile().catch((error) => ctx.logger.warn('pixel-api: profile refresh failed:', error))
    }
    writeAuth({
      state: 'ok',
      message: '',
      user: state.user || username,
      groupCount: state.routes.size,
      models: state.catalog?.total ?? -1,
      profile: state.profile,
    })
    cancelRetry()
  }

  const teardown = async (message, { revoke = false } = {}) => {
    cancelRetry()
    if (revoke) await serverLogout()
    await unsetCred(REFS.refresh)
    state.accessToken = ''
    state.accessExpiresAt = 0
    state.sid = ''
    state.user = ''
    state.challenge = null
    state.appliedKey = ''
    state.catalog = null
    state.catalogFailedAt = 0
    state.groupModels = new Map()
    state.groupFailures = new Map()
    state.groupMeta = new Map()
    state.priceChanges = { groupRatio: [], modelPrice: [], updatedAt: 0, error: '' }
    state.pendingChallenges.clear()
    state.pendingSlider = null
    state.readyCaptchaTokens.clear()
    state.rejectedOpenAiReplays.clear()
    state.profile = { ...EMPTY_PROFILE }
    state.profileTriedAt = 0
    applyRoutes(new Map())
    writeAuth({ state: 'none', message: message ?? '', user: '', groups: [], models: -1 })
  }

  // All session mutations serialize on one chain: a settings write landing
  // while a refresh is in flight observes a settled state, never a half-adopted
  // bundle.
  let chain = Promise.resolve()
  const enqueue = (fn) => {
    const run = chain.then(fn, fn)
    chain = run.then(() => undefined, () => undefined)
    return run
  }

  const reconcile = () => {
    void enqueue(async () => {
    if (disposed) return
    const section = sectionOf()
    const username = (section.username ?? '').trim()
    const auth = section.auth ?? {}
    // A newer refreshAt from the settings page forces a full refetch once.
    const force = section.refreshAt > state.handledRefreshAt
    if (force) state.handledRefreshAt = section.refreshAt
    // A newer signOutAt from the settings page is an explicit sign-out: revoke
    // the site session instead of only forgetting it locally. The served value
    // is stamped into every status write, so a reload never replays it.
    state.statusSignOutAt = Math.max(state.statusSignOutAt, Number(auth.signOutAt ?? 0) || 0)
    const signOut = section.signOutAt > state.statusSignOutAt
    if (signOut) state.statusSignOutAt = section.signOutAt
    // A newer cancelChallengeAt is the 2FA step's "返回", served once and
    // stamped into the status like a sign-out.
    state.statusCancelChallengeAt = Math.max(state.statusCancelChallengeAt, Number(auth.cancelChallengeAt ?? 0) || 0)
    const cancelChallenge = section.cancelChallengeAt > state.statusCancelChallengeAt
    if (cancelChallenge) state.statusCancelChallengeAt = section.cancelChallengeAt
    trace('reconcile', { user: !!username, force, signOut, cancelChallenge, accessFresh: accessFresh(), challenge: !!state.challenge })

    const otp = await resolveCred(REFS.otp)
    const refreshToken = await resolveCred(REFS.refresh)
    const password = await resolveCred(REFS.password)

    // A stored password with a live refresh cookie is a leftover from an older
    // build: the session alone is enough, and a plaintext password must not sit
    // on disk. Drop it before any branch can use it.
    if (password && refreshToken) await unsetCred(REFS.password)

    // Explicit sign-out: revoke first (serverLogout needs the live access token
    // and the refresh cookie), then drop every credential this plugin owns and
    // tear the routes down. Runs before the ordinary branches so a sign-out that
    // also cleared the username cannot be mistaken for "nothing configured".
    if (signOut) {
      await teardown('', { revoke: true })
      for (const ref of OWN_REFS) await unsetCred(ref)
      return
    }

    // "返回" on the 2FA step: drop the pending challenge, with the code and the
    // password that came with it, so a new sign-in can start; the username
    // stays for the login form. Ahead of the challenge branch, which would put
    // the 2FA step straight back and take the next password as its own. With no
    // challenge pending there is nothing to drop: the request is only recorded
    // above, and the pass goes on as usual.
    if (cancelChallenge && state.challenge) {
      state.challenge = null
      state.pendingSlider = null
      await unsetCred(REFS.otp)
      await unsetCred(REFS.password)
      writeAuth({ state: 'none', message: '', user: '', groups: [] })
      return
    }

    if (state.challenge) {
      const challengeUser = state.challenge.user || username
      if (!otp) {
        if (auth.state !== '2fa') {
          writeAuth({ state: '2fa', message: '该账号启用了两步验证，请输入 TOTP 验证码', user: challengeUser, groups: [] })
        }
        return
      }
      try {
        await completeChallenge(otp)
      } catch (error) {
        await unsetCred(REFS.otp)
        state.challenge = null
        writeAuth({ state: 'error', message: String(error?.message ?? error), user: challengeUser, groups: [] })
        return
      }
      await unsetCred(REFS.otp)
      await applyGroups(state.user || challengeUser)
      return
    }

    if (!username && !refreshToken) {
      if (auth.state !== 'none' || state.routes.size > 0) await teardown('')
      return
    }

    if (accessFresh()) {
      try {
        await applyGroups(username, force)
      } catch (error) {
        // A passing failure goes to the outer handler, which retries.
        if (isRetryableSiteError(error)) throw error
        writeAuth({ state: 'error', message: String(error?.message ?? error), user: username, groups: [] })
      }
      return
    }

    if (refreshToken) {
      try {
        await refreshSession(refreshToken)
      } catch (error) {
        // No answer, a 5xx or a refresh race says nothing about the session:
        // keep the cookie and leave the retry to the outer handler. Nor does a
        // new cookie the local store could not keep: the outer handler reports
        // it. Only a refusal from the site ends the session here.
        if (isRetryableSiteError(error) || error instanceof CredentialWriteError) throw error
        await unsetCred(REFS.refresh)
        if (username && password) {
          try {
            await loginFlow(username, password)
          } catch (error) {
            writeAuth({ state: 'error', message: String(error?.message ?? error), user: username, groups: [] })
            return
          }
          if (state.challenge) return
        } else {
          await teardown('登录会话已过期，请重新登录', { revoke: false })
          return
        }
      }
      await applyGroups(username, force)
      return
    }

    if (username && password) {
      try {
        await loginFlow(username, password)
      } catch (error) {
        writeAuth({ state: 'error', message: String(error?.message ?? error), user: username, groups: [] })
        return
      }
      if (state.challenge) return
      await applyGroups(username)
      return
    }

    if (username) {
      // Keep a login failure visible: overwriting it with "enter password"
      // would hide the reason the session is not connected.
      if (auth.state !== 'error') {
        writeAuth({ state: 'none', message: '请输入密码', user: username, groups: [] })
      }
    }
    }).catch((error) => {
      trace('reconcile FAILED', String(error?.message ?? error).slice(0, 300))
      ctx.logger.warn('pixel-api: reconcile failed:', error)
      // A passing site failure keeps the login and tries again later, under a
      // fixed status text (SITE_RETRY_MESSAGE); the reason is logged above.
      const retryable = isRetryableSiteError(error)
      if (retryable) scheduleRetry()
      try {
        writeAuth(retryable
          ? { state: 'error', message: SITE_RETRY_MESSAGE, user: (sectionOf().username ?? '').trim(), groups: [] }
          : { state: 'error', message: String(error?.message ?? error), user: '', groups: [] })
      } catch {
        // Status write itself failed — nothing more this fiber can do.
      }
    })
  }

  const ensureAccess = () => enqueue(async () => {
    if (accessFresh()) return state.accessToken
    const refreshToken = await resolveCred(REFS.refresh)
    if (refreshToken) {
      try {
        await refreshSession(refreshToken)
      } catch (error) {
        // A new cookie the local store could not keep is no dead login: it
        // fails the request under its own code and text.
        if (error instanceof CredentialWriteError) throw error
        // A passing failure keeps the session: report it in a code the Harness
        // retries. AUTH is never retried, and the chat swaps its text for a
        // generic notice.
        if (isRetryableSiteError(error)) {
          const code = error.status === 0 ? 'TRANSPORT' : error.status === 429 ? 'RATE_LIMIT' : 'SERVER'
          throw new LlmError(`pixel-api: session refresh failed: ${error.message}`, code, {
            ...(error.status >= 400 ? { status: error.status } : {}),
            cause: error,
          })
        }
        throw new LlmError(`pixel-api: session refresh failed: ${error?.message ?? error}`, 'AUTH', { cause: error })
      }
      return state.accessToken
    }
    const section = sectionOf()
    const username = (section.username ?? '').trim()
    const password = await resolveCred(REFS.password)
    if (username && password) {
      await loginFlow(username, password)
      if (state.challenge) {
        throw new LlmError('pixel-api: 两步验证未完成，请先在设置 → PIXEL API 输入验证码', 'AUTH')
      }
      if (!accessFresh()) throw new LlmError('pixel-api: login did not produce a session', 'AUTH')
      return state.accessToken
    }
    throw new LlmError('pixel-api: not logged in — open 设置 → PIXEL API to sign in', 'MISSING_CREDENTIAL')
  })

  // Per-group model lookups (account rooms and the pricing-unavailable
  // fallback) serialize through a small pool so a catalog enumeration stays
  // polite against the site's request limiter.
  let inflight = 0
  const queue = []
  const pump = () => {
    while (inflight < 4 && queue.length > 0) {
      const job = queue.shift()
      inflight++
      job().finally(() => { inflight--; pump() })
    }
  }
  // Every enqueue must kick the pump — otherwise the job sits in the queue
  // forever and the picker's Promise.all over listModels never settles.
  const schedule = (fn) =>
    new Promise((resolve, reject) => {
      queue.push(() => fn().then(resolve, reject))
      pump()
    })

  // Concurrent picker sweeps share one in-flight lookup per group.
  const groupPending = new Map()
  const groupModels = async (group, provider) => {
    let ids = state.groupModels.get(group)
    if (ids === undefined) {
      // Negative cache: a recently failed group answers empty without a
      // request until its cooldown elapses.
      const blockedUntil = state.groupFailures.get(group) ?? 0
      if (blockedUntil > Date.now()) return []
      let pending = groupPending.get(group)
      if (pending === undefined) {
        const failures = state.groupFailures
        pending = schedule(async () => {
          const token = await ensureAccess()
          const res = await siteFetch(`${SITE}/api/user/models?group=${encodeURIComponent(group)}`, {
            headers: { authorization: `Bearer ${token}`, ...attributionHeaders() },
            signal: AbortSignal.timeout(GROUP_MODELS_TIMEOUT_MS),
          })
          const body = await res.json().catch(() => null)
          if (!body?.success) {
            throw new LlmError(
              `pixel-api: model list for group "${group}" failed: ${body?.message ?? `HTTP ${res.status}`}`,
              res.status === 401 ? 'AUTH' : 'SERVER',
            )
          }
          const list = Array.isArray(body.data) ? body.data : []
          state.groupModels.set(group, list)
          failures.delete(group)
          return list
        }).catch((error) => {
          // Only record against the same session generation (teardown swaps the map).
          failures.set(group, Date.now() + GROUP_FAILURE_COOLDOWN_MS)
          throw error
        }).finally(() => groupPending.delete(group))
        groupPending.set(group, pending)
      }
      ids = await pending
    }
    const catalog = state.catalog
    const filtered = ids.filter((id) => !isExcludedModelId(id, catalog))
    const ordered = sortModelIds(filtered, catalog?.modelRank)
    return ordered.map((id) => buildModelListEntry(provider, id, catalog))
  }

  // Pricing catalog unavailable: retry the single /api/pricing call at most
  // once per CATALOG_RETRY_MS; fan out per group only for small accounts.
  let catalogRetry
  const fallbackModels = async (group, provider) => {
    if (!state.catalog && Date.now() - state.catalogFailedAt >= CATALOG_RETRY_MS && state.accessToken) {
      catalogRetry ??= fetchCatalog()
        .catch(() => null)
        .then((catalog) => {
          state.catalog = catalog
          state.catalogFailedAt = catalog ? 0 : Date.now()
        })
        .finally(() => { catalogRetry = undefined })
      await catalogRetry
    }
    const catalog = state.catalog
    if (catalog) {
      return sortModelIds(catalog.byGroup.get(group) ?? [], catalog.modelRank)
        .map((id) => buildModelListEntry(provider, id, catalog))
    }
    if (state.routes.size > FALLBACK_MAX_GROUPS) return []
    return groupModels(group, provider)
  }

  // ---- pending price-change confirmation & favorites ----------------------
  const normGroupRatioChange = (item) => ({
    group: String(item?.group ?? ''),
    displayName: String(item?.display_name || item?.group || ''),
    prevRatio: Number(item?.prev_ratio) || 0,
    currentRatio: Number(item?.current_ratio) || 0,
  })
  const normModelPriceChange = (item) => ({
    channelId: Number(item?.channel_id) || 0,
    group: String(item?.group ?? ''),
    displayName: String(item?.display_name || item?.group || ''),
    model: String(item?.model ?? ''),
    tierKey: String(item?.tier_key ?? ''),
    tierLabels: isRecord(item?.tier_labels) ? item.tier_labels : null,
    prevPrice: Number(item?.prev_price) || 0,
    prevPriceUnit: String(item?.prev_price_unit ?? ''),
    currentPrice: Number(item?.current_price) || 0,
    currentPriceUnit: String(item?.current_price_unit ?? ''),
    unitLabels: isRecord(item?.unit_labels) ? item.unit_labels : null,
    fromPlatformDefault: item?.from_platform_default === true,
  })

  const fetchPriceChanges = async (force = false) => {
    const now = Date.now()
    if (!force && state.priceChanges.updatedAt > 0 && now - state.priceChanges.updatedAt < PRICE_CHANGES_TTL_MS) {
      return state.priceChanges
    }
    if (!state.accessToken) {
      const refresh = await resolveCred(REFS.refresh)
      if (!refresh) return state.priceChanges
    }
    let token
    try {
      token = await ensureAccess()
    } catch (error) {
      state.priceChanges = { ...state.priceChanges, error: String(error?.message ?? error) }
      return state.priceChanges
    }
    const headers = { authorization: `Bearer ${token}` }
    const [ratioRes, modelRes] = await Promise.all([
      apiJson('/api/user/self/group-ratio-changes', { headers }).catch((err) => ({ error: err })),
      apiJson('/api/user/self/model-price-changes', { headers }).catch((err) => ({ error: err })),
    ])
    const errors = []
    let groupRatio = state.priceChanges.groupRatio
    if (ratioRes.error) {
      errors.push(String(ratioRes.error?.message ?? ratioRes.error))
    } else if (ratioRes.body?.success) {
      const list = Array.isArray(ratioRes.body.data?.items) ? ratioRes.body.data.items : []
      groupRatio = list.map(normGroupRatioChange).filter((x) => x.group !== '')
    } else if (ratioRes.res?.status && ratioRes.res.status !== 404) {
      errors.push(ratioRes.body?.message || `HTTP ${ratioRes.res.status}`)
    }
    let modelPrice = state.priceChanges.modelPrice
    if (modelRes.error) {
      errors.push(String(modelRes.error?.message ?? modelRes.error))
    } else if (modelRes.body?.success) {
      const list = Array.isArray(modelRes.body.data?.items) ? modelRes.body.data.items : []
      modelPrice = list.map(normModelPriceChange).filter((x) => x.group !== '' && x.model !== '')
    } else if (modelRes.res?.status && modelRes.res.status !== 404) {
      errors.push(modelRes.body?.message || `HTTP ${modelRes.res.status}`)
    }
    state.priceChanges = {
      groupRatio,
      modelPrice,
      updatedAt: Date.now(),
      error: errors.join('；'),
    }
    return state.priceChanges
  }

  const ackGroupRatioChange = async (group, ratio) => {
    const cleanGroup = String(group ?? '').trim()
    const numRatio = Number(ratio)
    if (!cleanGroup || !Number.isFinite(numRatio) || numRatio < 0) {
      return { ok: false, code: 'INVALID_PARAMS', message: '参数无效' }
    }
    const token = await ensureAccess()
    const { res, body } = await apiJson('/api/user/self/group-ratio-changes/ack', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ group: cleanGroup, ratio: numRatio }),
    })
    if (!body?.success) {
      const stale = body?.code === 'GROUP_RATIO_CHANGE_STALE'
      if (stale) await fetchPriceChanges(true).catch(() => {})
      return {
        ok: false,
        code: body?.code || 'ACK_FAILED',
        stale,
        message: body?.message || `确认分组倍率失败 (HTTP ${res.status})`,
        priceChanges: state.priceChanges,
      }
    }
    state.priceChanges = {
      ...state.priceChanges,
      groupRatio: state.priceChanges.groupRatio.filter((x) => x.group !== cleanGroup),
      updatedAt: Date.now(),
      error: '',
    }
    return { ok: true, priceChanges: state.priceChanges }
  }

  const ackModelPriceChange = async (item) => {
    const cleanGroup = String(item?.group ?? '').trim()
    const cleanModel = String(item?.model ?? '').trim()
    const numPrice = Number(item?.price)
    if (!cleanGroup || !cleanModel || !Number.isFinite(numPrice) || numPrice < 0) {
      return { ok: false, code: 'INVALID_PARAMS', message: '参数无效' }
    }
    const token = await ensureAccess()
    const payload = {
      group: cleanGroup,
      model: cleanModel,
      price: numPrice,
      ...(Number(item?.channelId) > 0 ? { channel_id: Number(item.channelId) } : {}),
      ...(isNonEmptyString(item?.tierKey) ? { tier_key: item.tierKey } : {}),
      ...(isNonEmptyString(item?.priceUnit) ? { price_unit: item.priceUnit } : {}),
    }
    const { res, body } = await apiJson('/api/user/self/model-price-changes/ack', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    })
    if (!body?.success) {
      const stale = body?.code === 'MODEL_PRICE_CHANGE_STALE'
      if (stale) await fetchPriceChanges(true).catch(() => {})
      return {
        ok: false,
        code: body?.code || 'ACK_FAILED',
        stale,
        message: body?.message || `确认模型改价失败 (HTTP ${res.status})`,
        priceChanges: state.priceChanges,
      }
    }
    const matchSame = (x) => x.group === cleanGroup && x.model === cleanModel
      && x.tierKey === String(item?.tierKey ?? '') && x.channelId === (Number(item?.channelId) || 0)
    state.priceChanges = {
      ...state.priceChanges,
      modelPrice: state.priceChanges.modelPrice.filter((x) => !matchSame(x)),
      updatedAt: Date.now(),
      error: '',
    }
    return { ok: true, priceChanges: state.priceChanges }
  }

  const ackAllPriceChanges = async () => {
    await fetchPriceChanges(false)
    const failures = []
    for (const item of [...state.priceChanges.groupRatio]) {
      const out = await ackGroupRatioChange(item.group, item.currentRatio)
      if (!out.ok) failures.push(out.message)
    }
    for (const item of [...state.priceChanges.modelPrice]) {
      const out = await ackModelPriceChange({
        group: item.group,
        channelId: item.channelId,
        model: item.model,
        tierKey: item.tierKey,
        price: item.currentPrice,
        priceUnit: item.currentPriceUnit,
      })
      if (!out.ok) failures.push(out.message)
    }
    await fetchPriceChanges(true).catch(() => {})
    return failures.length === 0
      ? { ok: true, priceChanges: state.priceChanges }
      : { ok: false, code: 'PARTIAL_ACK_FAILED', message: failures[0], priceChanges: state.priceChanges }
  }

  const toggleFavorite = async (groupKey, favorite) => {
    const cleanGroup = String(groupKey ?? '').trim()
    if (!cleanGroup) return { ok: false, code: 'INVALID_PARAMS', message: '分组标识不能为空' }
    const want = favorite === true
    const token = await ensureAccess()
    const path = `/api/room/listings/${encodeURIComponent(cleanGroup)}/favorite`
    const { res, body } = await apiJson(path, {
      method: want ? 'PUT' : 'DELETE',
      headers: {
        authorization: `Bearer ${token}`,
        ...(want ? { 'content-type': 'application/json' } : {}),
      },
      ...(want ? { body: '{}' } : {}),
    })
    if (!body?.success) {
      return { ok: false, code: body?.code || 'FAVORITE_FAILED', message: body?.message || `收藏操作失败 (HTTP ${res.status})` }
    }
    const routeId = `${ROUTE_PREFIX}${cleanGroup}`
    const meta = state.groupMeta.get(routeId)
    if (meta) meta.isFavorited = want
    return { ok: true, group: cleanGroup, isFavorited: want }
  }

  // Request images come from the durable attachment service the same way the
  // shipped pi-ai adapter reads them: one bounded normalized version per
  // retained image, base64 inlined into the data URL. Every request gets a
  // reader, so the service is looked up only when an image is read: a profile
  // that does not mount it still sends text-only requests.
  const images = () => {
    const cache = new Map()
    return {
      async read(ref) {
        const store = ctx.get('attachments')
        if (store === undefined || typeof store.readImageRequest !== 'function') {
          throw new LlmError(
            'pixel-api: image input needs the attachment service, which this profile does not mount',
            'UNSUPPORTED_CONTENT',
          )
        }
        const key = ref.attachmentId
        let pending = cache.get(key)
        if (pending === undefined) {
          const target = imageTarget(ref)
          trace('image target', { size: `${target.width}x${target.height}`, maxBytes: target.maxBytes,
            source: `${ref?.width ?? '?'}x${ref?.height ?? '?'}`, mediaType: ref?.mediaType })
          pending = store.readImageRequest(ref, target).catch((error) => {
            cache.delete(key)
            trace('image FAILED', String(error?.message ?? error).slice(0, 200))
            throw new LlmError(
              `pixel-api: cannot prepare image ${String(key).slice(0, 16)}: ${error?.message ?? error}`,
              'UNSUPPORTED_CONTENT',
              { cause: error },
            )
          })
          cache.set(key, pending)
        }
        return pending
      },
      access(ref) {
        if (typeof resolveImageAttachmentAccess !== 'function') return undefined
        const store = ctx.get('attachments')
        const fs = ctx.get('fs')
        if (!store || typeof store.imageHostPath !== 'function' || !fs || typeof fs.processPathFromHostPath !== 'function') {
          return undefined
        }
        try {
          return resolveImageAttachmentAccess(store, (hostPath) => fs.processPathFromHostPath(hostPath), ref)
        } catch {
          return undefined
        }
      },
    }
  }

  const markRejectedOpenAiReplays = (tokens) => {
    for (const token of tokens ?? []) {
      if (typeof token !== 'string' || token.length === 0) continue
      state.rejectedOpenAiReplays.add(token)
      if (state.rejectedOpenAiReplays.size > 2000) {
        const oldest = state.rejectedOpenAiReplays.values().next().value
        state.rejectedOpenAiReplays.delete(oldest)
      }
    }
  }

  const adapter = new PixelAdapter({
    routes: () => state.routes,
    catalog: () => state.catalog,
    contextWindow: contextWindowOf,
    openaiReasoningReplay: openaiReasoningReplayOf,
    rejectedOpenAiReplays: () => state.rejectedOpenAiReplays,
    markRejectedOpenAiReplays,
    groupModels,
    fallbackModels,
    images,
    ensureAccess,
    // A chat request's token the site turned down. On the session chain like
    // every other session change, so a reconcile in flight keeps the token it
    // checked, and only that token is dropped: one another request has
    // obtained since stays.
    invalidateAccess: (token) => enqueue(async () => {
      if (state.accessToken !== token) return
      state.accessToken = ''
      state.accessExpiresAt = 0
    }),
    onPriceConfirmationRequired: () => {
      state.priceChanges = { ...state.priceChanges, updatedAt: 0 }
    },
  })

  // Optional local HTTP bridge for the browser half (rich group metadata,
  // pending price-change confirmation, favorite toggles, SMS login, and
  // user-driven slider captcha). Never exposes secrets; headless/CLI profiles
  // without webServer simply skip mounting it.
  const sendBridgeJson = (res, status, payload) => {
    if (res.headersSent) return
    const text = JSON.stringify(payload)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': Buffer.byteLength(text),
    })
    res.end(text)
  }
  const sameOriginRequest = (req) => {
    const origin = req.headers?.origin
    if (!origin) return true
    const host = req.headers?.host
    if (!host) return false
    try {
      return new URL(String(origin)).host.toLowerCase() === String(host).toLowerCase()
    } catch {
      return false
    }
  }
  const readBridgeJsonBody = (req) => new Promise((resolve, reject) => {
    const chunks = []
    let bytes = 0
    req.on('data', (chunk) => {
      bytes += chunk.length
      if (bytes > BRIDGE_MAX_BODY_BYTES) {
        reject(new Error('请求体过大'))
        req.destroy?.()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/, '').trim()
        resolve(raw ? JSON.parse(raw) : {})
      } catch {
        reject(new Error('请求体不是合法 JSON'))
      }
    })
    req.on('error', reject)
  })

  const handleBridgeMeta = async (req, res) => {
    if (req.method !== 'GET') {
      res.setHeader('allow', 'GET')
      sendBridgeJson(res, 405, { ok: false, message: 'Method Not Allowed' })
      return
    }
    if (!sameOriginRequest(req)) {
      sendBridgeJson(res, 403, { ok: false, message: 'Forbidden' })
      return
    }
    try {
      const url = new URL(req.url || BRIDGE_META_PATH, 'http://127.0.0.1')
      const refreshPrices = url.searchParams.get('refreshPrices') === '1'
      const refreshSite = url.searchParams.get('refreshSite') === '1'
      const status = await loadSiteStatus(refreshSite).catch(() => null)
      const signedIn = state.accessToken !== '' || Boolean(await resolveCred(REFS.refresh))
      if (signedIn && (refreshPrices || state.priceChanges.updatedAt === 0 || Date.now() - state.priceChanges.updatedAt >= PRICE_CHANGES_TTL_MS)) {
        await fetchPriceChanges(refreshPrices).catch(() => {})
      }
      pruneChallenges()
      const groups = Object.fromEntries(state.groupMeta.entries())
      const imageModels = state.catalog?.imageModes ? [...state.catalog.imageModes.keys()] : []
      sendBridgeJson(res, 200, {
        ok: true,
        data: {
          authState: sectionOf().auth?.state || 'none',
          site: status?.flags ?? DEFAULT_SITE_FLAGS,
          groups,
          imageModels,
          priceChanges: state.priceChanges,
          pendingSlider: state.pendingSlider?.challenge ?? null,
        },
      })
    } catch (error) {
      sendBridgeJson(res, 500, { ok: false, message: String(error?.message ?? error) })
    }
  }

  const handleBridgeAction = async (req, res) => {
    if (req.method !== 'POST') {
      res.setHeader('allow', 'POST')
      sendBridgeJson(res, 405, { ok: false, message: 'Method Not Allowed' })
      return
    }
    if (!sameOriginRequest(req)) {
      sendBridgeJson(res, 403, { ok: false, message: 'Forbidden' })
      return
    }
    const contentType = String(req.headers?.['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
    if (contentType !== 'application/json') {
      sendBridgeJson(res, 415, { ok: false, message: 'Content-Type must be application/json' })
      return
    }
    if (String(req.headers?.[BRIDGE_HEADER] ?? '').trim().toLowerCase() !== BRIDGE_HEADER_VALUE) {
      sendBridgeJson(res, 403, { ok: false, message: 'Missing required header' })
      return
    }
    let body
    try {
      body = await readBridgeJsonBody(req)
    } catch (error) {
      sendBridgeJson(res, 400, { ok: false, message: String(error?.message ?? error) })
      return
    }
    try {
      switch (body?.action) {
        case 'sms-send': {
          const result = await sendSmsCode(body.phone, { captchaToken: body.captchaToken })
          sendBridgeJson(res, 200, result)
          return
        }
        case 'sms-login': {
          const result = await loginBySms(body.phone, body.code, { captchaToken: body.captchaToken })
          sendBridgeJson(res, 200, result)
          return
        }
        case 'captcha-verify': {
          const verified = await verifySliderChallenge({
            challengeId: body.challengeId,
            sliderX: body.sliderX,
            track: body.track,
          })
          sendBridgeJson(res, 200, { ok: true, ...verified })
          return
        }
        case 'captcha-refresh': {
          const scene = String(body.scene ?? 'login')
          if (scene !== 'login' && scene !== 'login_sms' && scene !== 'sms_verification') {
            sendBridgeJson(res, 400, { ok: false, message: '无效的验证场景' })
            return
          }
          const cap = await solveCaptchaOrRequestSlider(scene)
          if (cap.slider) {
            if (scene === 'login') {
              state.pendingSlider = { scene: 'login', challenge: cap.slider, expiresAt: cap.slider.expiresAt }
            }
            sendBridgeJson(res, 200, { ok: true, mode: 'slider', challenge: cap.slider })
            return
          }
          if (scene === 'login' && cap.token) {
            state.readyCaptchaTokens.set('login', { token: cap.token, expiresAt: Date.now() + 120_000 })
            state.pendingSlider = null
          }
          sendBridgeJson(res, 200, { ok: true, mode: 'pow', token: cap.token })
          return
        }
        case 'refresh-prices': {
          const priceChanges = await fetchPriceChanges(true)
          sendBridgeJson(res, 200, { ok: true, priceChanges })
          return
        }
        case 'ack-group-ratio': {
          sendBridgeJson(res, 200, await ackGroupRatioChange(body.group, body.ratio))
          return
        }
        case 'ack-model-price': {
          sendBridgeJson(res, 200, await ackModelPriceChange(body))
          return
        }
        case 'ack-all-prices': {
          sendBridgeJson(res, 200, await ackAllPriceChanges())
          return
        }
        case 'toggle-favorite': {
          sendBridgeJson(res, 200, await toggleFavorite(body.group, body.favorite))
          return
        }
        default:
          sendBridgeJson(res, 400, { ok: false, message: '未知操作' })
      }
    } catch (error) {
      sendBridgeJson(res, 200, { ok: false, code: 'ACTION_FAILED', message: String(error?.message ?? error) })
    }
  }

  ctx.inject(['webServer'], (wctx) => {
    if (typeof wctx.webServer?.register !== 'function') return
    wctx.effect(
      () => wctx.webServer.register({ kind: 'exact', path: BRIDGE_META_PATH, handler: handleBridgeMeta }),
      'pixel-api: bridge meta',
    )
    wctx.effect(
      () => wctx.webServer.register({ kind: 'exact', path: BRIDGE_ACTION_PATH, handler: handleBridgeAction }),
      'pixel-api: bridge action',
    )
  })

  // Suppress the auto-generated form — the settings.section slot renders its own UI.
  ctx.inject(['settings'], (sctx) => {
    sctx.effect(() => sctx.settings.configure({ auto: false }, ctx.fiber))
  })

  // Volatile commits fire loader/volatile-update on this fiber; credential
  // writes fire reference/record events. Both drive the same reconcile.
  ctx.on('loader/volatile-update', () => {
    reconcile()
    reconcileUpdate()
  })
  ctx.on('credentials/reference-updated', (ref) => {
    // An explicit password (re)entry from the settings page is a deliberate
    // user retry — lift the automatic-login backoff for it.
    if (ref === REFS.password) {
      loginGuard.key = ''
      loginGuard.failures = 0
      loginGuard.until = 0
    }
    if (OWN_REFS.has(ref)) reconcile()
  })
  ctx.on('credentials/record-updated', () => reconcile())

  reconcile()
  reconcileUpdate()
}
