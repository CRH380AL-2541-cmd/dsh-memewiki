# 改动清单：0.2.1 vs 0.2.0

本仓库 v0.2.1 在 0.2.0 基础上继续修改。下面每一项都由 `git diff --numstat` 对着 0.2.0 的文件实测得出。

## 逐文件 diff

| 文件 | 变化 | 说明 |
| --- | --- | --- |
| `lib/index.js` | +109 / −14 | 短命令/闲聊整句停用词；同步超时 15→45 分钟；主动玩梗档位（配置、注入、接口）；远端清单与仓库地址指回本 fork |
| `lib/client.js` | +49 / −1 | 设置页「主动玩梗」开关 + 三档；关于页致谢改为 thawline |
| `scripts/lib/collector.mjs` | +70 / −4 | B 站播放量热度判定（`取播放量` / `够火`）；扫列表保留 `source_video` |
| `scripts/sync-cnmeme.mjs` | +47 / −4 | 批量采集热度过滤：只收播放量 ≥ 5 万的新词，跳过有日志 |
| `package.json` | +4 / −10 | `version` 0.2.1；`files` 整理为发布清单 |
| `README.md` | +13 / −43 | 特性补「只收火梗」「主动玩梗可调」；致谢改为 thawline；安装指向本 fork |
| `NOTICE` | +8 / −5 | 致谢改为 thawline（AstrBot 只作上游沿革说明） |
| `安装说明-Windows.md` | +11 / −7 | 版本号 0.2.1；补 0.2.1 新特性 |

## 新增能力

### 1. 短命令 / 闲聊不再触发联网补词

「继续」「接着」「往下」「好的收到」「嗯」这类整句，或明显的闲聊/问状态整句，不再当梗去查。以前每句「继续」都会白查一次梗维基，现在直接放过。

### 2. 增量采集 + 每 7 天全量兜底

站点词条列表按 updated_at 倒序，给了「截止时间」就增量扫：遇到比它更旧的条目就停，平时几秒到几十秒跑完（全站 6792 条要翻 227 页、三小时量级，增量通常 1–3 页）。纯按时间增量有盲区——站点上新、但「更新时间」写的是旧日期的条目永远进不来，所以每 7 天兜一次全站。`--full` 强制从头翻。

### 3. 同步超时放宽到 45 分钟

全量翻完要三小时量级，15 分钟的旧超时不够用，改成 45 分钟。

### 4. 只收「火」的梗（自动采集热度过滤）

站点 API 没有热度字段，条目里唯一的外部热度线索是 B 站源视频的 bvid。自动采集先拿 B 站公开 view 接口查播放量，低于 **5 万**的新词不收；没有源视频的也不自动收。你点名问到才补的词不受限——问过就说明有热度。跳过明细打在同步输出里。

### 5. 主动玩梗选项 + 优化

设置页新增「主动玩梗」开关 + 三档（关 / 偶尔提一句 / 自然融入，默认自然档）。关掉后今日梗单不再注入、只被动接梗；两档都保留「不硬塞、不解释出处、一句最多一个」的底线，偶尔档只喂 1 条素材、自然档 3 条。

### 6. 远端清单与仓库地址指回本 fork

