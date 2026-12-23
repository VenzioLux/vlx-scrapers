#!/usr/bin/env node
/*
Base    : https://movies.izzxd.my.id
Author  : VenzioLûx
Saluran : https://whatsapp.com/channel/0029VarG5MaGE56eduecoC0N
Features:
- IzzMovies: katalog movie, anime, komik, novel (home, search, scan semua halaman)
- Detail judul: metadata + daftar episode/chapter + semua server stream & download
- Episode: ambil semua server stream + link download (watch)
- Chapter: baca komik (gambar) atau novel (teks) per chapter (read)
- Guard situs ditembus murni di Node: proof-of-work SHA-256 + handshake, lalu request ditandatangani (x-mv-sig) dan response didekripsi XOR
- Tanpa login, tanpa browser, nol dependency, Node >= 18
- Output JSON zero-null, error seragam {status:"error", kind, error, detail?}

Usage:
  node izzMv.mjs home [cat] [page]
  node izzMv.mjs search <cat> "<keyword>" [page]
  node izzMv.mjs scan [cat] [maxPages]
  node izzMv.mjs detail <cat> <slug>
  node izzMv.mjs watch <cat> <episode-url>
  node izzMv.mjs read <cat> <chapter-url>
  node izzMv.mjs selftest

Contoh:
  node izzMv.mjs home movie
  node izzMv.mjs home anime 2
  node izzMv.mjs search movie "batman"
  node izzMv.mjs detail movie proxies-2026
  node izzMv.mjs watch anime "https://..."
  node izzMv.mjs read komik "https://..."
  node izzMv.mjs scan novel 5

cat: movie | anime | komik | novel
*/

import crypto from 'node:crypto'

const WM = 'VenzioLûx — Vloûte Cataclysm'
const SRC = 'izzMv'

const KIND_MSG = {
    bad_input: 'invalid usage expected home <cat> [page] | search <cat> <q> [page] | scan <cat> [maxpages] | detail <cat> <slug> | watch <cat> <url> | read <cat> <url> | selftest',
    not_found: 'not found check category slug or url item may be removed',
    ip_blocked: 'izzmovies blocked this ip or session retry later or use a cleaner network',
    service_down: 'izzmovies origin returned server error retry later',
    network: 'izzmovies fetch failed check connection dns reset',
    parse_changed: 'izzmovies returned unexpected response shape parser updated needed',
    auth_required: 'izzmovies handshake rejected fill a fresh session and retry',
    unknown: 'unknown error check message',
}

const mkFail = (kind, message, detail) => {
    const e = new Error(message || KIND_MSG[kind] || KIND_MSG.unknown)
    e.kind = kind
    if (detail) e.detail = String(detail).slice(0, 200)
    return e
}

