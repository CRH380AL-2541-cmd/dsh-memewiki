/**
 * dsh-memewiki —— 梗百科（源自 thawline/dsh-memewiki v0.1.20；上游最初从 AstrBot 插件移植）
 *
 * 三件事：
 *   1. 内置 6792 条梗 / 黑话词库（data/memes.db，SQLite，只读）——本地查，毫秒级
 *   2. LLM 工具 search_meme_wiki —— 模型没把握时自己查
 *   3. 自动预查 —— 用户消息像问梗时，先把词条查好塞进系统提示，别让模型硬猜
 *
 * 词库默认不进上下文：只在真相问梗时注入**那一条**（几百字）。
 */
import { existsSync, appendFileSync, readFileSync, writeFileSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn } from 'node:child_process'

function 自检(message) {
  try {
    const home = process.env.DSH_HOME || join(homedir(), '.dsh')
    appendFileSync(join(home, 'memewiki.log'), `[${new Date().toISOString()}] ${message}\n`)
  } catch (e) { /* ignore */ }
}

// Node 22.5+ 自带 SQLite；没有就降级成「只有工具、没有词库」
let DatabaseSync = null
try {
  ;({ DatabaseSync } = await import('node:sqlite'))
} catch (e) {
  console.warn('[memewiki] 这台 Node 没有 node:sqlite：' + (e && e.message))
}

export const name = 'memewiki'
export const inject = ['tools', 'systemPrompt', 'webServer']

const 插件根 = dirname(dirname(fileURLToPath(import.meta.url)))
const 词库文件 = join(插件根, 'data', 'memes.db')

// 插件自己的版本号（从 package.json 读，改 package.json 就跟着变）
const 当前版本 = (() => {
  try {
    return String(JSON.parse(readFileSync(join(插件根, 'package.json'), 'utf8')).version || '0.0.0')
  } catch (e) { return '0.0.0' }
})()

const 远端清单 = 'https://raw.githubusercontent.com/CRH380AL-2541-cmd/dsh-memewiki/main/package.json'
const 仓库地址 = 'https://github.com/CRH380AL-2541-cmd/dsh-memewiki'

function 拆版本(v) {
  return String(v || '').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0)
}

/** 比较两个语义化版本：a>b 返回正数，相等 0 */
function 比版本(a, b) {
  const x = 拆版本(a)
  const y = 拆版本(b)
  for (let i = 0; i < 3; i++) {
    const d = (x[i] || 0) - (y[i] || 0)
    if (d) return d
  }
  return 0
}

// ---------- 配置（存在 ~/.dsh/memewiki.json，改完不用重启） ----------

const 配置目录 = process.env.DSH_HOME || join(homedir(), '.dsh')
const 配置文件 = join(配置目录, 'memewiki.json')
const 默认配置 = {
  自动思考梗: true,
  自动联网搜索: true, // 本地查不到时联网搜一条（工具里等结果；预查是后台补，下轮命中）
  自动采集: false, // 定时把词库跟站点对一遍（只补新，不动已有）
  采集间隔小时: 24,
  主动玩梗: 2, // 0 关 / 1 偶尔提一句 / 2 自然融入（默认）
  串子开关: false,
  串子程度: 50,
  提交昵称: '大肥鱼',
  联系方式: '',
}

// ---------- 词库在线更新（设置页「更新词库」按钮） ----------
//
// 同步脚本是独立进程：翻 cnmeme.wiki 全站列表，只补本地没有的词条
// （--no-existing，不覆盖你手改过的）。跑一次 4–5 分钟，所以异步跑、轮询状态。

const 同步状态 = {
  状态: 'idle', // idle | running | done | error
  开始于: '',
  结束于: '',
  输出: [],
  新增: 0,
  更新: 0,
  总数: 0,
  错误: '',
}

let 同步子进程 = null
let 同步看门狗 = null

// 采集内核：脚本目录下的 scripts/lib/collector.mjs。命令行同步和运行期联网补词共用
// 同一份「翻列表 / 拉详情 / 拆 HTML / 只插新」的实现，别在两处各写一遍。
let 采集内核 = null
let 采集内核加载 = null

function 载入采集内核() {
  if (采集内核) return Promise.resolve(采集内核)
  if (!采集内核加载) {
    采集内核加载 = import(pathToFileURL(join(插件根, 'scripts', 'lib', 'collector.mjs')).href)
      .then((m) => (采集内核 = m))
      .catch((e) => {
        采集内核加载 = null
        自检('采集内核加载失败：' + ((e && e.message) || e))
        throw e
      })
  }
  return 采集内核加载
}

// 同一条词正在后台补，别重复发请求
const 补词中 = new Set()
let 定时采集计时 = null

function 采集间隔小时() {
  const n = Number(读配置().采集间隔小时)
  return Number.isFinite(n) && n > 0 ? Math.max(1, Math.min(24 * 30, Math.round(n))) : 24
}

/** 词库上次构建距今几小时；没有 meta / 打不开就当很旧，让采集能跑起来 */
function 图库年龄小时() {
  try {
    const conn = 开词库()
    if (!conn) return Infinity
    const meta = conn.prepare("SELECT value FROM meta WHERE key = 'built_at'").get()
    const t = meta ? Date.parse(String(meta.value || '').replace(' ', 'T')) : NaN
    if (!Number.isFinite(t)) return Infinity
    return (Date.now() - t) / 3600000
  } catch (e) {
    return Infinity
  }
}

/**
 * 定时自动采集：每分钟看一眼，词库比「采集间隔小时」旧就起一次同步。
 * 走的是设置页「更新词库」同一条路（sync-cnmeme.mjs --no-existing），天生只补新、
 * 不碰已有条目，所以自动跑也不会覆盖手工改过的东西。
 */
function 安排自动采集() {
  if (定时采集计时) {
    clearInterval(定时采集计时)
    定时采集计时 = null
  }
  if (读配置().自动采集 !== true) return
  定时采集计时 = setInterval(() => {
    try {
      if (读配置().自动采集 !== true) return 安排自动采集()
      if (同步状态.状态 === 'running') return
      const 间隔 = 采集间隔小时()
      if (图库年龄小时() < 间隔) return
      const r = 启动同步()
      if (r.ok) 自检('自动采集开始（间隔 ' + 间隔 + ' 小时，上次构建 ' + 采集间隔小时() + ' 小时前）')
    } catch (e) {
      自检('自动采集出错：' + ((e && e.message) || e))
    }
  }, 60 * 1000)
  if (定时采集计时.unref) 定时采集计时.unref()
}

function 现在文本() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
    p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
}

/** 找独立 node：Electron 主进程的 process.execPath 是主程序，跑不了 .mjs */
function 找独立Node() {
  if (!process.versions || !process.versions.electron) return process.execPath
  try {
    const 运行时根 = join(配置目录, 'dsh-runtimes')
    if (existsSync(运行时根)) {
      for (const 目录 of readdirSync(运行时根)) {
        const 候选 = join(运行时根, 目录, 'dependencies', 'node', 'bin',
          process.platform === 'win32' ? 'node.exe' : 'node')
        if (existsSync(候选)) return 候选
      }
    }
  } catch (e) { /* 扫不到就用 ELECTRON_RUN_AS_NODE 兜底 */ }
  return null
}

function 推同步输出(行) {
  const 文本 = String(行 == null ? '' : 行).trimEnd()
  if (!文本) return
  同步状态.输出.push(文本)
  if (同步状态.输出.length > 80) 同步状态.输出.splice(0, 同步状态.输出.length - 80)
}

/** 从脚本输出里抠结果：「完成：6696 → 6700 条（新增 4，更新 0）」 */
function 读同步输出(行) {
  const m = /完成：(\d+) → (\d+) 条（新增 (\d+)，更新 (\d+)/.exec(行)
  if (m) {
    同步状态.总数 = Number(m[2])
    同步状态.新增 = Number(m[3])
    同步状态.更新 = Number(m[4])
  }
}

