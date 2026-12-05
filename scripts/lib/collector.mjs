/**
 * 采集内核：cnmeme.wiki 公开 API → 词条行 → data/memes.db
 *
 * 两个调用方共用这一份实现，别各抄一遍 HTML 拆解（抄着抄着就两套行为了）：
 *   - scripts/sync-cnmeme.mjs  命令行全站同步，设置页「更新词库」背后跑的就是它
 *   - lib/index.js             运行期：本地查不到时联网搜一条、定时自动采集、采集日志
 *
 * 写库规则对所有调用方都一样：只补本地没有的词条，已有的一行都不动。
 * 唯一例外是 sync-cnmeme.mjs 不带 --no-existing 时的「更新已有」，那是它自己的
 * 显式行为，且只回填本地为空的字段。
 */
import { existsSync, copyFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** 公开词条列表 / 详情接口（详情就是 /memes/{slug}） */
export const 接口根 = 'https://cnmeme.wiki/api/v1/public/memes'
export const 采集来源 = 'cnmeme.wiki /api/v1/public/memes'
const 身份 = 'dsh-memewiki-collector'

// ---------- 时间 ----------

export function 现在文本() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' +
    p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
}

export function 时间戳() {
  const d = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString()
  return d.replace(/[-:T]/g, '').slice(0, 14)
}

// ---------- HTML → 纯文本 ----------

export function 解实体(s) {
  return String(s)
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

/** 行内文本：去标签、br 转换行、解码实体 */
export function 行内(html) {
  return 解实体(String(html).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, ''))
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .trim()
}

/** 块级内容：p 段落、ul/ol 列表、blockquote 引用 */
export function 转块(html) {
  const 输出 = []
  const 正则 = /<(p|ul|ol|blockquote|pre)[^>]*>([\s\S]*?)<\/\1>/gi
  let m
  while ((m = 正则.exec(html))) {
    const 标签 = m[1].toLowerCase()
    if (标签 === 'ul' || 标签 === 'ol') {
      const 项 = [...m[2].matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)]
        .map((x) => 行内(x[1]).replace(/\s*\n\s*/g, ' ').trim())
        .filter(Boolean)
      if (项.length) 输出.push(项.map((t) => '- ' + t).join('\n\n'))
    } else if (标签 === 'blockquote') {
      const 内 = 转块(m[2]) || 行内(m[2])
      if (内) 输出.push(内)
    } else {
      const 文本 = 行内(m[2])
      if (文本) 输出.push(文本)
    }
  }
  return 输出.join('\n\n')
}

/** 正文 HTML → [{ 标题, 内容 }]（按 h2 分节） */
export function 拆节(html) {
  const 节 = []
  const 正则 = /<h2[^>]*>([\s\S]*?)<\/h2>([\s\S]*?)(?=<h2|$)/gi
  for (const m of String(html || '').matchAll(正则)) {
    const 标题 = 行内(m[1]).trim()
    const 内容 = 转块(m[2]).trim()
    if (标题) 节.push({ 标题, 内容 })
  }
  return 节
}

/** API 词条 → 数据库行（字段一律兜成字符串：站点偶尔缺字段，node:sqlite 不收 undefined） */
export function 转行(item) {
  const 文本 = (v) => (v == null ? '' : String(v))
  const 节 = 拆节(item && item.content_html)
  const 取 = (名) => (节.find((s) => s.标题 === 名)?.内容 || '').trim()
  const 其他 = 节
    .filter((s) => s.标题 !== '来源' && s.标题 !== '用法')
    .map((s) => (s.内容 ? `${s.标题}\n${s.内容}` : s.标题))
    .join('\n\n')
  const 标题 = 文本(item && item.title).trim()
  return {
    title: 标题,
    slug: 文本(item && item.slug).trim() || 标题,
    tags: Array.isArray(item && item.tags) ? item.tags.map(文本).join('、') : 文本(item && item.tags),
    usage: 取('用法'),
    origin: 取('来源'),
    other: 其他,
    summary: 文本(item && item.summary),
    aliases: Array.isArray(item && item.aliases) ? item.aliases.map(文本).join(',') : 文本(item && item.aliases),
    updated_at: 文本(item && item.updated_at),
  }
}

/**
 * 列表项没有正文，只有摘要/标签。详情拉不到时拿它兜一条能用的释义，
 * 免得插进去一条空壳词条污染本地词库。
 */
export function 兜底正文(行, 列表项) {
  const 摘要 = String(行.summary || (列表项 && 列表项.summary) || '').trim()
  if (!行.summary && 摘要) 行.summary = 摘要
  if (!行.usage && !行.origin && 摘要) 行.usage = 摘要
  return 行
}