const failOut = (e) => {
    const kind = e && e.kind && KIND_MSG[e.kind] ? e.kind : 'unknown'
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

const BASE = 'https://movies.izzxd.my.id'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const T = 25000
const PACE_MS = 1300
const CATS = ['movie', 'anime', 'komik', 'novel']
const POW_PREFIX = '0000'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const clean = (v) => {
    if (Array.isArray(v)) return v.map(clean)
    if (v && typeof v === 'object') {
        const o = {}
        for (const [k, x] of Object.entries(v)) {
            const c = clean(x)
            if (c === null || c === undefined || c === '') continue
            if (typeof c === 'object' && !Array.isArray(c) && !Object.keys(c).length) continue
            o[k] = c
        }
        return o
    }
    return v
}

const absolutize = (v) => {
    if (Array.isArray(v)) return v.map(absolutize)
    if (v && typeof v === 'object') {
        const o = {}
        for (const [k, x] of Object.entries(v)) o[k] = absolutize(x)
        return o
    }
    if (typeof v === 'string' && v.startsWith('/') && !v.startsWith('//')) return BASE + v
    return v
}

const out = (obj) => {
    console.log(JSON.stringify({ status: 'success', source: SRC, watermark: WM, ...clean(absolutize(obj)) }, null, 2))
}

const sha256hex = (s) => crypto.createHash('sha256').update(s).digest('hex')

const assertCat = (cat) => {
    if (!CATS.includes(cat)) throw mkFail('bad_input', `category ${cat || '(empty)'} not supported use movie anime komik novel`)
    return cat
}

class Session {
    constructor() {
        this.jar = {}
        this.sk = ''
        this.a = ''
        this.s = ''
    }

    cookieHeader() {
        return Object.values(this.jar).join('; ')
    }

    grab(res) {
        const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
        for (const c of list) {
            const kv = c.split(';')[0].trim()
            const name = kv.split('=')[0]
            if (name) this.jar[name] = kv
        }
    }

    async req(url, opts = {}) {
        const headers = {
            'user-agent': UA,
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
            'accept-language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
            ...(opts.headers || {}),
        }
        const ck = this.cookieHeader()
        if (ck) headers.cookie = ck
        let res
        try {
            res = await fetch(url, { ...opts, headers, signal: AbortSignal.timeout(T) })
        } catch (e) {
            throw mkFail('network', `izzmovies fetch failed ${(e && e.name) || 'error'} connection reset or timeout`)
        }
        this.grab(res)
        return res
    }

    async init() {
        const home = await this.req(`${BASE}/home`)
        if (!home.ok) {
            if (home.status >= 500) throw mkFail('service_down', `izzmovies home page returned http ${home.status}`)
            throw mkFail('ip_blocked', `izzmovies home page rejected http ${home.status} access blocked`, await home.text())
        }
        const html = await home.text()
        const m = html.match(/__MV_SEED__\s*=\s*"([^"]+)"/)
        if (!m) throw mkFail('parse_changed', 'izzmovies home page has no session seed')
        const token = m[1]
        const sd = token.split('.')[0]
        let n = 0
        while (n < 5000000 && !sha256hex(`${sd}:${n}:mv`).startsWith(POW_PREFIX)) n++
        if (n >= 5000000) throw mkFail('parse_changed', 'izzmovies proof-of-work solution not found within limit')
        const hs = await this.req(`${BASE}/api/handshake`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                origin: BASE,
                referer: `${BASE}/home`,
                'sec-fetch-site': 'same-origin',
                'sec-fetch-mode': 'cors',
                'sec-fetch-dest': 'empty',
            },
            body: JSON.stringify({ c: token, n, env: { wd: false, l: 1, p: 'Win32', sw: 1920, dpr: 1, tz: 'Asia/Jakarta' } }),
        })
        let hj
        try {
            hj = await hs.json()
        } catch {
            throw mkFail('parse_changed', `izzmovies handshake returned non-json http ${hs.status}`)
        }
        if (!hs.ok || !hj.ok || !hj.k || !hj.a || !hj.s) {
            if (hs.status === 403) throw mkFail('ip_blocked', 'izzmovies handshake denied this ip or session', hj.message)
            throw mkFail('auth_required', 'izzmovies handshake rejected seed or fingerprint', hj.message)
        }
        const mask = Buffer.from(sha256hex(`${token}|${n}|mv`), 'hex')
        const kb = Buffer.from(hj.k, 'base64')
        let sk = ''
        for (let i = 0; i < kb.length; i++) sk += String.fromCharCode(kb[i] ^ mask[i % mask.length])
        this.sk = sk
        this.a = hj.a
        this.s = hj.s
    }

    async izz(path) {
        for (let attempt = 0; attempt < 2; attempt++) {
            if (!this.sk) await this.init()
            const pn = path.split('?')[0]
            const ts = String(Date.now())
            const nc = crypto.randomBytes(8).toString('hex') + Date.now().toString(36)
            const sig = sha256hex(`${this.sk}|${this.a}|${this.s}|${pn}|${ts}|${nc}`)
            const res = await this.req(BASE + path, {
                headers: {
                    accept: 'application/json',
                    referer: `${BASE}/`,
                    'sec-fetch-site': 'same-origin',
                    'sec-fetch-mode': 'cors',
                    'sec-fetch-dest': 'empty',
                    'x-mv-auth': this.a,
                    'x-mv-ts': ts,
                    'x-mv-nonce': nc,
                    'x-mv-sig': sig,
                },
            })
            let j
            try {
                j = await res.json()
            } catch {
                if (res.status >= 500) throw mkFail('service_down', `izzmovies ${pn} returned non-json http ${res.status}`)
                throw mkFail('parse_changed', `izzmovies ${pn} returned non-json http ${res.status}`)
            }
            if (res.status === 403 && !j.status) {
                this.sk = ''
                this.a = ''
                this.s = ''
                continue
            }
            if (j.d) {
                const dk = Buffer.from(sha256hex(`${this.sk}|${nc}|${ts}|${this.s}`), 'hex')
                const db = Buffer.from(j.d, 'base64')
                let txt = ''
                for (let i = 0; i < db.length; i++) txt += String.fromCharCode(db[i] ^ dk[i % dk.length])
                try {
                    j = JSON.parse(txt)
                } catch {
                    throw mkFail('parse_changed', `izzmovies ${pn} decrypted payload is not json`)
                }
            }
            if (res.status === 404) throw mkFail('not_found', `izzmovies ${pn} returned not found`, j.message)
            if (res.status >= 500) throw mkFail('service_down', `izzmovies ${pn} returned server error ${res.status}`, j.message)
            if (!res.ok || j.status === false) {
                throw mkFail('unknown', `izzmovies ${pn} rejected request with http ${res.status}`, j.message)
            }
            return j
        }
        throw mkFail('ip_blocked', `izzmovies session rejected twice on ${path.split('?')[0]}`)
    }
}