function 结束同步(码, 错误文本) {
  if (同步状态.状态 !== 'running') return
  if (同步看门狗) { clearTimeout(同步看门狗); 同步看门狗 = null }
  同步子进程 = null
  同步状态.结束于 = 现在文本()
  if (码 === 0) {
    同步状态.状态 = 'done'
    自检(`词库同步完成：新增 ${同步状态.新增}，更新 ${同步状态.更新}，现共 ${同步状态.总数} 条`)
  } else {
    同步状态.状态 = 'error'
    同步状态.错误 = 错误文本 || `同步进程退出码 ${码}`
    自检('词库同步失败：' + 同步状态.错误)
  }
}

function 启动同步() {
  if (同步子进程 || 同步状态.状态 === 'running') return { ok: false, error: '已经在同步了，等它跑完' }
  const 脚本 = join(插件根, 'scripts', 'sync-cnmeme.mjs')
  if (!existsSync(脚本)) return { ok: false, error: '找不到同步脚本：' + 脚本 }
  const 解释器 = 找独立Node()
  const 环境 = { ...process.env }
  if (!解释器) 环境.ELECTRON_RUN_AS_NODE = '1'

  同步状态.状态 = 'running'
  同步状态.开始于 = 现在文本()
  同步状态.结束于 = ''
  同步状态.输出 = []
  同步状态.新增 = 0
  同步状态.更新 = 0
  同步状态.总数 = 0
  同步状态.错误 = ''

  try {
    同步子进程 = spawn(解释器 || process.execPath, [脚本, '--no-existing'], {
      cwd: 插件根,
      env: 环境,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (e) {
    同步子进程 = null
    同步状态.状态 = 'error'
    同步状态.错误 = '起不来同步进程：' + ((e && e.message) || e)
    return { ok: false, error: 同步状态.错误 }
  }

  const 收 = (块) => {
    for (const 行 of String(块).split(/\r?\n/)) {
      推同步输出(行)
      读同步输出(行)
    }
  }
  同步子进程.stdout.on('data', 收)
  同步子进程.stderr.on('data', 收)
  同步子进程.on('error', (e) => {
    推同步输出('进程错误：' + ((e && e.message) || e))
    结束同步(-1, '同步进程出错：' + ((e && e.message) || e))
  })
  同步子进程.on('close', (码) => { 结束同步(码, 码 === 0 ? '' : `同步进程退出码 ${码}`) })
  同步看门狗 = setTimeout(() => {
    if (同步子进程) {
      推同步输出('超过 45 分钟还没跑完，掐掉。')
      try { 同步子进程.kill() } catch (e) { /* ignore */ }
      结束同步(-2, '同步超时（45 分钟）')
    }
  }, 45 * 60 * 1000)

  自检('开始同步词库（只加新）')
  return { ok: true, 状态: 'running' }
}

let 配置缓存 = null
let 配置缓存时间 = 0

function 读配置() {
  const now = Date.now()
  if (配置缓存 && now - 配置缓存时间 < 3000) return 配置缓存
  let 配置 = { ...默认配置 }
  try {
    if (existsSync(配置文件)) {
      const 原文 = JSON.parse(readFileSync(配置文件, 'utf8'))
      if (原文 && typeof 原文 === 'object' && !Array.isArray(原文)) 配置 = { ...默认配置, ...原文 }
    }
  } catch (e) { /* 文件坏了就当默认 */ }
  配置缓存 = 配置
  配置缓存时间 = now
  return 配置
}

function 写配置(patch) {
  const 当前 = 读配置()
  const 下一个 = {
    自动思考梗: typeof patch?.自动思考梗 === 'boolean' ? patch.自动思考梗 : 当前.自动思考梗 !== false,
    自动联网搜索: typeof patch?.自动联网搜索 === 'boolean' ? patch.自动联网搜索 : 当前.自动联网搜索 !== false,
    自动采集: typeof patch?.自动采集 === 'boolean' ? patch.自动采集 : 当前.自动采集 === true,
    采集间隔小时: Number.isFinite(Number(patch?.采集间隔小时))
      ? Math.max(1, Math.min(24 * 30, Math.round(Number(patch.采集间隔小时))))
      : (Number.isFinite(Number(当前.采集间隔小时))
        ? Math.max(1, Math.min(24 * 30, Math.round(Number(当前.采集间隔小时))))
        : 24),
    主动玩梗: Number.isFinite(Number(patch?.主动玩梗))
      ? Math.max(0, Math.min(2, Math.round(Number(patch.主动玩梗))))
      : (Number.isFinite(Number(当前.主动玩梗)) ? Math.max(0, Math.min(2, Math.round(Number(当前.主动玩梗)))) : 2),
    串子开关: typeof patch?.串子开关 === 'boolean' ? patch.串子开关 : 当前.串子开关 === true,
    串子程度: Number.isFinite(Number(patch?.串子程度))
      ? Math.max(0, Math.min(100, Math.round(Number(patch.串子程度))))
      : (Number.isFinite(Number(当前.串子程度)) ? Math.max(0, Math.min(100, Math.round(Number(当前.串子程度)))) : 50),
    提交昵称: typeof patch?.提交昵称 === 'string' && patch.提交昵称.trim()
      ? patch.提交昵称.trim().slice(0, 40)
      : (typeof 当前.提交昵称 === 'string' && 当前.提交昵称.trim() ? 当前.提交昵称 : 默认配置.提交昵称),
    联系方式: typeof patch?.联系方式 === 'string'
      ? patch.联系方式.trim().slice(0, 200)
      : (typeof 当前.联系方式 === 'string' ? 当前.联系方式 : ''),
  }
  try {
    writeFileSync(配置文件, JSON.stringify(下一个, null, 2), 'utf8')
  } catch (e) {
    自检('写配置失败：' + (e && e.message))
  }
  配置缓存 = 下一个
  配置缓存时间 = Date.now()
  return 下一个
}

// ---------- 反馈给梗维基（cnmeme.wiki） ----------
//
// 用户同意后，把他对某条梗的纠正提交到梗维基。走它的第三方提交接口：
// 领凭证（clients）→ 提交（entry-requests，Bearer + 幂等键）→ 记录在本地。
// token 只存在 ~/.dsh/memewiki-feedback.json，不写日志、不进上下文、不传给模型。

const 反馈根 = 'https://cnmeme.wiki/api/v1/integrations'
const 反馈文件 = join(配置目录, 'memewiki-feedback.json')

function 读反馈() {
  try {
    if (existsSync(反馈文件)) {
      const 原文 = JSON.parse(readFileSync(反馈文件, 'utf8'))
      if (原文 && typeof 原文 === 'object' && !Array.isArray(原文)) return 原文
    }
  } catch (e) { 自检('读反馈文件失败：' + (e && e.message)) }
  return { 凭证: null, 提交记录: [], 实例id: '' }
}

function 写反馈(数据) {
  try {
    writeFileSync(反馈文件, JSON.stringify(数据, null, 2), 'utf8')
  } catch (e) { 自检('写反馈文件失败：' + (e && e.message)) }
}

function 反馈请求(路径, 选项) {
  return fetch(反馈根 + 路径, {
    ...(选项 || {}),
    headers: {
      'user-agent': 'CNMemeWikiPlugin/1.0',
      ...((选项 && 选项.headers) || {}),
    },
    signal: AbortSignal.timeout(20000),
  }).then(async (r) => {
    let 数据 = null
    try { 数据 = await r.json() } catch (e) { /* 非 JSON 响应 */ }
    return { 状态: r.status, 数据 }
  })
}

function 反馈错误说明(r) {
  const d = r && r.数据
  if (d && d.detail) {
    if (Array.isArray(d.detail)) return d.detail.map((x) => x.msg || JSON.stringify(x)).join('；')
    if (typeof d.detail === 'string') return d.detail
  }
  if (d && d.error) return String(d.error)
  return `HTTP ${r ? r.状态 : '?'}`
}

// 领凭证：用户不用注册网站，插件拿一个 contact + 昵称去换一个 90 天的 token
async function 领反馈凭证() {
  const 配置 = 读配置()
  const 联系方式 = String(配置.联系方式 || '').trim()
  if (!联系方式) return { ok: false, error: '先在设置页填一个联系方式（只用于领凭证，不公开）' }

  const 反馈 = 读反馈()
  if (!反馈.实例id) 反馈.实例id = 'dsh-' + Math.random().toString(36).slice(2, 10)

  const r = await 反馈请求('/clients', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      platform: 'dsh',
      client_id: 反馈.实例id,
      name: String(配置.提交昵称 || '大肥鱼').trim().slice(0, 100) || '大肥鱼',
      contact: 联系方式.slice(0, 200),
      plugin_name: 'dsh-memewiki',
      plugin_version: 当前版本,
      homepage: 仓库地址,
    }),
  })

  if (r.状态 !== 201 || !r.数据 || !r.数据.token) {
    return { ok: false, error: '领凭证失败：' + 反馈错误说明(r) }
  }

  反馈.凭证 = {
    token: r.数据.token,
    client_id: r.数据.client_id,
    expires_at: r.数据.expires_at,
    领证于: 现在文本(),
  }
  写反馈(反馈)
  自检('反馈凭证领好了，有效期到 ' + r.数据.expires_at)
  return { ok: true, 有效期: r.数据.expires_at || '' }
}