// ---------- 网络 ----------

const 等待 = (ms) => new Promise((r) => setTimeout(r, ms))

/** GET JSON：限速 + 重试（429/5xx/网络抖动都退避重试） */
export async function 取JSON(路径, { 超时 = 20000, 重试 = 3, 基础等待 = 1200 } = {}) {
  let 末次
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(接口根 + 路径, {
        headers: { 'user-agent': 身份 },
        signal: AbortSignal.timeout(超时),
      })
      if (res.status === 429 || res.status >= 500) {
        if (i >= 重试) throw new Error('HTTP ' + res.status)
        await 等待(Math.min(15000, 基础等待 * Math.pow(2, i)))
        continue
      }
      if (!res.ok) {
        const 体 = await res.text().catch(() => '')
        const 错 = new Error('HTTP ' + res.status)
        错.status = res.status
        错.体 = 体
        throw 错
      }
      return await res.json()
    } catch (e) {
      末次 = e
      if (i >= 重试) throw e
      await 等待(基础等待 * (i + 1))
    }
  }
}

/** 详情接口要是套了一层信封，剥出来 */
function 取详情体(体) {
  return 体 && 体.item && typeof 体.item === 'object' ? 体.item : 体
}

/** 按词搜索公开词条（站点支持 ?q=），只返回候选列表，不查详情 */
export async function 搜词条(词, { 条数 = 8, 超时 = 5000, 重试 = 0 } = {}) {
  const q = String(词 || '').trim()
  if (!q) return []
  const 体 = await 取JSON('?limit=' + Math.max(1, Math.min(30, 条数)) + '&q=' + encodeURIComponent(q), { 超时, 重试 })
  return Array.isArray(体 && 体.items) ? 体.items : []
}

/** 单条详情（正文在 content_html 里） */
export async function 拉详情(slug, { 超时 = 8000, 重试 = 1 } = {}) {
  const 体 = await 取JSON('/' + encodeURIComponent(slug), { 超时, 重试 })
  return 取详情体(体)
}

/**
 * 从候选里挑最像的那条：
 * 标题完全一样 > slug 一样 > 标题里含这个词 > 词里含标题。
 * 都不像就返回 null——宁可说没有，也别把不相干的梗塞给用户。
 */
export function 挑最像(词, 候选) {
  const q = String(词 || '').trim()
  if (!q || !Array.isArray(候选) || !候选.length) return null
  const 低 = (s) => String(s == null ? '' : s).trim().toLowerCase()
  const 目标 = 低(q)
  const 完全 = 候选.find((x) => 低(x && x.title) === 目标 || 低(x && x.slug) === 目标)
  if (完全) return 完全
  const 含 = 候选.filter((x) => 低(x && x.title).includes(目标))
  if (含.length) return 含.sort((a, b) => String(a.title).length - String(b.title).length)[0]
  const 被含 = 候选.filter((x) => 目标.includes(低(x && x.title)) && String(x.title || '').length >= 2)
  if (被含.length) return 被含.sort((a, b) => String(b.title).length - String(a.title).length)[0]
  return null
}

/**
 * 翻站点公开词条列表（一页 30 条，带限速）；上限页 > 0 时只扫前几页。
 *
 * 列表按 updated_at 倒序，所以给了「截止时间」就能增量扫：遇到比它更旧的条目就停，
 * 只返回这段时间里动过的条目。全站 6792 条要翻 227 页、三小时，增量通常 1–3 页、几十秒。
 */
export async function 扫列表({ 每页 = 30, 上限页 = 0, 间隔 = 120, 截止时间 = 0, on进度 } = {}) {
  const 全部 = []
  let offset = 0
  let 页 = 0
  let 到底了 = false
  // 站点日期多半只到「天」，拿带时分秒的截止时间去比会把当天的改动全判成旧，所以统一按天比
  const 日界 = 截止时间
    ? (() => { const d = new Date(截止时间); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() })()
    : 0
  for (;;) {
    const 体 = await 取JSON('?limit=' + 每页 + '&offset=' + offset, { 重试: 3 })
    const 条 = Array.isArray(体 && 体.items) ? 体.items : []
    if (!条.length) break
    for (const it of 条) {
      const 时间 = it.updated_at ? Date.parse(it.updated_at) : 0
      if (日界 && 时间 && 时间 < 日界) {
        到底了 = true
        continue
      }
      全部.push({ slug: it.slug, title: it.title, summary: it.summary, tags: it.tags, updated_at: it.updated_at, content_html: it.content_html, source_video: it.source_video })
    }
    offset += 条.length
    页++
    if (on进度) on进度({ 页, 条数: 全部.length, 到底了 })
    if (上限页 && 页 >= 上限页) break
    if (到底了) break
    if (!体.has_more) break
    await 等待(间隔)
  }
  return 全部
}

