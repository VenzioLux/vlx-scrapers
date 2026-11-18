/*
Base    : https://claude.ai
Author  : VenzioLûx
Saluran : https://whatsapp.com/channel/0029VarG5MaGE56eduecoC0N
Features:
- Baca riwayat percakapan claude.ai: daftar org, daftar conversation, isi satu conversation
- Isi conversation diambil dari cabang AKTIF saja (current_leaf_message_uuid), jadi yang keluar thread terakhir yang lu lihat, bukan cabang yang dibuang
- Kirim prompt langsung ke claude.ai (SSE stream) — balasan, ringkasan thinking, sisa kuota (5 jam / 7 hari + percent) kebaca
- Nol browser, nol npm install, Node >= 18. Cuma butuh cookie lu sendiri

COOKIE — BACA DULU:
- Cookie = kredensial penuh akun claude.ai. JANGAN SHARE file ini saat COOKIE terisi. Kalau file publik, cookie lu diambil orang = akun hilang.
- Yang dipakai cuma 3: sessionKey (wajib), sessionKeyV3 (kalau ada, tapi sama aja kayak sessionKey isi-nya), lastActiveOrg (opsional, auto-resolve). Sisanya cookie analytics -> buang.
- sessionKey itu HttpOnly, jadi eruda/document.cookie gak nampilin. Ambil dari DevTools > Network > request ke claude.ai/api > Request Headers > copy nilai header `cookie` (utuh). Tempel ke COOKIE di bawah.
- Pakai akun sendiri, tanggung jawab sendiri. Automation lewat cookie = langgar ToS claude.ai, akun bisa di-suspend.

Usage:
  node claude.mjs orgs                             daftar organisasi
  node claude.mjs list [limit]                        daftar percakapan (default 20)
  node claude.mjs read <conversation_id>            isi satu percakapan
  node claude.mjs chat "<prompt>" [opsi]            kirim prompt, tunggu balasan

Opsi chat:
  --conv <id>         lanjutkan percakapan yang ada (default: bikin baru).
                     parent diambil otomatis dari leaf aktif percakapan itu
  --parent <uuid>      paksa parent_message_uuid sendiri (jarang perlu)
  --model <id>        default claude-sonnet-5-5
  --effort <lvl>        low | medium | high (default medium)
  --thinking <mode>   off | auto (default off)
  --org <id>          paksa org id (default: lastActiveOrg dari cookie)

Contoh:
  node claude.mjs list 10
  node claude.mjs read 5f3a1c2e-9b7d-4a11-8c3f-0d2e6a7b9c01
  node claude.mjs chat "ringkas teori relativitas umum dalam 3 poin"
  node claude.mjs chat "lanjut" --conv 5f3a1c2e-9b7d-4a11-8c3f-0d2e6a7b9c01
  node claude.mjs selftest
*/

import { randomUUID } from 'node:crypto'


// isi nilai sessionKey mentah (sk-ant-sid02-xxx) atau header cookie penuh
const COOKIE = ''

const KIND_MSG = {
    bad_input: 'invalid usage expected orgs | list [limit] | read <conversation_id> | chat "<prompt>"',
    not_found: 'not found conversation id missing or deleted',
    auth_required: 'cookie not set or session rejected fill the cookie constant with your claude.ai cookie header',
    ip_blocked: 'ip blocked or cloudflare challenged run from residential ip',
    service_down: 'origin down 52x target unreachable retry later',
    network: 'network error check connection dns reset',
    parse_changed: 'parser changed site structure updated',
    expired: 'session expired sign in again and copy a fresh cookie',
    unknown: 'unknown error check message',
}

const mkFail = (kind, message, detail) => {
    const e = new Error(message || KIND_MSG[kind] || KIND_MSG.unknown)
    e.kind = kind
    if (detail) e.detail = String(detail).slice(0, 200)
    return e
}