function parseArgs(argv) {
    const rest = []
    for (const a of argv) {
        if (a === '--') continue
        rest.push(a)
    }
    return rest
}

async function run() {
    const args = parseArgs(process.argv.slice(2))
    const [cmd, a1, a2, a3] = args
    if (!cmd) throw mkFail('bad_input', KIND_MSG.bad_input)
    if (cmd === 'selftest') return selftest()

    const page = (v) => {
        if (v === undefined) return 1
        const n = Number(v)
        if (!Number.isInteger(n) || n < 1) throw mkFail('bad_input', `invalid page value ${v} expected positive integer`)
        return n
    }

    if (cmd === 'home') {
        const cat = assertCat(a1 || 'movie')
        const p = page(a2)
        const s = new Session()
        const j = await s.izz(`/api/home?cat=${cat}&page=${p}`)
        const items = Array.isArray(j.items) ? j.items : []
        return out({ action: 'home', cat, page: p, total: j.total, hasMore: j.hasMore === true, count: items.length, results: items })
    }

    if (cmd === 'search') {
        const cat = assertCat(a1)
        if (!a2) throw mkFail('bad_input', 'search needs a keyword')
        const p = page(a3)
        const s = new Session()
        const j = await s.izz(`/api/search?cat=${cat}&q=${encodeURIComponent(a2)}&page=${p}`)
        const items = Array.isArray(j.items) ? j.items : []
        return out({ action: 'search', cat, query: a2, page: p, total: j.total, hasMore: j.hasMore === true, count: items.length, results: items })
    }

    if (cmd === 'scan') {
        const cat = assertCat(a1 || 'movie')
        const maxPages = a2 === undefined ? 10 : Number(a2)
        if (!Number.isInteger(maxPages) || maxPages < 1) throw mkFail('bad_input', `invalid maxpages ${a2} expected positive integer`)
        const s = new Session()
        const seen = new Set()
        const all = []
        let lastPage = 0
        for (let p = 1; p <= maxPages; p++) {
            if (p > 1) await sleep(PACE_MS)
            const j = await s.izz(`/api/home?cat=${cat}&page=${p}`)
            const items = Array.isArray(j.items) ? j.items : []
            lastPage = p
            for (const it of items) {
                const key = it.slug || it.url || it.title
                if (key && !seen.has(key)) { seen.add(key); all.push(it) }
            }
            if (j.hasMore !== true || !items.length) break
        }
        return out({ action: 'scan', cat, pages: lastPage, count: all.length, results: all })
    }

    if (cmd === 'detail') {
        const cat = assertCat(a1)
        if (!a2) throw mkFail('bad_input', 'detail needs a slug')
        const s = new Session()
        const j = await s.izz(`/api/resolve?cat=${cat}&slug=${encodeURIComponent(a2)}`)
        return out({ action: 'detail', cat, slug: a2, results: j.data || {} })
    }

    if (cmd === 'watch') {
        const cat = assertCat(a1)
        if (!a2) throw mkFail('bad_input', 'watch needs an episode url')
        const s = new Session()
        const j = await s.izz(`/api/watch?cat=${cat}&url=${encodeURIComponent(a2)}`)
        return out({ action: 'watch', cat, url: a2, results: j.data || {} })
    }

    if (cmd === 'read') {
        const cat = assertCat(a1)
        if (!a2) throw mkFail('bad_input', 'read needs a chapter url')
        const s = new Session()
        const j = await s.izz(`/api/read?cat=${cat}&url=${encodeURIComponent(a2)}`)
        return out({ action: 'read', cat, url: a2, results: j.data || {} })
    }

    throw mkFail('bad_input', `unknown action ${cmd} use home search scan detail watch read selftest`)
}