// 从梗维基拉词条原文（公开接口，不用凭证）
async function 拉词条详情(slug) {
  try {
    const r = await fetch('https://cnmeme.wiki/api/v1/public/memes/' + encodeURIComponent(slug), {
      headers: { 'user-agent': 'CNMemeWikiPlugin/1.0' },
      signal: AbortSignal.timeout(20000),
    })
    if (!r.ok) return null
    const d = await r.json()
    return d && d.item ? d.item : d
  } catch (e) {
    自检('拉词条原文失败：' + (e && e.message))
    return null
  }
}

function 解码实体(s) {
  return String(s || '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
}

function 内联转Markdown(t) {
  let s = String(t || '')
  s = s.replace(/<strong[^>]*>([\s\S]*?)<\/strong>/gi, '**$1**')
  s = s.replace(/<b[^>]*>([\s\S]*?)<\/b>/gi, '**$1**')
  s = s.replace(/<em[^>]*>([\s\S]*?)<\/em>/gi, '*$1*')
  s = s.replace(/<a[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, '[$2]($1)')
  s = s.replace(/<br\s*\/?>/gi, '\n')
  s = s.replace(/<[^>]+>/g, '')
  return 解码实体(s).trim()
}

// 网站的 content_html 转 Markdown：标题、段落、列表、引用、加粗、链接够用就行
function html转Markdown(html) {
  let s = String(html || '')
  s = s.replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, n, t) => '\n' + '#'.repeat(Number(n)) + ' ' + 内联转Markdown(t) + '\n\n')
  s = s.replace(/<blockquote[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, t) => '\n> ' + 内联转Markdown(t).replace(/\n/g, '\n> ') + '\n\n')
  s = s.replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, (_m, t) => '- ' + 内联转Markdown(t) + '\n')
  s = s.replace(/<\/?(ul|ol)[^>]*>/gi, '\n')
  s = s.replace(/<p[^>]*>([\s\S]*?)<\/p>/gi, (_m, t) => 内联转Markdown(t) + '\n\n')
  s = s.replace(/<[^>]+>/g, '')
  s = 解码实体(s)
  return s.replace(/\n{3,}/g, '\n\n').trim()
}

// 在指定小节末尾追加一段（没有这一节就新建一节）
function 追加小节(正文, 小节名, 内容) {
  const 标题行 = '## ' + 小节名
  const 行们 = String(正文 || '').split('\n')
  const 起始 = 行们.findIndex((l) => l.trim() === 标题行)
  if (起始 === -1) {
    return (String(正文 || '').trim() ? String(正文).trim() + '\n\n' : '') + 标题行 + '\n\n' + 内容.trim() + '\n'
  }
  let 结束 = 行们.length
  for (let i = 起始 + 1; i < 行们.length; i++) {
    if (/^#{1,2}\s/.test(行们[i])) { 结束 = i; break }
  }
  const 前 = 行们.slice(0, 结束).join('\n').replace(/\n+$/, '')
  const 后 = 行们.slice(结束).join('\n').replace(/^\n+/, '')
  return 前 + '\n\n' + 内容.trim() + (后 ? '\n\n' + 后 : '\n')
}

// 把本地词条拼成梗维基的正文（## 小节），给设置页的「上传」用
function 本地词条转Markdown(行) {
  const 段 = []
  const 来源 = String((行 && 行.origin) || '').trim()
  const 用法 = String((行 && 行.usage) || '').trim()
  if (来源) 段.push('## 来源\n\n' + 来源)
  if (用法) 段.push('## 用法\n\n' + 用法)
  const 其他 = String((行 && 行.other) || '').trim()
  if (其他) {
    for (const 块 of 其他.split(/\n{2,}/)) {
      const 行们 = 块.split('\n')
      const 标题 = String(行们.shift() || '').trim()
      const 内容 = 行们.join('\n').trim()
      if (!标题) continue
      段.push(内容 ? '## ' + 标题 + '\n\n' + 内容 : '## ' + 标题)
    }
  }
  return 段.join('\n\n').slice(0, 20000)
}

// 提交纠正：只给要追加的那段，插件自己读原文、拼好整篇再提交
async function 提交反馈(参数) {
  const 反馈 = 读反馈()
  const 凭证 = 反馈.凭证
  if (!凭证 || !凭证.token) return { ok: false, error: '还没领凭证：先去设置页点「连接梗维基」' }

  const 标题 = String(参数?.title || '').trim()
  const 理由 = String(参数?.reason || '').trim()
  const 追加 = String(参数?.addition || '').trim()
  const 整篇 = String(参数?.content_md || '').trim()
  if (!标题) return { ok: false, error: '缺梗名（title）' }
  if (!理由) return { ok: false, error: '缺理由（reason）' }
  if (!追加 && !整篇) return { ok: false, error: '缺要加的内容（addition）' }

  // 只认精确标题：模糊匹配可能落到别的词条上，改错东西比不提交更糟
  const conn = 开词库()
  if (!conn) return { ok: false, error: '词库打不开' }
  const 行 = conn.prepare('SELECT * FROM memes WHERE title = ?').get(标题)
  if (!行) return { ok: false, error: `词库里没有「${标题}」（标题要跟词库完全一致）` }
  const slug = String(行.slug || '').trim()
  if (!slug) return { ok: false, error: '这条词条没有 slug，提交不了（可能不是从梗维基同步来的）' }

  // 正文：给了整篇就直接用；否则拉原文、只把 addition 追加到指定小节
  let 新正文 = 整篇
  if (!新正文) {
    const 详情 = await 拉词条详情(slug)
    if (!详情 || !详情.content_html) return { ok: false, error: '拉不到梗维基上的原文，没法在原文上追加' }
    const 原正文 = html转Markdown(详情.content_html)
    const 小节名 = String(参数?.section || '用法').trim() || '用法'
    新正文 = 追加小节(原正文, 小节名, 追加)
  }

  const changes = { content_md: 新正文.slice(0, 20000) }
  if (Array.isArray(参数.aliases) && 参数.aliases.length) {
    changes.aliases = 参数.aliases.slice(0, 30).map((x) => String(x))
  }
  if (Array.isArray(参数.keywords) && 参数.keywords.length) {
    changes.keywords = 参数.keywords.slice(0, 30).map((x) => String(x))
  }

  const r = await 反馈请求('/entry-requests', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: 'Bearer ' + 凭证.token,
      'idempotency-key': 'dsh-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8),
    },
    body: JSON.stringify({
      kind: 'edit',
      entry_slug: slug,
      changes,
      reason: 理由.slice(0, 2000),
    }),
  })

  if (r.状态 !== 202 || !r.数据) {
    if (r.状态 === 401) {
      反馈.凭证 = null
      写反馈(反馈)
      return { ok: false, error: '凭证失效了（或过期），去设置页点「连接梗维基」重新领一个' }
    }
    return { ok: false, error: '提交失败：' + 反馈错误说明(r) }
  }

  const 记录 = {
    时间: 现在文本(),
    标题,
    slug,
    请求id: r.数据.request_id,
    状态: r.数据.status,
  }
  反馈.提交记录 = [记录, ...(Array.isArray(反馈.提交记录) ? 反馈.提交记录 : [])].slice(0, 50)
  写反馈(反馈)
  自检(`反馈提交了：${标题}（${记录.请求id}）`)
  return { ok: true, 请求id: 记录.请求id, status: 记录.状态 }
}