const kindOf = (e) => {
    if (e && e.kind && KIND_MSG[e.kind]) return e.kind
    const m = String((e && (e.message + ' ' + (e.detail || ''))) || '').toLowerCase()
    if (/\b(401|unauthorized|cookie not set|session rejected|session expired)\b/.test(m)) return 'auth_required'
    if (/\b(403|429|forbidden|rate limit|too many requests|captcha|cloudflare|blocked)\b/.test(m)) return 'ip_blocked'
    if (/\b(400|bad request|invalid usage|unknown command)\b/.test(m)) return 'bad_input'
    if (/\b(404|not found|no results)\b/.test(m)) return 'not_found'
    if (/\b(52[0-9]|503|service unavailable|bad gateway|gateway timeout)\b/.test(m)) return 'service_down'
    if (/\b(ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|timeout|aborted)\b/.test(m)) return 'network'
    if (/\b(json|parse|unexpected token|structure|selector)\b/.test(m)) return 'parse_changed'
    return 'unknown'
}

const WM = 'VenzioLûx — Vloûte Cataclysm'
const SRC = 'claude.ai'

const failOut = (e) => {
    const kind = kindOf(e)
    console.log(JSON.stringify({
        status: 'error',
        kind,
        error: (e && e.message) || KIND_MSG[kind] || KIND_MSG.unknown,
        ...(e && e.detail ? { detail: String(e.detail).slice(0, 200) } : {}),
        watermark: WM,
        source: SRC,
    }, null, 2))
    process.exit(1)
}

const BASE = 'https://claude.ai'
const API = `${BASE}/api`
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const DEVICE_ID = randomUUID()
const DEFAULT_MODEL = 'claude-sonnet-5-5'
const T = 20000
const T_CHAT = 300000

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
const iso = (v) => {
    if (typeof v === 'number' && v > 0) return new Date(v > 1e12 ? v : v * 1000).toISOString()
    if (typeof v === 'string' && v) { const d = new Date(v); return isNaN(d) ? '' : d.toISOString() }
    return ''
}

const hdr = (extra = {}) => ({
    cookie: COOKIE.includes('=') ? COOKIE : (COOKIE.trim() ? `sessionKey=${COOKIE.trim()}` : ''),
    'user-agent': UA,
    accept: '*/*',
    'content-type': 'application/json',
    origin: BASE,
    referer: `${BASE}/`,
    'anthropic-client-platform': 'web_claude_ai',
    'anthropic-device-id': DEVICE_ID,
    ...extra,
})

const needCookie = () => {
    if (!COOKIE || !COOKIE.trim()) throw mkFail('auth_required', KIND_MSG.auth_required)
}

function parseArgs(argv) {
    const flags = {}
    const rest = []
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i]
        if (a.startsWith('--')) {
            const k = a.slice(2)
            const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true'
            flags[k] = v
        } else rest.push(a)
    }
    return { rest, flags }
}

async function jreq(path, opt = {}) {
    let r
    try {
        r = await fetch(API + path, { ...opt, headers: hdr(opt.headers), signal: AbortSignal.timeout(opt.timeout || T) })
    } catch (e) {
        throw mkFail('network', 'claude.ai request failed', e && e.message)
    }
    const text = await r.text()
    if (r.status >= 500) throw mkFail('service_down', 'claude.ai origin down', `http ${r.status}`)
    if (r.status === 404) throw mkFail('not_found', KIND_MSG.not_found, text.slice(0, 120))
    if (r.status === 429) throw mkFail('ip_blocked', 'claude.ai rate limited wait then retry', text.slice(0, 120))
    if (r.status === 401 || r.status === 403) {
        const cf = /<html|just a moment|cf-|cloudflare/i.test(text)
        if (cf) throw mkFail('ip_blocked', KIND_MSG.ip_blocked, `http ${r.status}`)
        throw mkFail('auth_required', 'session cookie rejected sign in again', text.slice(0, 120))
    }
    let j
    try { j = JSON.parse(text) } catch { throw mkFail('parse_changed', 'claude.ai returned non-json', text.slice(0, 120)) }
    if (!r.ok) throw mkFail('unknown', `claude.ai returned http ${r.status}`, text.slice(0, 120))
    return j
}

function orgFromCookie() {
    const m = COOKIE.match(/(?:^|;\s*)lastActiveOrg=([^;]+)/)
    return m ? decodeURIComponent(m[1]).trim() : ''
}

async function resolveOrg(flags) {
    if (flags.org) return flags.org
    const fromCookie = orgFromCookie()
    if (fromCookie) return fromCookie
    const j = await jreq('/organizations')
    const arr = Array.isArray(j) ? j : j.organizations || j.data || []
    const first = arr[0] || {}
    const id = first.uuid || first.id || ''
    if (!id) throw mkFail('parse_changed', 'claude.ai returned no organization id')
    return id
}