「检查更新」和「关于页」的仓库地址都指向 `CRH380AL-2541-cmd/dsh-memewiki`。README 顶部主致谢改为上游 [thawline/dsh-memewiki](https://github.com/thawline/dsh-memewiki) v0.1.20，原版权声明保留；AstrBot 插件只作为上游历史沿革提及。

---

# 改动清单：0.2.0 vs 上游 0.1.20

本仓库基于 [thawline/dsh-memewiki](https://github.com/thawline/dsh-memewiki) 的 **v0.1.20**（commit `588ec315a3c231e38e59ee00a79316d8eea2b3cb`，2026-11-05）改造，版本号 0.2.0。

改动清单不是回忆出来的：下面每一项都由 `git diff --no-index` 对着上游同 commit 的文件实测得出。

## 逐文件 diff

| 文件 | 变化 | 说明 |
| --- | --- | --- |
| `lib/index.js` | +205 / −7 | 补词、采集内核加载、定时采集、采集接口、配置项、路由 |
| `lib/client.js` | +153 / −2 | 「采集」页签：两个开关、间隔、记录列表、立刻采集 |
| `scripts/sync-cnmeme.mjs` | +68 / −208 | 采集逻辑抽进 collector.mjs，这里只剩 CLI 包装 |
| `scripts/lib/collector.mjs` | **新增**（14,898 字节） | 采集内核：翻列表、拉详情、拆 HTML、只插新、备份、采集日志 |
| `package.json` | +2 / −2 | `version` 0.1.20 → 0.2.0；`description` 补上联网补梗 |
| `README.md` | 重写 | 0.2.0 的安装、配置、采集说明 |
| `cordis.patch.yml` | 无变化 | 插件注册方式没动 |

## 新增能力

### 1. 自动联网补词

本地词库查不到时，拿「梗名」这一个字符串去 cnmeme.wiki 的公开搜索 API 搜一条，命中就把详情（来源 / 用法 / 其他）写成正式词条插进 `data/memes.db`。

- 插入前按 `title` 和 `slug` 查重，**只 INSERT，不 UPDATE**：已有条目（包括用户手改过的）一条都不动。
- 写库前自动备份 `data/memes.db.bak-YYYYMMDDHHmmss`。
- 两条路径分开处理：
  - `search_meme_wiki` 工具是异步的，当场等网络、当场把释义返回给模型；
  - 预查注入的 `systemPrompt.context()` 回调必须同步返回，等不了网络，所以它只启动后台补词任务、这一轮不注入，补完下一轮再提到同一个词就命中。
- 开关：配置项 `自动联网搜索`（默认 `true`），设置页「采集」页可关。关掉后本地查不到就直接说不知道，不联网。

### 2. 采集内核 `scripts/lib/collector.mjs`（新增）

把原来只存在于 `sync-cnmeme.mjs` 里的采集逻辑抽成可复用模块，命令行脚本和运行期共用同一份实现。导出：

```js
开库(文件)             // 读写打开 node:sqlite
备份词库(文件)         // 写 memes.db.bak-YYYYMMDDHHmmss，返回备份路径
扫列表(选项)           // 翻 /api/v1/public/memes，带重试与间隔
拉详情(slug, 选项)     // 拉单条，按 h2 拆 来源 / 用法 / 其他
插入新词(conn, 行)     // 只 INSERT OR IGNORE，不覆盖
更新词条(conn, 行)     // 站点修订时用，空值保留本地旧值
补一条(文件, 词, 选项) // 搜一条 → 查重 → 插入，工具与预查共用
记采集(conn, ...)      // 写 collect_log
读采集记录(conn, 条数)
```

`sync-cnmeme.mjs` 相应缩减为参数解析 + 循环调用，`--dry-run`、`--no-existing` 行为不变。

### 3. 采集日志表 `collect_log`

老的 `memes.db` 里没有这张表，插件启动时自动建（`CREATE TABLE IF NOT EXISTS`，只加表、不动 `memes`）：

```sql
CREATE TABLE IF NOT EXISTS collect_log (
  id    INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  at    TEXT NOT NULL,   -- YYYY-MM-DD HH:MM:SS
  via   TEXT,            -- 工具补词 / 预查补词 / 更新词库 / 手动采集
  note  TEXT
);
```

### 4. 定时自动采集

配置项 `自动采集`（默认 `false`）与 `采集间隔小时`（默认 `24`，范围 1–168）。插件每分钟检查一次 `meta.built_at` 的年龄，超过间隔就 spawn 一次 `scripts/sync-cnmeme.mjs --no-existing`（只补新）。已在跑、或词库比间隔还新时跳过。设置里开/关会自动重排定时器。

### 5. 设置页「采集」页签

四页签变成 词条库 / 反馈 / **采集** / 关于。采集页内容：

- 「不认识的梗，自动联网搜一条收进词库」开关（写 `自动联网搜索`）
- 「定时批量补新词（自动采集）」开关 + 间隔小时
- 累计条数、最近记录（词条名 / 时间 / 来源 / 备注）
- 「立刻采集一次」按钮
- 一行说明：数据都写在本机 `data` 目录的 `memes.db`，采集只 INSERT 新条目

### 6. HTTP 接口（`/api/memewiki` 前缀，同上游路由注册方式）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/state` | 新增字段：`自动联网搜索`、`自动采集`、`采集间隔小时` |
| GET | `/collect?limit=20` | 采集记录：`{ 总条数, 词库年龄小时, 最近: [...] }` |
| GET | `/sync` | 当前同步状态（是否在跑、上次结果） |
| POST | `/sync` | 立刻采集一次，走 `--no-existing` |

## 修复

**上游的备份文件名 bug。** 0.1.20 里备份路径写成单引号字符串：

```js
const 备份 = join(dirname(文件), '`memes.db.bak-${时间戳()}`')
```

模板占位符在单引号里不展开，每次采集都写同一个字面量文件名（`memes.db.bak-${时间戳()}`），前一次备份被后一次覆盖，时间戳完全丢失。0.2.0 改成模板字符串：

```js
const 备份 = join(dirname(文件), `memes.db.bak-${时间戳()}`)
```

实测产出 `memes.db.bak-20261205092500` 这类正确文件名。

## 没动的部分

预查注入的触发判断与文案、`search_meme_wiki` / `feedback_meme_wiki` 两个工具、词条增删改查、提交昵称、检查更新、串子程度、`cordis.patch.yml`、`memes` 表结构、词库数据（6792 条，与上游同版本）。

## 验证记录

- 打包产物 `dsh-memewiki-0.2.0.tgz` 解包后 29 项检查全过：文件齐全、无 `memewiki.json`、无 `.bak`、词库 6792 条、`collect_log` 为空、两个工具与预查注入都注册、`/state` `/collect` `/list` 正常。
- 解包副本上真跑采集（`--no-existing --pages=3`，37 秒）：6792 → 6829，新增 37、旧条目改动 0、丢失 0，备份文件名正确。
- 用 `dsh plugin --profile friendtest add <tgz>` 在临时 DSH_HOME 里真装一遍：pnpm 装出 `dsh-memewiki 0.2.0`，profile 的 `dependencies` 与 `dsh.profile.bundles` 自动写入，装好的目录再跑采集 6792 → 6803。
- 用假 ctx 加载打包后的 `lib/index.js`，接口返回新条目（在 `/list` 里搜得到、有释义），`/collect` 能看到 `via=更新词库` 的记录。