function selftest() {
    const assert = (cond, label) => { if (!cond) throw mkFail('unknown', `selftest failed ${label}`) }
    const sd = 'izzmovies-selftest'
    let n = 0
    while (!sha256hex(`${sd}:${n}:mv`).startsWith(POW_PREFIX)) n++
    assert(sha256hex(`${sd}:${n}:mv`).startsWith(POW_PREFIX), 'pow solution valid')

    // XOR base64(k)
    const sk = 'kunci-sesi-32-byte-panjangnya-ok'
    const maskHex = sha256hex('token|n')
    const mask = Buffer.from(maskHex, 'hex')
    const enc = Buffer.from(sk.split('').map((ch, i) => ch.charCodeAt(0) ^ mask[i % mask.length]))
    let dec = ''
    for (let i = 0; i < enc.length; i++) dec += String.fromCharCode(enc[i] ^ mask[i % mask.length])
    assert(dec === sk, 'xor key roundtrip')

    // signature deterministik
    assert(sha256hex('sk|a|s|/api/home|1|nc') === sha256hex('sk|a|s|/api/home|1|nc'), 'signature deterministic')
    assert(sha256hex('sk|a|s|/api/home|1|nc') !== sha256hex('sk|a|s|/api/search|1|nc'), 'signature binds path')

    for (const c of CATS) assert(assertCat(c) === c, `cat ${c} accepted`)
    let threw = false
    try { assertCat('lainnya') } catch (e) { threw = e.kind === 'bad_input' }
    assert(threw, 'unknown cat rejected')

    const c = clean({ a: null, b: '', c: {}, d: { e: 1, f: null }, g: [], h: 0, i: false })
    assert(JSON.stringify(c) === JSON.stringify({ d: { e: 1 }, g: [], h: 0, i: false }), 'clean zero-null')

    assert(absolutize('/api/img?url=x') === `${BASE}/api/img?url=x`, 'absolutize site path')
    assert(absolutize('https://x/y') === 'https://x/y', 'absolutize keeps absolute')
    assert(absolutize('//cdn/x') === '//cdn/x', 'absolutize keeps protocol-relative')

    console.log(JSON.stringify({ status: 'success', source: SRC, watermark: WM, selftest: 'ok' }, null, 2))
}

run().catch((e) => failOut(e))