const mapOrg = (o) => ({
    id: o.uuid || o.id || '',
    name: o.name || '',
    capabilities: Array.isArray(o.capabilities) ? o.capabilities.filter((c) => typeof c === 'string') : [],
})

const mapConv = (c) => ({
    id: c.uuid || c.id || '',
    name: c.name || '',
    model: c.model || '',
    createdAt: iso(c.created_at),
    updatedAt: iso(c.updated_at),
    isStarred: !!c.is_starred,
})

function selectActiveLineage(messages, leafId) {
    if (!Array.isArray(messages) || !messages.length) return []
    const byId = new Map(messages.map((m) => [m.uuid, m]))
    if (!leafId || !byId.has(leafId)) return messages
    const chain = []
    const seen = new Set()
    let cur = byId.get(leafId)
    while (cur && !seen.has(cur.uuid)) {
        seen.add(cur.uuid)
        chain.push(cur)
        cur = cur.parent_message_uuid ? byId.get(cur.parent_message_uuid) : null
    }
    return chain.reverse()
}

const blockText = (m) => {
    const parts = (m.content || []).filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text)
    return (parts.length ? parts.join('') : m.text || '')
}

const mapMessage = (m) => ({
    id: m.uuid || '',
    sender: m.sender || '',
    text: blockText(m),
    tools: (m.content || []).filter((b) => b && b.type === 'tool_use').map((b) => b.name || ''),
    attachments: (m.attachments || []).map((a) => a.file_name || '').filter(Boolean),
    createdAt: iso(m.created_at),
})

const newStream = () => ({ text: '', summary: '', messageId: '', model: '', usage: {} })

function mapUsage(ml) {
    const w = (ml && ml.windows) || {}
    const lim = (ml && ml.resolved && ml.resolved.limit) || {}
    const pick = (k) => {
        const x = w[k] || {}
        return {
            status: x.status || '',
            utilization: Number.isFinite(x.utilization) ? x.utilization : 0,
            resetsAt: Number.isFinite(x.resets_at) ? new Date(x.resets_at * 1000).toISOString() : '',
        }
    }
    return {
        status: (ml && ml.type) || '',
        percent: Number.isFinite(lim.percent) ? lim.percent : 0,
        severity: lim.severity || '',
        fiveHour: pick('5h'),
        sevenDay: pick('7d'),
    }
}

function applyEvent(st, ev) {
    const t = ev && ev.type
    if (t === 'message_start' && ev.message) {
        st.messageId = ev.message.uuid || st.messageId
        st.model = ev.message.model || st.model
    } else if (t === 'message_delta' && ev.message) {
        st.messageId = st.messageId || ev.message.uuid || ''
        st.model = st.model || ev.message.model || ''
    } else if (t === 'content_block_delta' && ev.delta) {
        if (ev.delta.type === 'text_delta' && typeof ev.delta.text === 'string') st.text += ev.delta.text
        else if (ev.delta.type === 'thinking_summary_delta' && ev.delta.summary) st.summary += ev.delta.summary.summary || ''
    } else if (t === 'message_limit' && ev.message_limit) {
        st.usage = mapUsage(ev.message_limit)
    } else if (t === 'message_stop' && ev.message) {
        st.messageId = ev.message.uuid || st.messageId
    } else if (t === 'error') {
        const msg = (ev.error && (ev.error.message || ev.error.type)) || 'unknown'
        throw mkFail('unknown', `claude.ai stream error ${msg}`, JSON.stringify(ev.error).slice(0, 150))
    }
    return st
}