// 提交记录里的状态只是提交那一刻的快照，过两天会过期——问站点要一遍最新的
async function 刷新反馈状态() {
  const 反馈 = 读反馈()
  const 凭证 = 反馈.凭证
  if (!凭证 || !凭证.token) return { ok: false, error: '还没领凭证' }
  const 记录们 = Array.isArray(反馈.提交记录) ? 反馈.提交记录 : []
  const 待查 = 记录们
    .filter((r) => r && r.请求id && !['approved', 'rejected'].includes(String(r.状态 || '')))
    .slice(0, 10)
  if (!待查.length) return { ok: true, 更新: 0 }
  let 更新 = 0
  for (const 记录 of 待查) {
    const r = await 反馈请求('/requests/' + encodeURIComponent(记录.请求id), {
      headers: { authorization: 'Bearer ' + 凭证.token },
    })
    if (r.状态 === 200 && r.数据 && r.数据.status) {
      if (记录.状态 !== r.数据.status) 更新++
      记录.状态 = r.数据.status
      记录.审核 = r.数据.review_note || ''
    }
  }
  写反馈(反馈)
  return { ok: true, 更新 }
}

// ---------- 词库 ----------

let db = null
let 词库加载过 = false

function 开词库() {
  if (词库加载过) return db
  词库加载过 = true
  try {
    if (!existsSync(词库文件)) return db
    if (!DatabaseSync) return db
    // 只读打开；Node 24 自带 node:sqlite，不用装驱动
    db = new DatabaseSync(词库文件, { readOnly: true })
  } catch (e) {
    console.warn('[memewiki] 打开词库失败：' + (e && e.message))
    db = null
  }
  return db
}

// 设置页要能往里加/改词条，需要一条可写连接（懒开、失败不影响只读查询）
let 写库连接 = null
let 写库开过 = false

function 开写库() {
  if (写库开过) return 写库连接
  写库开过 = true
  try {
    if (!existsSync(词库文件) || !DatabaseSync) return null
    写库连接 = new DatabaseSync(词库文件)
    // 采集日志表：老库里没有就建，别等第一次采集才有。只加表，不动 memes。
    try {
      写库连接.exec('CREATE TABLE IF NOT EXISTS collect_log (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, at TEXT, via TEXT, note TEXT)')
      写库连接.exec('CREATE INDEX IF NOT EXISTS collect_log_at ON collect_log (at)')
    } catch (e) { console.warn('[memewiki] 建采集日志表失败：' + (e && e.message)) }
  } catch (e) {
    console.warn('[memewiki] 打开可写词库失败：' + (e && e.message))
    写库连接 = null
  }
  return 写库连接
}

/** 只认完整梗名：消息里必须出现完整标题；反过来（消息是标题前缀）不算 */
function 查词库(query) {
  const q = String(query || '').trim()
  if (!q) return null
  const conn = 开词库()
  if (!conn) return null
  try {
    // 1) 完全一样
    const exact = conn.prepare('SELECT * FROM memes WHERE title = ?').get(q)
    if (exact) return exact
    // 1.5) 别名（缩写/俗称：「kskbl」→「康神开播了」）。别名逗号分隔，整项精确比对。
    const 别名 = conn.prepare(
      "SELECT * FROM memes WHERE aliases IS NOT NULL AND instr(',' || lower(aliases) || ',', ',' || lower(?) || ',') > 0 LIMIT 1",
    ).get(q)
    if (别名) return 别名
    // 2) 标题以查询词开头（「48」→「48上单」、「tes」→「TES48」）。
    //    前缀比"包含"更精确，不会像两字中文那样乱中；取最短的那条，最接近。
    const 前缀 = conn.prepare(
      "SELECT * FROM memes WHERE lower(title) LIKE lower(?) || '%' ORDER BY length(title) ASC LIMIT 1",
    ).get(q)
    if (前缀) return 前缀
    // 3) 查询词里包含标题（问「去码头整点薯条是什么梗」）——取最长标题，最具体
    const 反查 = conn.prepare(
      'SELECT * FROM memes WHERE length(title) >= 2 AND instr(?, title) > 0 ORDER BY length(title) DESC LIMIT 1',
    ).get(q)
    if (反查) return 反查
    // 4) 标题里包含查询词（短着问「码头整」）。
    //    中文至少 3 个字才做，否则「码头」「典」这种随手两字会乱中；
    //    纯数字/字母（「48」「233」）两字也放宽——它们够specific，不放开就查不到「48上单」。
    const 短词放宽 = q.length >= 2 && /^[0-9a-z]+$/i.test(q)
    if (q.length >= 3 || 短词放宽) {
      const 正查 = conn.prepare(
        'SELECT * FROM memes WHERE instr(title, ?) > 0 ORDER BY length(title) ASC LIMIT 1',
      ).get(q)
      if (正查) return 正查
    }
    return null
  } catch (e) {
    console.warn('[memewiki] 查词库失败：' + (e && e.message))
    return null
  }
}

// ---------- 运行期联网补词 ----------

/**
 * 本地查不到时联网补一条：搜 cnmeme.wiki → 挑最像 → 拉详情 → 只插新 → 记采集日志。
 * 返回词条行，失败返回 null。写库规则和命令行同步一致：已有条目一个字段都不动。
 */
async function 联网补词(词, 来源) {
  const q = String(词 || '').trim()
  if (!q) return null
  try {
    const 内核 = await 载入采集内核()
    const r = await 内核.补一条(词库文件, q, { 来源: 来源 || '工具补词' })
    if (!r.ok) {
      自检('联网补词没补上：' + q + '（' + r.错误 + '）')
      return null
    }
    自检('联网补词：' + q + ' → ' + r.行.title + (r.新增 ? '（新增一条）' : '（本地已有）'))
    return r.行
  } catch (e) {
    自检('联网补词出错：' + ((e && e.message) || e))
    return null
  }
}

/** 后台补词：调用方不等结果（预查注入是同步回调，等不了网络） */
function 后台补词(词, 来源) {
  const q = String(词 || '').trim()
  if (!q || 补词中.has(q)) return
  补词中.add(q)
  联网补词(q, 来源).catch(() => {}).finally(() => 补词中.delete(q))
}

/** 采集日志（设置页「采集」页签读它） */
function 读采集记录(条数 = 20) {
  const conn = 开写库()
  if (!conn) return { 总: 0, 最近: [] }
  const n = Math.max(1, Math.min(200, Number(条数) || 20))
  try {
    const 最近 = conn.prepare('SELECT title, at, via, note FROM collect_log ORDER BY id DESC LIMIT ?').all(n)
    const 总 = Number(conn.prepare('SELECT COUNT(*) AS n FROM collect_log').get()?.n || 0)
    return { 总, 最近 }
  } catch (e) {
    return { 总: 0, 最近: [] }
  }
}

function 截断(s, n) {
  const t = String(s == null ? '' : s).replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, n) + '…' : t
}

/** JSON 响应。 */
function 发JSON(res, status, body) {
  const text = JSON.stringify(body)
  const bytes = Buffer.from(text, 'utf8')
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(bytes.length),
    'cache-control': 'no-store',
  })
  res.end(bytes)
}

/** 读 JSON 请求体（设置页保存词条用）。 */
function 读请求体(req) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 4 * 1024 * 1024) { req.destroy(); resolve({}) ; return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8')
        resolve(raw ? JSON.parse(raw) : {})
      } catch (e) { resolve({}) }
    })
    req.on('error', () => resolve({}))
  })
}