// ---------- 热度（B 站源视频播放量） ----------
//
// 站点 API 没有热度字段；列表条目里唯一的外部热度线索是 source_video.bvid。
// 自动采集只收「火」的梗：拿 B 站公开 view 接口看播放量，低于阈值的不进词库。
// 用户点名问到才补的词走运行期补词（index.js），不受这个限制。

export const 热度阈值 = 50000

const 播放量缓存 = new Map()

export function 条目bvid(条目) {
  const v = 条目 && 条目.source_video
  if (!v) return ''
  return String(v.bvid || '').trim()
}

export async function 取播放量(bvid, { 超时 = 8000 } = {}) {
  const b = String(bvid || '').trim()
  if (!b) return 0
  if (播放量缓存.has(b)) return 播放量缓存.get(b)
  let n = 0
  try {
    const r = await fetch('https://api.bilibili.com/x/web-interface/view?bvid=' + encodeURIComponent(b), {
      headers: {
        accept: 'application/json',
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
        referer: 'https://www.bilibili.com/',
      },
      signal: AbortSignal.timeout(超时),
    })
    if (r.ok) {
      const j = await r.json()
      n = Number(j && j.data && j.data.stat && j.data.stat.view) || 0
    }
  } catch (e) {
    n = 0
  }
  播放量缓存.set(b, n)
  return n
}

/** 够不够火：没有源视频、取不到播放量、或低于阈值，都算「不火」 */
export async function 够火(条目, { 阈值 = 热度阈值 } = {}) {
  const bvid = 条目bvid(条目)
  if (!bvid) return { 火: false, 播放量: 0, 原因: '无源视频' }
  const 播放量 = await 取播放量(bvid)
  if (!播放量) return { 火: false, 播放量: 0, 原因: '取不到播放量' }
  return { 火: 播放量 >= 阈值, 播放量, 原因: 播放量 >= 阈值 ? '达标' : '播放量 ' + 播放量 + ' < ' + 阈值 }
}

// ---------- 词库 ----------

const 建表语句 = [
  'CREATE TABLE IF NOT EXISTS memes (' +
    'title TEXT PRIMARY KEY, slug TEXT, tags TEXT, usage TEXT,' +
    ' origin TEXT, other TEXT, summary TEXT, aliases TEXT)',
  'CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)',
  'CREATE TABLE IF NOT EXISTS collect_log (' +
    'id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, at TEXT, via TEXT, note TEXT)',
  'CREATE INDEX IF NOT EXISTS collect_log_at ON collect_log (at)',
]

/** 开词库连接；写连接顺手补齐采集日志表（老库没有就建，绝不重建 memes） */
export function 开库(文件, { 只读 = false } = {}) {
  if (!existsSync(文件)) return null
  let conn
  try {
    conn = 只读 ? new DatabaseSync(文件, { readOnly: true }) : new DatabaseSync(文件)
  } catch (e) {
    return null
  }
  try { conn.exec('PRAGMA busy_timeout = 8000') } catch (e) { /* 忽略 */ }
  if (!只读) {
    for (const sql of 建表语句) {
      try { conn.exec(sql) } catch (e) { /* 已存在 */ }
    }
  }
  return conn
}

/** 写库前备份，返回备份路径；失败返回空串 */
export function 备份词库(文件) {
  try {
    const 备份 = join(dirname(文件), `memes.db.bak-${时间戳()}`)
    copyFileSync(文件, 备份)
    return 备份
  } catch (e) {
    return ''
  }
}

export function 词库条数(conn) {
  try { return Number(conn.prepare('SELECT COUNT(*) AS n FROM memes').get().n) } catch (e) { return 0 }
}

export function 读meta(conn, key) {
  try { return String(conn.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value || '') } catch (e) { return '' }
}

export function 写meta(conn, key, value) {
  try {
    conn.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(String(key), String(value))
  } catch (e) { /* 只读库就算了 */ }
}

export function 查行(conn, 标题) {
  try { return conn.prepare('SELECT * FROM memes WHERE title = ?').get(String(标题)) || null } catch (e) { return null }
}