async function streamCompletion(orgId, convId, payload) {
    const url = `${API}/organizations/${orgId}/chat_conversations/${convId}/completion`
    let r
    try {
        r = await fetch(url, {
            method: 'POST',
            headers: hdr({
                accept: 'text/event-stream',
                referer: `${BASE}/chat/${convId}`,
            }),
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(T_CHAT),
        })
    } catch (e) {
        throw mkFail('network', 'claude.ai completion request failed', e && e.message)
    }
    if (r.status === 401 || r.status === 403) throw mkFail('auth_required', 'session cookie rejected sign in again', `http ${r.status}`)
    if (r.status >= 500) throw mkFail('service_down', 'claude.ai origin down', `http ${r.status}`)
    if (r.status === 404) throw mkFail('not_found', 'conversation id not found', url)
    if (r.status === 429) throw mkFail('ip_blocked', 'claude.ai rate limited wait then retry', (await r.text()).slice(0, 120))
    if (r.status === 400) throw mkFail('bad_input', 'claude.ai rejected payload check model effort thinking', (await r.text()).slice(0, 120))
    if (!r.ok) throw mkFail('unknown', `claude.ai returned http ${r.status}`, url)

    const st = newStream()
    const dec = new TextDecoder()
    let buf = ''
    for await (const chunk of r.body) {
        buf += dec.decode(chunk, { stream: true })
        let i
        while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim()
            buf = buf.slice(i + 1)
            if (!line.startsWith('data:')) continue
            const raw = line.slice(5).trim()
            if (!raw) continue
            let ev
            try { ev = JSON.parse(raw) } catch { continue }
            applyEvent(st, ev)
        }
    }
    return st
}

async function main() {
    const { rest, flags } = parseArgs(process.argv.slice(2))
    const cmd = rest[0]

    if (cmd === 'selftest') return selftest()
    if (cmd === 'orgs') {
        needCookie()
        const j = await jreq('/organizations')
        const arr = Array.isArray(j) ? j : j.organizations || j.data || []
        if (!Array.isArray(arr)) throw mkFail('parse_changed', 'claude.ai organizations not an array')
        return console.log(JSON.stringify({
            status: 'success', source: SRC, watermark: WM,
            count: arr.length,
            orgs: arr.map(mapOrg),
        }, null, 2))
    }

    if (cmd === 'list') {
        needCookie()
        const org = await resolveOrg(flags)
        const limit = Math.max(1, Math.min(100, num(rest[1]) || 20))
        const j = await jreq(`/organizations/${org}/chat_conversations?limit=${limit}`)
        const arr = Array.isArray(j) ? j : j.conversations || j.data || []
        if (!Array.isArray(arr)) throw mkFail('parse_changed', 'claude.ai conversations not an array')
        return console.log(JSON.stringify({
            status: 'success', source: SRC, watermark: WM,
            org,
            count: arr.length,
            conversations: arr.map(mapConv),
        }, null, 2))
    }

    if (cmd === 'read') {
        needCookie()
        const id = rest[1]
        if (!id) throw mkFail('bad_input', KIND_MSG.bad_input)
        const org = await resolveOrg(flags)
        const j = await jreq(`/organizations/${org}/chat_conversations/${encodeURIComponent(id)}?tree=true&rendering_mode=messages&render_all_tools=true`)
        if (!j || !j.uuid) throw mkFail('not_found', `conversation ${id} not found`)
        const msgs = selectActiveLineage(j.chat_messages || [], j.current_leaf_message_uuid)
        return console.log(JSON.stringify({
            status: 'success', source: SRC, watermark: WM,
            id: j.uuid,
            name: j.name || '',
            model: j.model || '',
            createdAt: iso(j.created_at),
            updatedAt: iso(j.updated_at),
            messageCount: msgs.length,
            messages: msgs.map(mapMessage),
        }, null, 2))
    }

    if (cmd === 'chat') {
        needCookie()
        const prompt = rest[1]
        if (!prompt) throw mkFail('bad_input', KIND_MSG.bad_input)
        const effort = flags.effort || 'medium'
        const thinking = flags.thinking || 'off'
        if (!['low', 'medium', 'high'].includes(effort)) throw mkFail('bad_input', `effort ${effort} invalid expected low medium high`)
        if (!['off', 'auto'].includes(thinking)) throw mkFail('bad_input', `thinking ${thinking} invalid expected off auto`)
        const model = flags.model || DEFAULT_MODEL
        const org = await resolveOrg(flags)
        const convId = flags.conv || randomUUID()

        const payload = {
            prompt,
            model,
            effort,
            thinking_mode: thinking,
            timezone: 'Asia/Jakarta',
            locale: 'en-US',
            turn_message_uuids: { human_message_uuid: randomUUID(), assistant_message_uuid: randomUUID() },
            attachments: [],
            files: [],
            sync_sources: [],
            rendering_mode: 'messages',
            tools: [],
        }
        if (flags.conv) {
            const cur = await jreq(`/organizations/${org}/chat_conversations/${encodeURIComponent(flags.conv)}?rendering_mode=messages`)
            payload.model = flags.model || cur.model || model
            const parent = flags.parent || cur.current_leaf_message_uuid || [...(cur.chat_messages || [])].reverse().find((m) => m.sender === 'assistant')?.uuid || ''
            if (!parent) throw mkFail('not_found', `conversation ${flags.conv} has no message to continue from`)
            payload.parent_message_uuid = parent
        } else {
            payload.create_conversation_params = { name: '', model, include_conversation_preferences: true, paprika_mode: null, compass_mode: null, tool_search_mode: 'auto', is_temporary: false, enabled_imagine: true }
        }

        const st = await streamCompletion(org, convId, payload)
        if (!st.text) throw mkFail('unknown', 'claude.ai stream ended with empty reply')
        return console.log(JSON.stringify({
            status: 'success', source: SRC, watermark: WM,
            org,
            conversationId: convId,
            messageId: st.messageId,
            model: st.model || model,
            effort,
            thinking,
            reply: st.text,
            thinkingSummary: st.summary,
            usage: st.usage,
        }, null, 2))
    }

    throw mkFail('bad_input', KIND_MSG.bad_input)
}