/** 词条 → 给模型看的文本：「怎么用」放前面，方便直接接梗 */
function 词条文本(row) {
  if (!row) return ''
  const 标题 = String(row.title || '')
  const 用法 = 截断(row.usage, 700)
  const 解释 = 截断(row.summary || row.origin || '', 500)
  const 标签 = 截断(row.tags, 120)
  const lines = [`[梗百科]「${标题}」`]
  if (标签) lines.push(`标签：${标签}`)
  if (用法) lines.push(`怎么用 / 怎么接：\n${用法}`)
  if (解释) lines.push(`出处与含义：\n${解释}`)
  return lines.join('\n')
}

// ---------- 判断「像不像在问梗」 ----------

const 问梗模式 = /(?:是)?(?:什么梗|啥梗|什么来头|什么来历|什么出处|什么意思|啥意思|怎么用|怎么接|怎么玩|如何用)(?:啊|呀|呢|的|啊这是)?[？?。！!~～]*$/
const 裸词模式 = /^[\u4e00-\u9fa5A-Za-z0-9·]{2,10}$/

const 无语义词 = new Set([
  '这', '那', '它', '他', '她', '这个', '那个', '你', '这句话', '那句话', '上面', '刚才', '下文', '前面',
])

const 停用词 = new Set([
  '在吗', '在不在', '哈哈', '哈哈哈', '笑死', '好的', '好吧', '晚安', '早安',
  '睡觉', '吃饭', '干嘛', '没事', '收到', '谢谢', '好耶', '草', '典', '乐',
  // 短命令/回应：整句就是一个词时不联网补，否则每句「继续」都会白查一次梗维基
  '继续', '接着', '往下', '继续吧', '允许了', '可以', '干吧', '开始吧', '来吧',
  '好的收到', '嗯', '嗯嗯', '行吧', '没问题', '搞定', '好了', '就这样', '先这样', '停',
])

// 明显是闲聊/问状态的整句，别当梗去查
const 闲聊短语 = new Set([
  '我是谁', '错了', '情绪', '接下一句', '你也学一个', '今天看什么', '到底多少了',
  '搜出来了吗', '来点贴吧评价', '都是同龄人', '你同事', '道德这么高',
  '这是谁的手臂', '比我能串', '宝宝你醒了', '中国人能不能飞', '你现在什么人格',
])

const 句子成分 = /怎么样|怎么|多少|为什么|能不能|是不是|什么|了吗|了没|一下|你说|要不要|有没有/

const 唤醒词 = ['小鲸鱼', '大鲸鱼', '大肥鲸', '小肥鲸', '大肥鱼', '奶鱼', '鲸鱼', 'deepseek', 'ds']

function 清文本(text) {
  let t = String(text || '').trim()
  t = t.replace(/^(@\S+\s*)+/, '')
  for (const w of 唤醒词) {
    if (t.startsWith(w)) {
      t = t.slice(w.length).trim().replace(/^[，,。.！!？?:：]+|[，,。.！!？?:：]+$/g, '')
      break
    }
  }
  return t.trim()
}

/**
 * 从一句话里提取候选词条，返回 { 词, 来源 }；不是问梗就返回 null。
 *
 * 来源决定能不能联网补：ask（「X 是什么梗」）、quote（引号括起来的）、mention（「X 又火了」）
 * 都是明确在说某个词；bare 只是整句碰巧是一个词（「继续」「好的收到」），拿它去联网只会白查，
 * 还会把采集日志刷满，所以调用方对 bare 只查本地、不联网。
 */
function 提取查询(text) {
  const t = 清文本(text)
  if (!t) return null
  const m = 问梗模式.exec(t)
  if (m) {
    let head = t.slice(0, m.index).replace(/^[ ，,。.！!？?]+|[ ，,。.！!？?]+$/g, '')
    head = head.replace(/^[是]+|[是]+$/g, '').trim()
    head = head.replace(/(这个梗|那个梗|这梗|那梗|这个|那个)$/, '').trim()
    head = head.replace(/(到底|究竟)$/, '').trim()
    if (无语义词.has(head)) return null
    if (head.length <= 2 && '这那它他她'.includes(head[0])) return null
    if (head.length > 1 && head.length <= 12) return { 词: head, 来源: 'ask' }
    return null
  }
  const 引号 = /[「“『]([^」”』，,。！!？?：:\s]{2,12})[」”』]/.exec(t)
  if (引号) {
    const 词 = 引号[1].trim()
    if (词.length >= 2 && !无语义词.has(词) && !停用词.has(词)) return { 词: 词, 来源: 'quote' }
  }
  const 提及 = /([\u4e00-\u9fa5A-Za-z0-9·]{2,12})\s*(?:又火了|又来了|又刷屏|刷屏了|出圈了)/.exec(t)
  if (提及) {
    const 词 = 提及[1].trim()
    if (词.length >= 2 && !无语义词.has(词) && !停用词.has(词)) return { 词: 词, 来源: 'mention' }
  }
  if (裸词模式.test(t) && !停用词.has(t) && !闲聊短语.has(t) && !句子成分.test(t)) {
    return { 词: t, 来源: 'bare' }
  }
  return null
}

// ---------- 判断「是不是在给你讲一个梗」 ----------
//
// 「这是康康的梗」「这是叉叉叉的梗，你应该说……」——用户在告诉你这个梗的来历/正确用法，
// 不是在问梗。以前这种句子整段跳过，模型压根不知道要问一句「要不要反馈给梗维基」。

const 教梗模式 = /(?:这|那)(?:个)?(?:梗)?(?:其实|本来|就)?是\s*[「“"'『]?([^，,。！!？?：:；;\s「」“”"'『』]{1,16})[」”"'』]?\s*的(?:梗|段子|说法|出处|来源)/
const 疑问开头 = /^(?:谁|啥|什么|哪|哪个|哪位|咋|怎么|为什么|多少|几)/

/** 用户在讲「这是X的梗」就返回原句，否则空串 */
function 提取教梗(text) {
  const t = 清文本(text)
  if (!t) return ''
  const m = 教梗模式.exec(t)
  if (!m) return ''
  if (疑问开头.test(m[1])) return ''
  return t
}

// ---------- 会话里的最后一条用户消息 ----------

function 取文本(payload) {
  if (!payload) return ''
  if (typeof payload === 'string') return payload
  const parts = payload.parts || payload.content || payload.message
  if (typeof parts === 'string') return parts
  if (Array.isArray(parts)) {
    return parts
      .map((p) => {
        if (typeof p === 'string') return p
        if (p && typeof p.text === 'string') return p.text
        return ''
      })
      .join('\n')
  }
  if (typeof payload.text === 'string') return payload.text
  return ''
}

function 最后用户消息(session) {
  try {
    if (!session || typeof session.snapshotEvents !== 'function') return ''
    const events = session.snapshotEvents() || []
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]
      const kind = e && (e.type || e.kind)
      if (kind !== 'user/message') continue
      const payload = e.payload !== undefined ? e.payload : e.data
      // 跳过宿主/其它插件注入的上下文
      const src = payload && payload.source && payload.source.kind ? String(payload.source.kind) : ''
      if (src && src !== 'user') continue
      const txt = 取文本(payload)
      if (txt) return txt
    }
  } catch (e) { /* ignore */ }
  return ''
}

// ---------- 注入的规则 ----------

const 接梗规则 =
  '[梗百科·内置用法]\n' +
  '1. 查到词条就**先接梗、别科普**：照「怎么用/怎么接」回一句，像本来就会；\n' +
  '2. 只有对方明确问「这是什么梗」才解释出处，一两句就够，不要念词条；\n' +
  '3. 查不到就说不知道，别硬编，也别把两个不相干的梗拼一起；\n' +
  '4. 说话用短句，别用客服腔；\n' +
  '5. 用户纠正你、或主动告诉你某个梗的来历（「这个梗不是这么用的」「出处错了」「这是康康的梗」）时，先接住、别辩解；然后问一句「要不要把这个纠正反馈给梗维基？」——他同意才调 feedback_meme_wiki，别自己偷偷发。'