/** 只补新：本地有同名或同 slug 就一律不动，返回是否真插进去 */
export function 插入新词(conn, 行) {
  const 标题 = String((行 && 行.title) || '').trim()
  if (!标题) return false
  if (查行(conn, 标题)) return false
  let 同slug = null
  try { 同slug = conn.prepare('SELECT title FROM memes WHERE slug = ? LIMIT 1').get(String(行.slug || 标题)) } catch (e) { 同slug = null }
  if (同slug) return false
  conn.prepare(
    'INSERT INTO memes (title, slug, tags, usage, origin, other, summary, aliases) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(
    标题,
    String(行.slug || 标题),
    String(行.tags || ''),
    String(行.usage || ''),
    String(行.origin || ''),
    String(行.other || ''),
    String(行.summary || ''),
    String(行.aliases || ''),
  )
  return true
}

/** 更新已有词条：新值为空就保留旧值（用户手填的 aliases 不会被站点冲掉） */
export function 更新词条(conn, 旧, 行) {
  if (!旧) return false
  const 合并 = {
    slug: 行.slug || 旧.slug,
    tags: 行.tags || 旧.tags,
    usage: 行.usage || 旧.usage,
    origin: 行.origin || 旧.origin,
    other: 行.other || 旧.other,
    summary: 行.summary || 旧.summary,
    aliases: 行.aliases || 旧.aliases || '',
  }
  const 变了 = ['slug', 'tags', 'usage', 'origin', 'other', 'summary', 'aliases'].some(
    (k) => String(旧[k] == null ? '' : 旧[k]) !== String(合并[k] == null ? '' : 合并[k]),
  )
  if (!变了) return false
  conn.prepare('UPDATE memes SET slug=?, tags=?, usage=?, origin=?, other=?, summary=?, aliases=? WHERE title=?')
    .run(合并.slug, 合并.tags, 合并.usage, 合并.origin, 合并.other, 合并.summary, 合并.aliases, 旧.title)
  return true
}

/** 记一条采集日志（设置页「采集」页签读它） */
export function 记采集(conn, { 标题, 来源 = '未知', 备注 = '' } = {}) {
  try {
    conn.prepare('INSERT INTO collect_log (title, at, via, note) VALUES (?, ?, ?, ?)')
      .run(String(标题 || ''), 现在文本(), String(来源), String(备注 || ''))
  } catch (e) { /* 日志失败不影响主流程 */ }
}

export function 读采集记录(conn, 条数 = 20) {
  try {
    return conn.prepare('SELECT title, at, via, note FROM collect_log ORDER BY id DESC LIMIT ?')
      .all(Math.max(1, Math.min(200, Number(条数) || 20)))
  } catch (e) { return [] }
}

/**
 * 运行期补一条词条：联网搜 → 挑最像 → 拉详情 → 只插新 → 记日志。
 * 返回 { ok, 行, 新增, 来源 } 或 { ok:false, 错误 }，调用方自己决定怎么提。
 */
export async function 补一条(文件, 词, { 来源 = '联网搜索', 备注 = '' } = {}) {
  const q = String(词 || '').trim()
  if (!q) return { ok: false, 错误: '空词' }
  let 候选
  try {
    候选 = await 搜词条(q, { 条数: 10 })
  } catch (e) {
    return { ok: false, 错误: '搜索失败：' + ((e && e.message) || e) }
  }
  const 命中 = 挑最像(q, 候选)
  if (!命中) return { ok: false, 错误: '站点也没有' }

  let 行
  try {
    const 详情 = await 拉详情(命中.slug || 命中.title, { 超时: 8000, 重试: 1 })
    行 = 转行(详情 || 命中)
  } catch (e) {
    行 = 转行(命中)
  }
  if (!行.title) 行.title = String(命中.title || q)
  兜底正文(行, 命中)

  const conn = 开库(文件)
  if (!conn) return { ok: false, 错误: '词库打不开' }
  try {
    const 旧 = 查行(conn, 行.title)
    if (旧) return { ok: true, 行: 旧, 新增: false, 来源: '本地已有' }
    const 插了 = 插入新词(conn, 行)
    if (插了) 记采集(conn, { 标题: 行.title, 来源, 备注 })
    return { ok: true, 行: 查行(conn, 行.title) || 行, 新增: 插了, 来源 }
  } finally {
    try { conn.close() } catch (e) { /* 忽略 */ }
  }
}

/** 词条行 → 给模型看的文本（跟 lib/index.js 的 词条文本 一个形状，运行期补词时直接用） */
export function 词条文本(行) {
  if (!行) return ''
  const 段 = ['[梗百科]「' + 行.title + '」']
  if (行.tags) 段.push('标签：' + 行.tags)
  const 用法 = String(行.usage || '').trim()
  const 出处 = String(行.summary || 行.origin || '').trim()
  if (用法) 段.push('怎么用 / 怎么接：\n' + 用法)
  if (出处) 段.push('出处与含义：\n' + 出处)
  return 段.join('\n')
}