function selftest() {
    const assert = (cond, label) => { if (!cond) throw mkFail('unknown', `selftest failed ${label}`) }

    const msgs = [
        { uuid: 'a', parent_message_uuid: null, sender: 'human' },
        { uuid: 'b', parent_message_uuid: 'a', sender: 'assistant' },
        { uuid: 'b2', parent_message_uuid: 'a', sender: 'assistant' },
        { uuid: 'c', parent_message_uuid: 'b', sender: 'human' },
    ]
    const lin = selectActiveLineage(msgs, 'c')
    assert(lin.length === 3 && lin.map((m) => m.uuid).join() === 'a,b,c', 'lineage active branch')
    assert(selectActiveLineage(msgs, 'nope').length === 4, 'lineage fallback all')
    assert(selectActiveLineage([], 'x').length === 0, 'lineage empty')

    const st = newStream()
    applyEvent(st, { type: 'message_start', message: { uuid: 'm1', model: 'claude-x' } })
    applyEvent(st, { type: 'content_block_delta', delta: { type: 'text_delta', text: 'ha' } })
    applyEvent(st, { type: 'content_block_delta', delta: { type: 'text_delta', text: 'lo' } })
    applyEvent(st, { type: 'content_block_delta', delta: { type: 'thinking_summary_delta', summary: { summary: 'dipikir' } } })
    applyEvent(st, { type: 'message_limit', message_limit: { type: 'within_limit', windows: { '5h': { status: 'within_limit', resets_at: 1794973200, utilization: 0.05 }, '7d': { status: 'within_limit', resets_at: 1795276800, utilization: 0 } }, resolved: { status: 'ok', limit: { kind: 'session', group: 'session', percent: 5, severity: 'normal', resets_at: '2026-11-18T03:40:00+00:00', scope: null, is_active: true }, spend: null } } })
    assert(st.text === 'halo', 'sse text')
    assert(st.summary === 'dipikir', 'sse summary')
    assert(st.messageId === 'm1', 'sse message id')
    assert(st.usage.fiveHour.utilization === 0.05 && st.usage.sevenDay.utilization === 0, 'usage windows')
    assert(st.usage.percent === 5 && st.usage.severity === 'normal' && st.usage.status === 'within_limit', 'usage resolved')
    const u0 = mapUsage({})
    assert(u0.percent === 0 && u0.severity === '' && u0.status === '' && u0.fiveHour.resetsAt === '' && u0.fiveHour.utilization === 0, 'usage zero-null')

    const mm = mapMessage({ uuid: 'z', sender: 'assistant', content: [{ type: 'text', text: 'hi' }, { type: 'tool_use', name: 'web_search' }], created_at: '2026-03-15T10:00:00.000000Z' })
    assert(mm.text === 'hi' && mm.tools.join() === 'web_search' && mm.attachments.length === 0, 'mapMessage')

    return console.log(JSON.stringify({ status: 'success', source: SRC, watermark: WM, selftest: 'ok' }, null, 2))
}

main().catch((e) => failOut(e))