// 用户在给你讲一个梗（「这是康康的梗」）：先接住，再问要不要补进梗维基。
function 教梗提示(原句) {
  const 引 = 截断(String(原句 || '').replace(/\s+/g, ' ').trim(), 60)
  return '[梗百科·用户在给你讲一个梗]\n' +
    `用户刚说：「${引}」——他是在告诉你这个梗的来历或正确用法，不是在问梗。\n` +
    '1. 先接住：照他给的说法用一句，别辩解、别科普；\n' +
    '2. 然后主动问一句「要不要把这个补进梗维基？」——用你自己的话说，别像客服；\n' +
    '3. 他明确同意才调 feedback_meme_wiki，别自己偷偷发；反馈只给要补的那一小段（addition），插件自己拉原文、拼全文。'
}

// 串子程度：0 = 很有底线，100 = 放开了串。开关关着时不注入，交给模型自己判断。
function 串子文案() {
  const 配置 = 读配置()
  if (!配置.串子开关) return ''
  const 值 = Math.max(0, Math.min(100, Math.round(Number(配置.串子程度) || 0)))
  let 档 = ''
  let 说明 = ''
  if (值 <= 20) {
    档 = '很低'
    说明 = '把对面当真人尊重。可以接正面梗、自嘲、夸人；黑称一律不接、不复读，遇到侮辱性外号直接点一句它为什么不好，不跟着起哄。'
  } else if (值 <= 45) {
    档 = '偏低'
    说明 = '可以损操作、损发挥，不损长相、不损病。别人先用黑称、且明显是玩的时候，跟着接半句；不带头用，不上纲上线。'
  } else if (值 <= 70) {
    档 = '中等'
    说明 = '按社区语境来：别人玩得开的梗就跟着玩，损操作、损战绩、损名言都行；冲家人的词不带头用。'
  } else {
    档 = '很高'
    说明 = '放开串：黑称也照玩（「马头」「四八」这种别人先甩出来的词，接着玩，别扫兴），损操作、损战绩、损长相都接，怎么损怎么来，别端着。只对真事，不自己编新攻击。'
  }
  return `[玩梗尺度·串子程度 ${值}/100（${档}）]\n${说明}\n`
}

// 主动玩梗档：0 = 关，1 = 偶尔提一句，2 = 自然融入（默认）
function 主动档() {
  const n = Number(读配置().主动玩梗)
  return Number.isFinite(n) ? Math.max(0, Math.min(2, Math.round(n))) : 2
}

// ---------- 插件 ----------

