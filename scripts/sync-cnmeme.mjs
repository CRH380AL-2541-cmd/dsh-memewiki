#!/usr/bin/env node
/**
 * 从 cnmeme.wiki 公开 API 同步词库到 data/memes.db
 *
 * 用法：
 *   node scripts/sync-cnmeme.mjs                 # 扫描全站 + 增量更新（默认）
 *   node scripts/sync-cnmeme.mjs --dry-run       # 只报告会改什么，不写库
 *   node scripts/sync-cnmeme.mjs --no-existing   # 只补新词条，不动已有词条
 *   node scripts/sync-cnmeme.mjs --pages=2       # 只扫前 2 页（调试用）
 *
 * 采集逻辑（翻列表、拉详情、拆 HTML、只插新 / 只回填空字段、记采集日志）全在
 * scripts/lib/collector.mjs，运行期联网补词用的也是同一份——这里只是命令行外壳。
 *
 * 自动采集只收「火」的梗：按 B 站源视频播放量 ≥ 5 万过滤（无源视频的不收）。
 * 写库规则：默认只回填本地为空的字段，本地填过的 aliases 不会被冲掉；
 * 带 --no-existing 时连更新都不做，只补新词条。写库前备份，写完后更新 meta。
 */
import { existsSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as 内核 from './lib/collector.mjs'

const 根目录 = dirname(dirname(fileURLToPath(import.meta.url)))
const 词库文件 = join(根目录, 'data', 'memes.db')

const 参数 = process.argv.slice(2)
const 试运行 = 参数.includes('--dry-run')
const 只加新条 = 参数.includes('--no-existing')
const 页参数 = 参数.find((a) => a.startsWith('--pages='))
const 上限页 = 页参数 ? Math.max(0, parseInt(页参数.slice(8), 10) || 0) : 0
// 默认增量：列表按 updated_at 倒序，扫到比上次构建更旧的就停（几十秒跑完）
// --full 才从头翻完整站（三小时量级，只在怀疑数据错乱时用）
let 全量 = 参数.includes('--full')

const 等待 = (ms) => new Promise((r) => setTimeout(r, ms))
const 开始时间 = Date.now()

if (!existsSync(词库文件)) {
  console.error('没找到词库：' + 词库文件)
  process.exit(1)
}

const db = 内核.开库(词库文件)
if (!db) {
  console.error('词库打不开：' + 词库文件)
  process.exit(1)
}

const 本地 = db.prepare('SELECT title, slug, aliases FROM memes').all()
const 本地标题 = new Set(本地.map((r) => r.title))
const 本地slug = new Set(本地.map((r) => r.slug))
const 本地数 = 本地.length
const 构建时间 = 内核.读meta(db, 'built_at')
const 截止 = 构建时间 ? Date.parse(构建时间.replace(' ', 'T')) : 0

// 纯按时间增量有个盲区：站点上新、但「更新时间」写的是旧日期的条目永远进不来
// （试过：删掉 5 条再同步，它们因为日期早于当天，被早停跳过了）。
// 所以每 7 天兜一次全站；平时只扫当天，几秒到几十秒。
const 上次全量 = 内核.读meta(db, 'last_full_at')
const 上次全量时间 = 上次全量 ? Date.parse(上次全量.replace(' ', 'T')) : 0
if (!全量 && (!上次全量时间 || Date.now() - 上次全量时间 >= 7 * 24 * 3600 * 1000)) 全量 = true

console.log('本地词库 ' + 本地数 + ' 条' + (构建时间 ? '，上次构建 ' + 构建时间 : ''))
console.log('扫描 cnmeme.wiki 公开词条列表…' + (全量 ? '（每 7 天一次的全站兜底，会久一点）' : '（只看上次构建之后有更新的）'))

let 站点
try {
  站点 = await 内核.扫列表({
    每页: 30,
    上限页,
    间隔: 120,
    截止时间: 全量 ? 0 : 截止,
    on进度: ({ 页, 条数 }) => {
      if (页 % 25 === 0) {
        console.log('  已翻 ' + 页 + ' 页 / ' + 条数 + ' 条（' + ((Date.now() - 开始时间) / 1000).toFixed(0) + 's）')
      }
    },
  })
} catch (e) {
  console.error('翻列表失败：' + (e && e.message))
  db.close()
  process.exit(1)
}
console.log('站点公开词条 ' + 站点.length + ' 条')

const 站点slug = new Set(站点.map((x) => x.slug))
let 新增 = []
const 待更新 = []
for (const it of 站点) {
  const 已有 = 本地标题.has(it.title) || 本地slug.has(it.slug)
  if (!已有) 新增.push(it)
  else if (!只加新条 && 截止 && it.updated_at && Date.parse(it.updated_at) > 截止) 待更新.push(it)
}


// 热度过滤：只收「火」的梗（B 站源视频播放量 ≥ 阈值）。没有源视频的自动采集也不收。
// 只作用于批量采集；用户点名问到才补的词（运行期补词）不受此限。
{
  const 留下 = []
  let 无源 = 0
  const 冷门 = []
  for (const it of 新增) {
    const 判 = await 内核.够火(it)
    if (判.火) 留下.push(it)
    else if (!内核.条目bvid(it)) 无源++
    else 冷门.push({ title: it.title, 播放量: 判.播放量 })
    await 等待(150)
  }
  if (新增.length) {
    console.log('热度过滤：' + 新增.length + ' 条新词里留下 ' + 留下.length + ' 条，跳过 ' + (新增.length - 留下.length) +
      ' 条（无源视频 ' + 无源 + ' / 播放量不够 ' + 冷门.length + '）')
    冷门.slice(0, 8).forEach((x) => console.log('  跳过：' + x.title + '（播放量 ' + (x.播放量 || 0) + '）'))
    if (冷门.length > 8) console.log('  …还有 ' + (冷门.length - 8) + ' 条播放量不够的')
  }
  新增 = 留下
}

// 本地有、站点没有的（下架/改名），只报告不动。增量扫描只拿到最近的一段，不能据此判断下架
const 下架 = 全量 ? 本地.filter((r) => !站点slug.has(r.slug)).map((r) => r.title) : []

console.log('新增 ' + 新增.length + ' 条，需更新 ' + 待更新.length + ' 条' +
  (下架.length ? '，站点已无 ' + 下架.length + ' 条（保留）' : ''))
if (!新增.length && !待更新.length) {
  console.log('已经是最新，不用改。')
  db.close()
  process.exit(0)
}

const 目标 = 新增.concat(待更新)
const 详情 = []
let 失败 = 0
for (let i = 0; i < 目标.length; i++) {
  const it = 目标[i]
  try {
    详情.push(await 内核.拉详情(it.slug, { 超时: 20000, 重试: 4 }))
  } catch (e) {
    失败++
    console.log('  失败：' + it.title + '（' + (e && e.message) + '）')
  }
  if ((i + 1) % 10 === 0) console.log('  详情 ' + (i + 1) + '/' + 目标.length)
  await 等待(250)
}

if (试运行) {
  console.log('\n[试运行] 会新增：')
  新增.forEach((x) => console.log('  + ' + x.title))
  console.log('[试运行] 会更新：')
  待更新.forEach((x) => console.log('  * ' + x.title))
  if (失败) console.log('失败 ' + 失败 + ' 条')
  db.close()
  process.exit(0)
}

const 备份 = 内核.备份词库(词库文件)
let 插入数 = 0
let 更新数 = 0
const 更新过的 = []

db.exec('BEGIN')
let 本轮已写 = 0
try {
  for (const item of 详情) {
    const 行 = 内核.转行(item)
    if (!行.title) {
      console.log('跳过没有标题的详情：' + JSON.stringify(item).slice(0, 160))
      continue
    }
    const 旧 = 内核.查行(db, 行.title)
    if (!旧) {
      if (内核.插入新词(db, 行)) {
        插入数++
        内核.记采集(db, { 标题: 行.title, 来源: '更新词库', 备注: 'sync-cnmeme' })
      }
    } else if (内核.更新词条(db, 旧, 行)) {
      更新数++
      更新过的.push(行.title)
    }
    // 分批提交：万一被看门狗掐掉，前面写进去的不会跟着回滚
    本轮已写++
    if (本轮已写 % 25 === 0) {
      db.exec('COMMIT')
      db.exec('BEGIN')
    }
  }
  const 总数 = 内核.词库条数(db)
  内核.写meta(db, 'built_at', 内核.现在文本())
  内核.写meta(db, 'count', String(总数))
  内核.写meta(db, 'source', 内核.采集来源)
  if (全量) 内核.写meta(db, 'last_full_at', 内核.现在文本())
  db.exec('COMMIT')
  console.log('\n完成：' + 本地数 + ' → ' + 总数 + ' 条（新增 ' + 插入数 + '，更新 ' + 更新数 +
    (失败 ? '，失败 ' + 失败 : '') + '）')
  if (更新过的.length) console.log('更新：' + 更新过的.join('、'))
  if (备份) console.log('备份：' + 备份)
  console.log('耗时 ' + ((Date.now() - 开始时间) / 1000).toFixed(0) + ' 秒')
} catch (e) {
  try { db.exec('ROLLBACK') } catch (e2) { /* 忽略 */ }
  console.error('写库失败，已回滚：' + (e && e.message))
  process.exitCode = 1
} finally {
  db.close()
}
