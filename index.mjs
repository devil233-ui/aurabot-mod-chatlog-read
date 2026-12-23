/** @type {import('../aurabot').AurabotModule} */
/**
 * 给 DSH 会话（尤其「工作间」/自主唤醒）一个带说话人的流水读口。
 *
 * 为什么需要它：工作间不是聊天会话，拿不到 qq_* 工具，只能 bash 直读
 * chatlog/*.jsonl；她一再按 `user/sender/name` 猜字段（实测 30 次猜错、1 次用对），
 * 说话人整列读空，写消息时把主语补成「你」，于是把自己 17:28 说的话记到主人头上。
 * 这个工具只做一件事：按天读流水，逐行带 who，支持 offset 分页与 from/to 时间段过滤。
 *
 * 只读，不写任何文件；days 默认 0 = 全部（27 天约 4 MB），也可指定最近几天。
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const DIR = process.env.AURABOT_CHATLOG_DIR || '/root/.dsh/plugins-data/aurabot/chatlog'
const AUTONOMY_DIR = process.env.AURABOT_AUTONOMY_CHATLOG_DIR || '/root/.dsh/autonomy/chatlog'
const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const TIME_RE = /^(\d{2}):(\d{2})$/
const DATE_TIME_RE = /^(\d{2})-(\d{2}) (\d{2}):(\d{2})$/

function listDirDays(dir) {
  try {
    return readdirSync(dir)
      .filter((name) => DAY_FILE.test(name))
      .map((name) => name.slice(0, 10))
  } catch {
    return []
  }
}

function dayList() {
  const days = new Set([...listDirDays(DIR), ...listDirDays(AUTONOMY_DIR)])
  return [...days].sort()
}

function stamp(t) {
  const ms = Number(t)
  if (!Number.isFinite(ms) || ms <= 0) return '??:??'
  const d = new Date(ms > 1e11 ? ms : ms * 1000)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function parseBound(raw, label) {
  const s = String(raw ?? '').trim()
  if (s === '') return { value: null }
  let m = s.match(TIME_RE)
  if (m) {
    const hh = Number(m[1])
    const mm = Number(m[2])
    if (hh > 23 || mm > 59) return { error: `${label} 时间无效：${s}（小时 00–23，分钟 00–59）` }
    return { value: { kind: 'time', text: s } }
  }
  m = s.match(DATE_TIME_RE)
  if (m) {
    const mo = Number(m[1])
    const da = Number(m[2])
    const hh = Number(m[3])
    const mm = Number(m[4])
    if (mo < 1 || mo > 12 || da < 1 || da > 31 || hh > 23 || mm > 59) {
      return { error: `${label} 时间无效：${s}（格式 MM-DD HH:MM）` }
    }
    return { value: { kind: 'datetime', text: s } }
  }
  return { error: `${label} 格式不对：${s}（请填 HH:MM 或 MM-DD HH:MM）` }
}

function matchBound(rowStamp, bound, cmp) {
  if (!bound) return true
  if (!DATE_TIME_RE.test(rowStamp)) return false
  const target = bound.kind === 'time' ? rowStamp.slice(6) : rowStamp
  return cmp === 'gte' ? target >= bound.text : target <= bound.text
}

function readDirDay(dir, day) {
  try {
    return readFileSync(join(dir, `${day}.jsonl`), 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '')
      .map((line) => {
        try {
          return JSON.parse(line)
        } catch {
          return null
        }
      })
      .filter(Boolean)
  } catch {
    return []
  }
}

function readDay(day, wanted = '') {
  const dirs = wanted === 'autonomy:wake'
    ? [AUTONOMY_DIR]
    : wanted === ''
      ? [DIR, AUTONOMY_DIR]
      : [DIR]
  if (dirs.length === 1) return readDirDay(dirs[0], day)
  const merged = []
  let idx = 0
  for (const dir of dirs) {
    for (const row of readDirDay(dir, day)) {
      merged.push({ row, idx: idx++ })
    }
  }
  merged.sort((a, b) => {
    const ta = Number(a.row.t) || 0
    const tb = Number(b.row.t) || 0
    return ta !== tb ? ta - tb : a.idx - b.idx
  })
  return merged.map((item) => item.row)
}

function search(args = {}) {
  const query = String(args.query ?? '').trim()
  const words = query === '' ? [] : query.split(/\s+/).filter(Boolean)
  const wanted = String(args.chat ?? '').trim()
  const limit = Math.min(Math.max(Number(args.limit) || 60, 1), 300)

  const hasOffset = args.offset !== undefined && args.offset !== null && args.offset !== ''
  let offset = 0
  if (hasOffset) {
    const n = Number(args.offset)
    if (!Number.isInteger(n) || n < 0) {
      return { ok: false, message: 'offset 必须是非负整数（从 0 开始）' }
    }
    offset = n
  }

  const fromParsed = parseBound(args.from, 'from')
  if (fromParsed.error) return { ok: false, message: fromParsed.error }
  const toParsed = parseBound(args.to, 'to')
  if (toParsed.error) return { ok: false, message: toParsed.error }

  const all = dayList()
  if (all.length === 0) return { ok: true, message: `流水目录里没有文件：${DIR}` }

  const date = String(args.date ?? '').trim()
  let days = all
  if (date !== '') {
    if (!DATE_RE.test(date)) return { ok: false, message: 'date 要填 YYYY-MM-DD，例如 2026-11-25' }
    days = all.filter((d) => d === date)
    if (days.length === 0) return { ok: true, message: `流水里没有 ${date} 这天。` }
  } else {
    const raw = args.days === undefined || args.days === null || args.days === '' ? 0 : Number(args.days)
    const back = Number.isFinite(raw) ? Math.min(Math.max(Math.floor(raw), 0), 365) : 0
    days = back === 0 ? all : all.slice(-back)
  }

  const hits = []
  for (const day of days) {
    for (const row of readDay(day, wanted)) {
      if (row.forgottenAt) continue
      if (wanted !== '' && String(row.chatId ?? '') !== wanted) continue
      const rowStamp = stamp(row.t)
      if (!matchBound(rowStamp, fromParsed.value, 'gte')) continue
      if (!matchBound(rowStamp, toParsed.value, 'lte')) continue
      const text = String(row.text ?? '').replace(/\s+/g, ' ').trim()
      if (words.length > 0 && !words.every((w) => text.includes(w))) continue
      const who = String(row.who ?? '?')
      const where = String(row.chatId ?? '')
      hits.push(`${rowStamp} [${where}] ${who}：${text.slice(0, 200)}`)
    }
  }
  if (hits.length === 0) {
    const scope = date !== '' ? date : `最近 ${days.length} 天`
    return { ok: true, message: `${scope}的流水里没找到「${query || '（空）'}」${wanted === '' ? '' : `（chat=${wanted}）`}。` }
  }

  const total = hits.length
  if (hasOffset) {
    if (offset >= total) {
      return { ok: true, message: `命中 ${total} 条，offset=${offset} 已超出末尾（共 ${total} 条）。` }
    }
    const page = hits.slice(offset, offset + limit)
    const end = offset + page.length
    const tailHint = end < total ? `；还有 ${total - end} 条未读，下一页传 offset=${end}` : '；已到末尾'
    const head = `命中 ${total} 条，当前返回第 ${offset + 1}–${end} 条（who=bot 是她自己的话）${tailHint}：`
    return { ok: true, message: `${head}\n${page.join('\n')}` }
  }

  const tail = hits.slice(-limit)
  const moreHint = total > tail.length ? '；如需从头通读，请传 offset=0 分页或用 from/to 按时间段翻看' : ''
  const head = `命中 ${total} 条，下面是最近 ${tail.length} 条（who=bot 就是她自己的话，不是主人说的）${moreHint}：`
  return { ok: true, message: `${head}\n${tail.join('\n')}` }
}

export default {
  id: 'chatlog-read',
  name: '查流水',
  version: '0.3.0',
  api: 1,
  description: '给 DSH 会话一个带说话人的本地流水读口（支持 offset 分页与 from/to 时间段过滤）',
  setup(api) {
    const allowed = (exec) => {
      const sid = String(exec?.sessionId ?? '')
      const hub = api.core?.hub
      if (sid === '' || typeof hub?.turnSendersAllOwner !== 'function') return true
      return hub.turnSendersAllOwner(sid) === true
    }
    api.dshTool(
      api.defineTool({
        name: 'qq_chatlog_read',
        description:
          '读本地 QQ 聊天流水（只读，按天翻，支持 offset 分页与 from/to 时间段过滤）。每一行都带说话人：who=bot 是她自己发出去的话，who=devil 是主人，其余是群友昵称。' +
          '工作间（自主唤醒）没有聊天上下文、也用不了 qq_* 工具，要确认「这句话是谁说的」只走这个口，不要用 bash/read/grep 直接翻 chatlog 的 jsonl 猜字段（那份流水的字段是 t/who/uid/chatId/text，猜错了说话人整列会空）。' +
          '全天超过单页上限时请从 offset=0 开始按提示翻页通读，或用 from/to 按时间段分段读取。',
        properties: {
          query: { type: 'string', description: '关键词，空格分隔表示每个词都要出现；不填就是整段流水' },
          date: { type: 'string', description: '只看这一天，填 2026-11-25 这种格式；填了就忽略 days' },
          days: { type: 'integer', description: '往回翻几天，默认 0 表示全部；填正整数就只看最近几天，最多 365' },
          chat: { type: 'string', description: '只看某个聊天，填 private:1250226509、group:1034185861 或 autonomy:wake（自主小房间）；不填就是全部（含 QQ 与自主小房间按时间合并）' },
          limit: { type: 'integer', description: '最多回多少行，默认 60，上限 300' },
          offset: { type: 'integer', description: '可选：从第几条开始按时间正序分页（0-based）。传了之后从头按顺序返回，不传则默认返回最近 limit 条' },
          from: { type: 'string', description: '可选：起始时间（含），格式 HH:MM 或 MM-DD HH:MM' },
          to: { type: 'string', description: '可选：结束时间（含），格式 HH:MM 或 MM-DD HH:MM' },
        },
        required: [],
        execute: async (args, exec) => {
          // 跨聊天读流水等于把主人的私聊翻给别人看：只放行「这一轮说话的全是主人」的回合
          // （主人私聊、主人自己开的会话、自主唤醒的回合都算；群里别人问她时不算）。
          if (!allowed(exec)) return { ok: false, message: '这条流水只在主人开口的回合里能读。' }
          return search(args)
        },
      }),
    )
  },
}