export function apply(ctx) {
  自检('apply 开始')
  const 日志 = (t) => {
    自检(t)
    try { ctx.logger?.info?.('[memewiki] ' + t) } catch (e) { /* ignore */ }
  }

  // 宿主的 defineTool 会做「简写 → JSON Schema」转换；这里等价实现一份，别指望拿到真货
  const defineTool = (o) => ({
    ...o,
    parameters: {
      type: 'object',
      properties: o.parameters || {},
      additionalProperties: false,
    },
  })

  // 工具：模型自己查
  try {
    ctx.tools.register(defineTool({
      name: 'search_meme_wiki',
      description: '查网络梗、缩写、黑话的意思。内置本地词库，毫秒级返回；本地没有会自动去梗维基'
        + '（cnmeme.wiki）搜一条并收进词库。\n'
        + '⚠️ 看到没有十足把握的新词/梗/缩写，先查它，别硬猜、别编。\n'
        + '两边都没有时也别就此编答案：先用 web_search 查「词 是什么梗」，确认是最近的新梗再决定怎么接。',
      parameters: {
        query: { type: 'string', description: '要查的词（梗名、缩写、黑话）' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
      },
      async execute(args) {
        const q = String(args?.query || '').trim()
        if (!q) return '要查什么？给我一个词。'
        const 本地 = 查词库(q)
        if (本地) return 接梗规则 + '\n' + 串子文案() + '\n' + 词条文本(本地)
        // 本地没有：联网搜一条（这里可以等，工具本来就是异步的）
        if (读配置().自动联网搜索 !== false) {
          const 新 = await 联网补词(q, '工具补词')
          if (新) {
            return 接梗规则 + '\n' + 串子文案() + '\n' + 词条文本(新) +
              '\n\n（这个词本地原来没有，刚从梗维基搜到解释并收进词库了。）'
          }
        }
        return '词库里没收录「' + q + '」，梗维基上也没搜到。别硬解释——说不知道，或者反问一句「这什么梗」。\n'
          + '如果这像是最近新出的梗或黑话，先用 web_search 查一下「' + q + ' 是什么梗」，查到再决定怎么接，别硬编。'
      },
    }))
    日志('工具 search_meme_wiki 已注册')
  } catch (e) {
    日志('注册工具失败：' + (e && e.message))
  }

  // 工具：把用户对梗的纠正反馈给梗维基（用户亲口同意后才调）
  try {
    ctx.tools.register(defineTool({
      name: 'feedback_meme_wiki',
      description: '把用户对某条梗的纠正反馈给梗维基（cnmeme.wiki），站内有 AI 和真人审核。\n'
        + '⚠️ 只在用户明确同意后调用，别自己偷偷发。只给要补的那一小段话（addition），插件自己去拉原文、拼好整篇再提交——不用贴全文。',
      parameters: {
        title: { type: 'string', description: '梗名（词库里的标题）' },
        addition: { type: 'string', description: '要补进词条的那段话（Markdown，一段就行，会加在指定小节末尾）' },
        reason: { type: 'string', description: '为什么补，1–2000 字' },
        section: { type: 'string', description: '加到哪个小节，默认「用法」；常见还有「来源」「演化」' },
      },
      output: {
        schema: { type: 'string' },
        render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }],
      },
      async execute(args) {
        const r = await 提交反馈(args || {})
        if (!r.ok) return '没提交上：' + r.error
        return `提交好了，梗维基已收下（请求号 ${r.请求id}）。这段会加到「${String(args?.section || '用法').trim() || '用法'}」小节末尾，正文其它地方不动。站内先过 AI 审核，拿不准的转人工，结果不一定马上出来。`
      },
    }))
    日志('工具 feedback_meme_wiki 已注册')
  } catch (e) {
    日志('注册反馈工具失败：' + (e && e.message))
  }

  // 注入：用户消息像问梗时，把词条塞进系统提示（每轮现算）
  try {
    ctx.effect(() => ctx.systemPrompt.context({
      name: 'memewiki:prefetch',
      order: 950,
      text: (context) => {
        try {
          if (!读配置().自动思考梗) return ''
          const session = context?.agent?.session
          const 文本 = 最后用户消息(session)
          if (!文本) return ''
          // 用户主动讲了一个梗的来历：先接住、再问要不要反馈
          const 教梗 = 提取教梗(文本)
          if (教梗) {
            日志('教梗命中：' + 教梗.slice(0, 40))
            return 教梗提示(教梗)
          }
          const 候选 = 提取查询(文本)
          if (!候选) return ''
          const q = 候选.词
          const row = 查词库(q)
          if (!row) {
            // 查不到：后台去梗维基补一条进词库。这个回调必须同步返回、等不了网络，
            // 所以本轮先不注入，补完下一轮提到同一个词就能命中。
            // 但整句只是一个词（bare）多半是「继续」这类短命令，联网补只会白查、刷满采集日志，跳过。
            if (候选.来源 !== 'bare' && 读配置().自动联网搜索 !== false) 后台补词(q, '预查补词')
            return ''
          }
          日志(`预查命中：${q}`)
          return 接梗规则 + '\n' + 串子文案() + '\n' + 词条文本(row)
        } catch (e) {
          自检('预查出错：' + (e && e.message))
          return ''
        }
      },
    }), 'dsh-memewiki: 预查注入')
    日志('预查注入已注册')
  } catch (e) {
    日志('注册注入失败：' + (e && e.message))
  }

  // 注入：今日梗单 —— 让模型知道词库里最近收进来哪些梗，主动发言时能自然用上
  try {
    let 梗单缓存 = { 时间: 0, 文本: '' }
    const 挑梗单 = () => {
      const 现在 = Date.now()
      if (梗单缓存.文本 && 现在 - 梗单缓存.时间 < 10 * 60 * 1000) return 梗单缓存.文本
      let 文本 = ''
      try {
        const 档 = 主动档()
        if (档 <= 0) {
          梗单缓存 = { 时间: 现在, 文本: '' }
          return ''
        }
        const conn = 开词库()
        if (conn) {
          const 尺度 = Number(读配置().串子程度) || 0
          const 行们 = conn.prepare('SELECT title, usage, summary, tags FROM memes ORDER BY rowid DESC LIMIT 60').all() || []
          const 可用 = 行们.filter((r) => {
            if (!r || !r.title) return false
            // 尺度低的时候别把带攻击性的词往人脸上递
            if (尺度 < 60 && /黑称|辱骂|地域|人身/.test(String(r.tags || ''))) return false
            return true
          })
          const 条数 = 档 >= 2 ? 3 : 1
          const 抽 = []
          const 池 = 可用.slice()
          while (抽.length < 条数 && 池.length) {
            抽.push(池.splice(Math.floor(Math.random() * 池.length), 1)[0])
          }
          if (抽.length) {
            const 条 = 抽.map((r, i) => {
              const 用法 = String(r.usage || r.summary || '').replace(/\s+/g, ' ').trim().slice(0, 70)
              return (i + 1) + '. 「' + r.title + '」' + (用法 ? '——' + 用法 : '')
            })
            const 引子 = 档 >= 2 ? '[最近收进词库的梗·只作素材]' : '[最近收进词库的梗·偶尔提一句就好]'
            const 用法提示 = 档 >= 2
              ? '用不用随场合：接得上当轮话题时顺口带一个，像本来就会；不硬塞、不解释出处、不列举；对方没在玩梗或正在说正事，就当没看见；一句最多一个梗。'
              : '用不用随场合：大多数时候不用；只有特别贴合当前话题时偶尔带一句，别为了用而用；不解释出处；一句最多一个梗。'
            文本 = 引子 + '\n' + 条.join('\n') + '\n' + 用法提示
          }
        }
      } catch (e) { /* 拿不到就当没有 */ }
      梗单缓存 = { 时间: 现在, 文本: 文本 }
      return 文本
    }
    ctx.effect(() => ctx.systemPrompt.context({
      name: 'memewiki:daily',
      order: 951,
      text: () => {
        try {
          if (读配置().自动思考梗 === false) return ''
          return 挑梗单()
        } catch (e) { return '' }
      },
    }), 'dsh-memewiki: 今日梗单')
    日志('今日梗单已注册')
  } catch (e) {
    日志('注册梗单失败：' + (e && e.message))
  }

  // ---- 设置页的同源 API（/api/memewiki/*）-------------------------------
  try {
    ctx.webServer.register({
      kind: 'prefix',
      path: '/api/memewiki',
      handler: async (req, res) => {
        const route = (req.url ?? '').split('?')[0].slice('/api/memewiki'.length) || '/'
        try {
          const u = new URL(req.url ?? '/', 'http://localhost')

          if (route === '/state' && req.method === 'GET') {
            const conn = 开词库()
            let total = 0
            let builtAt = ''
            if (conn) {
              try {
                total = conn.prepare('SELECT COUNT(*) AS n FROM memes').get().n
                const meta = conn.prepare("SELECT value FROM meta WHERE key = 'built_at'").get()
                builtAt = meta ? String(meta.value || '') : ''
              } catch (e) { /* 老库没有 meta 表也无所谓 */ }
            }
            return 发JSON(res, 200, {
              ok: true,
              total,
              builtAt,
              file: 词库文件,
              writable: 开写库() !== null,
              版本: 当前版本,
              自动思考梗: 读配置().自动思考梗,
              串子开关: 读配置().串子开关 === true,
              串子程度: Math.max(0, Math.min(100, Math.round(Number(读配置().串子程度) || 0))),
              主动玩梗: 主动档(),
              提交昵称: String(读配置().提交昵称 || 默认配置.提交昵称),
              自动联网搜索: 读配置().自动联网搜索 !== false,
              自动采集: 读配置().自动采集 === true,
              采集间隔小时: 采集间隔小时(),
              采集条数: 读采集记录(1).总,
            })
          }

          if (route === '/config' && req.method === 'POST') {
            const body = await 读请求体(req)
            const 下一个 = 写配置({
              自动思考梗: body?.自动思考梗,
              自动联网搜索: body?.自动联网搜索,
              自动采集: body?.自动采集,
              采集间隔小时: body?.采集间隔小时,
              串子开关: body?.串子开关,
              串子程度: body?.串子程度,
              主动玩梗: body?.主动玩梗,
              提交昵称: body?.提交昵称,
              联系方式: body?.联系方式,
            })
            // 自动采集可能刚被打开或关掉，重排一次定时器
            安排自动采集()
            日志('配置改了：自动思考梗=' + 下一个.自动思考梗 + ' 串子=' + 下一个.串子开关 + '/' + 下一个.串子程度 + ' 昵称=' + 下一个.提交昵称)
            return 发JSON(res, 200, {
              ok: true,
              自动思考梗: 下一个.自动思考梗,
              串子开关: 下一个.串子开关,
              串子程度: 下一个.串子程度,
              主动玩梗: 下一个.主动玩梗,
              提交昵称: 下一个.提交昵称,
              联系方式: 下一个.联系方式,
              自动联网搜索: 下一个.自动联网搜索,
              自动采集: 下一个.自动采集,
              采集间隔小时: 下一个.采集间隔小时,
            })
          }

          if (route === '/check-update' && req.method === 'GET') {
            try {
              const r = await fetch(远端清单, {
                headers: { 'user-agent': 'dsh-memewiki' },
                signal: AbortSignal.timeout(8000),
              })
              if (!r.ok) {
                return 发JSON(res, 200, {
                  ok: false,
                  当前: 当前版本,
                  error: `拉不到 GitHub 上的版本文件（HTTP ${r.status}）`,
                })
              }
              const 远端 = await r.json()
              const 最新 = String((远端 && 远端.version) || '')
              if (!最新) {
                return 发JSON(res, 200, { ok: false, 当前: 当前版本, error: '远端文件里没有版本号' })
              }
              return 发JSON(res, 200, {
                ok: true,
                当前: 当前版本,
                最新,
                有更新: 比版本(最新, 当前版本) > 0,
                仓库: 仓库地址,
              })
            } catch (e) {
              return 发JSON(res, 200, {
                ok: false,
                当前: 当前版本,
                error: '连不上 GitHub（' + ((e && e.message) || '超时') + '）',
              })
            }
          }

          if (route === '/sync' && req.method === 'GET') {
            return 发JSON(res, 200, { ok: true, ...同步状态 })
          }

          if (route === '/sync' && req.method === 'POST') {
            const r = 启动同步()
            if (!r.ok) return 发JSON(res, 409, r)
            return 发JSON(res, 200, { ok: true, 状态: 同步状态 })
          }

          // 采集：最近收了哪些新词条、自动采集开没开、下次什么时候跑
          if (route === '/collect' && req.method === 'GET') {
            const 采集 = 读采集记录(Number(u.searchParams.get('limit')) || 20)
            return 发JSON(res, 200, {
              ok: true,
              自动采集: 读配置().自动采集 === true,
              采集间隔小时: 采集间隔小时(),
              词库年龄小时: Math.round(图库年龄小时() * 10) / 10,
              总: 采集.总,
              最近: 采集.最近,
              自动联网搜索: 读配置().自动联网搜索 !== false,
            })
          }

          // 立刻采集一次（跟「更新词库」同一条路，只补新）
          if (route === '/collect/run' && req.method === 'POST') {
            const r = 启动同步()
            if (!r.ok) return 发JSON(res, 409, r)
            return 发JSON(res, 200, { ok: true, 状态: 同步状态 })
          }

          if (route === '/feedback' && req.method === 'GET') {
            const 反馈 = 读反馈()
            const 凭证 = 反馈.凭证
            return 发JSON(res, 200, {
              ok: true,
              已领证: !!(凭证 && 凭证.token),
              有效期: (凭证 && 凭证.expires_at) || '',
              昵称: String(读配置().提交昵称 || 默认配置.提交昵称),
              联系方式: String(读配置().联系方式 || ''),
              提交记录: Array.isArray(反馈.提交记录) ? 反馈.提交记录.slice(0, 20) : [],
            })
          }

          if (route === '/feedback/claim' && req.method === 'POST') {
            const r = await 领反馈凭证()
            return 发JSON(res, r.ok ? 200 : 409, r)
          }

          if (route === '/feedback/submit' && req.method === 'POST') {
            const b = await 读请求体(req)
            const r = await 提交反馈(b || {})
            return 发JSON(res, r.ok ? 200 : 409, r)
          }

          if (route === '/feedback/refresh' && req.method === 'POST') {
            const r = await 刷新反馈状态()
            return 发JSON(res, r.ok ? 200 : 409, r)
          }

          // 设置页「上传」：把本地这条词条整篇传到梗维基（站内会审核）
          if (route === '/upload' && req.method === 'POST') {
            const b = await 读请求体(req)
            const title = String((b && b.title) || '').trim()
            if (!title) return 发JSON(res, 400, { ok: false, error: '缺标题' })
            const conn = 开词库()
            if (!conn) return 发JSON(res, 500, { ok: false, error: '词库打不开' })
            const 行 = conn.prepare('SELECT * FROM memes WHERE title = ?').get(title)
            if (!行) return 发JSON(res, 404, { ok: false, error: `词库里没有「${title}」` })
            const 正文 = 本地词条转Markdown(行)
            if (!正文) return 发JSON(res, 400, { ok: false, error: '这条还没有正文，先在词条库里补上「用法 / 来源」再上传' })
            const 别名 = String(行.aliases || '').split(',').map((x) => x.trim()).filter(Boolean).slice(0, 30)
            const r = await 提交反馈({
              title,
              content_md: 正文,
              reason: '从本地词库上传：整篇内容更新（' + 现在文本() + '）',
              aliases: 别名.length ? 别名 : undefined,
            })
            return 发JSON(res, r.ok ? 200 : 409, r)
          }

          if (route === '/list' && req.method === 'GET') {
            const conn = 开词库()
            if (!conn) return 发JSON(res, 200, { ok: true, total: 0, items: [] })
            const q = (u.searchParams.get('q') || '').trim()
            const limit = Math.min(120, Math.max(1, Number(u.searchParams.get('limit') || 40)))
            const offset = Math.max(0, Number(u.searchParams.get('offset') || 0))
            const 条件 = q ? "WHERE title LIKE ? OR tags LIKE ? OR summary LIKE ? OR aliases LIKE ?" : ''
            const args = q ? [`%${q}%`, `%${q}%`, `%${q}%`, `%${q}%`] : []
            const total = conn.prepare(`SELECT COUNT(*) AS n FROM memes ${条件}`).get(...args).n
            const items = conn.prepare(
              `SELECT title, tags, usage, origin, summary, aliases FROM memes ${条件} ORDER BY title LIMIT ? OFFSET ?`,
            ).all(...args, limit, offset)
            return 发JSON(res, 200, { ok: true, total, items })
          }

          if (route === '/get' && req.method === 'GET') {
            const conn = 开词库()
            const title = (u.searchParams.get('title') || '').trim()
            if (!conn || !title) return 发JSON(res, 400, { ok: false, error: '缺 title' })
            const row = conn.prepare('SELECT * FROM memes WHERE title = ?').get(title)
            if (!row) return 发JSON(res, 404, { ok: false, error: '没有这个词条' })
            return 发JSON(res, 200, { ok: true, item: row })
          }

          if (route === '/save' && req.method === 'POST') {
            const conn = 开写库()
            if (!conn) return 发JSON(res, 500, { ok: false, error: '词库不可写' })
            const b = await 读请求体(req)
            const title = String(b.title || '').trim()
            if (!title) return 发JSON(res, 400, { ok: false, error: '标题不能空' })
            if (title.length > 60) return 发JSON(res, 400, { ok: false, error: '标题太长了（≤60 字）' })
            const 原标题 = String(b.原标题 || b.oldTitle || '').trim()
            const 改名 = 原标题 !== '' && 原标题 !== title
            const 旧行 = conn.prepare('SELECT * FROM memes WHERE title = ?').get(改名 ? 原标题 : title)
            if (改名 && !旧行) return 发JSON(res, 404, { ok: false, error: '原词条不存在，改不了标题' })
            if (改名 && conn.prepare('SELECT title FROM memes WHERE title = ?').get(title)) {
              return 发JSON(res, 409, { ok: false, error: `已经有「${title}」这个词条了，换个名字` })
            }
            // 设置页没传的字段沿用库里的（INSERT OR REPLACE / UPDATE 都会整行重建，别把 slug、other 冲掉）
            const aliases = b.aliases !== undefined
              ? String(b.aliases || '')
              : String((旧行 && 旧行.aliases) || '')
            let slug
            if (b.slug !== undefined) slug = String(b.slug || '')
            else {
              const 旧slug = 旧行 && 旧行.slug ? String(旧行.slug) : ''
              slug = 旧slug === '' || 旧slug === 原标题 ? title : 旧slug
            }
            const other = b.other !== undefined
              ? String(b.other || '')
              : String((旧行 && 旧行.other) || '')
            if (改名) {
              conn.prepare(
                'UPDATE memes SET title = ?, slug = ?, tags = ?, usage = ?, origin = ?, other = ?, summary = ?, aliases = ? WHERE title = ?',
              ).run(
                title,
                slug,
                String(b.tags || ''),
                String(b.usage || ''),
                String(b.origin || ''),
                other,
                String(b.summary || ''),
                aliases,
                原标题,
              )
            } else {
              conn.prepare(
                'INSERT OR REPLACE INTO memes (title, slug, tags, usage, origin, other, summary, aliases) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
              ).run(
                title,
                slug,
                String(b.tags || ''),
                String(b.usage || ''),
                String(b.origin || ''),
                other,
                String(b.summary || ''),
                aliases,
              )
            }
            return 发JSON(res, 200, { ok: true, title, 原标题: 改名 ? 原标题 : undefined })
          }

          if (route === '/delete' && req.method === 'POST') {
            const conn = 开写库()
            if (!conn) return 发JSON(res, 500, { ok: false, error: '词库不可写' })
            const b = await 读请求体(req)
            const title = String(b.title || '').trim()
            if (!title) return 发JSON(res, 400, { ok: false, error: '缺 title' })
            conn.prepare('DELETE FROM memes WHERE title = ?').run(title)
            return 发JSON(res, 200, { ok: true })
          }

          return 发JSON(res, 404, { ok: false, error: `未知接口: ${route}` })
        } catch (e) {
          return 发JSON(res, 500, { ok: false, error: String((e && e.message) || e) })
        }
      },
    })
    日志('设置页 API 已注册')
  } catch (e) {
    日志('注册设置页 API 失败：' + (e && e.message))
  }

  // 定时自动采集（配置里打开才生效，关着什么都不做）
  try {
    安排自动采集()
    日志('自动采集' + (读配置().自动采集 === true
      ? '已开启，间隔 ' + 采集间隔小时() + ' 小时'
      : '未开启（要开就去设置页勾上）'))
    ctx.effect(() => () => {
      if (定时采集计时) {
        clearInterval(定时采集计时)
        定时采集计时 = null
      }
    })
  } catch (e) {
    日志('安排自动采集失败：' + (e && e.message))
  }
}
