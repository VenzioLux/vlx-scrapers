#!/usr/bin/env node
/*
Base    : https://move2link.co
Author  : VenzioLûx
Saluran : https://whatsapp.com/channel/0029VarG5MaGE56eduecoC0N
Features:
- Bypass move2link: lewatin countdown + iklan, langsung dapet URL tujuan asli
- Nol browser, nol cookie, nol API pihak ketiga. Protokol asli situs: JWT token -> tiap step tunggu dwell -> PUT /views/track (naikin step) -> di step terakhir POST /views/finalize -> redirect_url
- Gerbang anti-bot = dwell per step: track/finalize kecepetan balikin link iklan mati (decoy, mediafire 404), cukup lama balikin tujuan asli. Link 1-step (adl:4, countdown 6s) beda dari link multi-step (adl:3, tiap step ~12s)
- Jalan penuh tanpa Cloudflare: front-end move2link.co kena managed challenge, tapi root API-nya (api.move2link.com/<id>) nggak. Semua bentuk selesai tanpa nyentuh CF
- Bentuk ?to= di-decode lokal (base64 -> persen-hex -> URL), nol request
- Bentuk move2link.co/<id> di-mint dari api.move2link.com/<id>: 302 + jwt token langsung, nol cookie, nol browser
- Batch: banyak link sekaligus -> JSON array
- Nol dependency, Node >= 18

Usage:
  node move2link.mjs <url|token>        JSON: {success, original_url, alias, destination_url,
                                              destination_host, redirect_chain, views,
                                              elapsedMs, watermark, source}
  node move2link.mjs <url|token> hop    berhenti setelah token terbit (sebelum finalize)
  node move2link.mjs <url> <url> ...    batch -> JSON array
  node move2link.mjs selftest           jalanin cek internal (nggak ada network)

Contoh:
  node move2link.mjs 8dfe44c
  node move2link.mjs "https://go.move2link.co/?to=aHR0cHM6Ly9leGFtcGxlLmNvbS9m"
  node move2link.mjs "https://siendu.com/blog/postingan?token=eyJ..."
  node move2link.mjs eyJhbGciOiJIUzI1NiJ9.eyJzdGVwIjoxLCJtYXhfc3RlcCI6M30.abc
*/

import fs from 'node:fs'

const WM = 'VenzioLûx — Vloûte Cataclysm'
const SRC = 'move2link.co'
const API = 'https://api.move2link.com/api/v1'
const API_ROOT = API.replace(/\/api\/v1$/, '')
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const JWT = /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/
const MAX_TRACK = 24
const GAP_SINGLE = 5800
const GAP_MULTI = 12000
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const KIND_MSG = {
    bad_input: 'invalid usage expected move2link url | go.move2link.co/?to= | ?token= link | jwt',
    not_found: 'not found link may be expired or removed',
    expired: 'token expired open the link again to get a fresh one',
    ip_blocked: 'ip blocked or cloudflare challenged retry later or switch network',
    service_down: 'origin down 52x target unreachable retry later',
    network: 'network error check connection dns reset',
    parse_changed: 'parser changed site structure updated',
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
    if (/cloudflare|challenge|cf-mitigated/.test(m)) return 'ip_blocked'
    if (/\b(403|429|forbidden|rate limit|captcha|blocked)\b/.test(m)) return 'ip_blocked'
    if (/session expired|token expired|expired/.test(m)) return 'expired'
    if (/invalid url|unsupported host|invalid usage/.test(m)) return 'bad_input'
    if (/\b(400|bad request|invalid usage)\b/.test(m)) return 'bad_input'
    if (/\b(404|not found)\b/.test(m)) return 'not_found'
    if (/\b(52[0-9]|503|service unavailable|bad gateway|gateway timeout)\b/.test(m)) return 'service_down'
    if (/ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|fetch failed|timeout|socket hang up/.test(m)) return 'network'
    if (/parse|unexpected token|structure|selector/.test(m)) return 'parse_changed'
    return 'unknown'
}

const failOut = (e) => {
    const kind = kindOf(e)
    console.log(JSON.stringify({
        success: false,
        kind,
        error: (e && e.message) || KIND_MSG[kind],
        ...(e && e.detail ? { detail: String(e.detail).slice(0, 200) } : {}),
        watermark: WM, source: SRC,
    }, null, 2))
    process.exit(1)
}

const hostOf = (url) => { try { return new URL(url).hostname.replace(/^www\./, '') } catch { return null } }
const b64url = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64')
const jwtPayload = (token) => {
    if (!JWT.test(token)) return null
    try { return JSON.parse(b64url(token.split('.')[1]).toString('utf8')) } catch { return null }
}
const fromTo = (raw) => {
    try {
        const b = b64url(String(raw).trim())
        let pct = ''
        for (let i = 0; i < b.length; i++) pct += '%' + b[i].toString(16).padStart(2, '0')
        const out = decodeURIComponent(pct).trim()
        return /^https?:\/\//i.test(out) ? out : null
    } catch { return null }
}
const jwtFrom = (v) => {
    const s = String(v ?? '').trim()
    return JWT.test(s) ? s : null
}
const req = async (url, opt = {}) => {    const t0 = performance.now()
    let res
    try {
        res = await fetch(url, {
            method: opt.method || 'GET',
            redirect: 'manual',
            signal: AbortSignal.timeout(20000),
            headers: {
                'user-agent': UA,
                accept: opt.accept || '*/*',
                ...(opt.origin ? { origin: opt.origin, referer: opt.referer } : {}),
                ...(opt.body ? { 'content-type': 'application/json' } : {}),
                ...(opt.headers || {}),
            },
            body: opt.body,
        })
    } catch (e) {
        throw mkFail('network', `move2link request failed ${url} ${e.name === 'TimeoutError' ? 'timeout' : e.message}`.toLowerCase())
    }
    const text = await res.text()
    return {
        status: res.status,
        headers: res.headers,
        setCookie: res.headers.getSetCookie ? res.headers.getSetCookie() : [],
        location: res.headers.get('location'),
        ms: performance.now() - t0,
        text,
        json: () => { try { return JSON.parse(text) } catch { return null } },
    }
}

const apiCall = async (path, method, token) => {
    const r = await req(`${API}${path}`, {
        method,
        accept: 'application/json',
        origin: 'https://move2link.com',
        referer: 'https://move2link.com/',
        body: JSON.stringify({ token, csrf_token: 'x', imps: [] }),
    })
    const j = r.json()
    const st = (j && j.status) || {}
    const msg = String(st.error || st.message || '').trim()
    if (r.status === 400 || r.status === 401 || r.status === 403) {
        if (/session expired|login again|authentication failed|expired/i.test(msg)) {
            throw mkFail('expired', 'token expired or rejected by move2link api', msg)
        }
        throw mkFail('ip_blocked', `move2link api ${path} refused http ${r.status}`, msg || r.text.slice(0, 120))
    }
    if (r.status >= 500) throw mkFail('service_down', `move2link api ${path} down http ${r.status}`, msg)
    if (r.status !== 200) throw mkFail('parse_changed', `move2link api ${path} unexpected http ${r.status}`, msg || r.text.slice(0, 120))
    if (!j) throw mkFail('parse_changed', `move2link api ${path} returned non json`)
    return j.data ?? {}
}

// go-page exit
const unwrapDest = (url, chain) => {
    let cur = url
    for (let i = 0; i < 4; i++) {
        let u
        try { u = new URL(cur) } catch { break }
        if (!/(^|\.)move2link\.c(o|om)$/i.test(u.hostname)) break
        const to = u.searchParams.get('to')
        if (!to) break
        const dest = fromTo(to)
        if (!dest) throw mkFail('bad_input', 'move2link go page carried an undecodable to param')
        cur = dest
        chain.push(cur)
    }
    return cur
}

// token -> destination
const resolveToken = async (token, opts = {}) => {
    const chain = []
    let cur = token
    const init = jwtPayload(cur)
    if (!Number.isFinite(Number(init?.step)) || Number(init?.step) < 0) {
        throw mkFail('parse_changed', 'token payload has no usable step field')
    }
    if (!Number.isFinite(Number(init?.max_step))) {
        throw mkFail('parse_changed', 'token payload has no max_step field')
    }
    const multi = Number(init.max_step) > 1
    let views = 0
    while (views < MAX_TRACK) {
        const p = jwtPayload(cur) || {}
        const step = Number(p.step)
        const maxStep = Number(p.max_step)
        if (!Number.isFinite(step) || !Number.isFinite(maxStep)) {
            throw mkFail('parse_changed', 'token payload lost step or max_step mid-run')
        }
        if (step >= maxStep - 1) break
        await sleep(GAP_MULTI) // dwell per step
        const d = await apiCall('/views/track', 'PUT', cur)
        const next = jwtFrom(d.token)
        if (!next) throw mkFail('parse_changed', 'api track returned no next token')
        if (next === cur) throw mkFail('parse_changed', 'api track returned same token, step not advancing')
        cur = next
        views++
    }
    if (views >= MAX_TRACK) throw mkFail('parse_changed', `token step not advancing after ${MAX_TRACK} track calls`)
    if (opts.stopAtHop) return { token: cur, views, chain }

    await sleep(multi ? GAP_MULTI : GAP_SINGLE) // gerbang dwell
    const f = await apiCall('/views/finalize', 'POST', cur)
    const raw = String(f.redirect_url || '').trim()
    if (!/^https?:\/\//i.test(raw)) throw mkFail('parse_changed', 'api finalize returned no redirect_url')
    const url = unwrapDest(raw, chain)
    return { token: cur, views: views + 1, destination: url, chain }
}

const parseMintLocation = (loc) => {
    const s = String(loc || '')
    if (/\/link-not-found\b/.test(s)) return { notFound: true }
    const m = /[?&]token=(eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/.exec(s)
    let dest = null
    try { const to = new URL(s).searchParams.get('to'); if (to) dest = fromTo(to) } catch { }
    if (!m && !dest) return null
    return { token: m ? m[1] : null, dest }
}

const mintFromAlias = async (alias) => {
    const r = await req(`${API_ROOT}/${encodeURIComponent(alias)}`, { accept: 'text/html,*/*;q=0.8' })
    if (r.status === 404) throw mkFail('not_found', `move2link alias http 404 link gone`)
    if (r.status >= 500) throw mkFail('service_down', `move2link alias mint down http ${r.status}`)
    const p = parseMintLocation(r.location)
    if (p && p.notFound) throw mkFail('not_found', 'move2link alias not found or expired')
    if (!p) throw mkFail('parse_changed', `move2link alias mint unexpected http ${r.status} location=${String(r.location).slice(0, 80)}`)
    return { token: p.token, dest: p.dest, chain: [r.location].filter(Boolean) }
}

const parseInput = (raw) => {
    const s = String(raw ?? '').trim()
    if (!s) return null
    if (JWT.test(s)) return { token: s, alias: null }
    if (/^https?:\/\//i.test(s)) return { url: s, alias: null }
    if (/^[A-Za-z0-9_-]{4,32}$/.test(s)) return { url: `https://move2link.co/${s}`, alias: s }
    return null
}

async function resolve(link, opts = {}) {
    const T0 = performance.now()
    // bare jwt token
    if (opts.bareToken) {
        const r = await resolveToken(opts.bareToken, opts)
        return {
            original_url: null, alias: null,
            destination_url: opts.stopAtHop ? null : r.destination,
            destination_host: opts.stopAtHop ? null : (hostOf(r.destination) || ''),
            redirect_chain: opts.stopAtHop ? [] : [r.destination],
            views: r.views, entry: 'token',
            ...(opts.stopAtHop ? { token: r.token } : {}),
            elapsedMs: Math.round(performance.now() - T0), watermark: WM, source: SRC,
        }
    }

    const u = new URL(link)
    const host = hostOf(link)
    const qToken = jwtFrom(u.searchParams.get('token'))
    const qTo = u.searchParams.get('to')
    if (qTo) {
        const dest = fromTo(qTo)
        if (!dest) throw mkFail('bad_input', 'move2link to param is not a decodable base64 destination')
        return {
            original_url: link, alias: null, destination_url: dest, destination_host: hostOf(dest) || '',
            redirect_chain: [link, dest], views: 0, entry: 'to',
            elapsedMs: Math.round(performance.now() - T0), watermark: WM, source: SRC,
        }
    }

    if (qToken) {
        const r = await resolveToken(qToken, opts)
        return {
            original_url: link, alias: null,
            destination_url: opts.stopAtHop ? null : r.destination,
            destination_host: opts.stopAtHop ? null : (hostOf(r.destination) || ''),
            redirect_chain: [link, ...(r.chain || [])].filter(Boolean),
            views: r.views, entry: 'token',
            ...(opts.stopAtHop ? { token: r.token } : {}),
            elapsedMs: Math.round(performance.now() - T0), watermark: WM, source: SRC,
        }
    }

    if (/(^|\.)move2link\.c(o|om)$/i.test(host || '')) {
        const alias = new URL(link).pathname.replace(/^\/+/, '').split('/')[0] || null
        if (!alias) throw mkFail('bad_input', 'move2link entry has no alias in path')
        const e = await mintFromAlias(alias)
        if (e.dest) {
            const dest = unwrapDest(e.dest, e.chain)
            return {
                original_url: link, alias, destination_url: dest, destination_host: hostOf(dest) || '',
                redirect_chain: e.chain, views: 0, entry: 'entry-to',
                elapsedMs: Math.round(performance.now() - T0), watermark: WM, source: SRC,
            }
        }
        const r = await resolveToken(e.token, opts)
        return {
            original_url: link, alias,
            destination_url: opts.stopAtHop ? null : r.destination,
            destination_host: opts.stopAtHop ? null : (hostOf(r.destination) || ''),
            redirect_chain: [...e.chain, ...(r.chain || [])],
            views: r.views, entry: 'entry',
            ...(opts.stopAtHop ? { token: r.token } : {}),
            elapsedMs: Math.round(performance.now() - T0), watermark: WM, source: SRC,
        }
    }

    throw mkFail('bad_input', `unsupported host ${host} expected move2link.co go.move2link.co siendu.com or token`)
}

function help() {
    const t = fs.readFileSync(process.argv[1], 'utf8')
    const m = t.match(/Usage:\n([\s\S]*?)\n\*\//)
    console.log(m ? m[1].replace(/^ {2}/gm, '') : 'node move2link.mjs <url|token> [hop]')
}

function selftest() {
    const assert = (c, m) => { if (!c) throw new Error('selftest failed ' + m) }
    const b = (s) => Buffer.from(s, 'utf8').toString('base64')

    assert(fromTo(b('https://example.com/file.zip')) === 'https://example.com/file.zip', 'to roundtrip')
    assert(fromTo(b('https://example.com/a b.zip')) === 'https://example.com/a b.zip', 'to space')
    assert(fromTo(b('https://mega.nz/file/x#k')) === 'https://mega.nz/file/x#k', 'to fragment')
    assert(fromTo(b('ftp://example.com/x')) === null, 'to reject scheme')
    assert(fromTo('!!!') === null, 'to reject garbage')

    // jwt parse
    const h = b('{"alg":"HS256","typ":"JWT"}').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
    const pl = b('{"step":2,"max_step":9}').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_')
    const t = `${h}.${pl}.sig`
    assert(JWT.test(t), 'jwt shape')
    assert(jwtPayload(t).step === 2 && jwtPayload(t).max_step === 9, 'jwt payload')

    // alias mint
    assert(parseMintLocation(`https://siendu.com/en/random?token=${t}&locale=en&step=0`).token === t, 'mint token')
    assert(parseMintLocation(`https://siendu.com/x?to=${b('https://d.example/f')}`).dest === 'https://d.example/f', 'mint to')
    assert(parseMintLocation('https://move2link.com/link-not-found?back_url=x').notFound === true, 'mint not found')
    assert(parseMintLocation('') === null, 'mint garbage')

    // input klasifikasi
    assert(parseInput('abc123XY').url === 'https://move2link.co/abc123XY', 'alias')
    assert(parseInput('abc123XY').alias === 'abc123XY', 'alias field')
    assert(parseInput('https://go.move2link.co/?to=x').url.startsWith('https://go.'), 'url passthrough')
    assert(parseInput(t).token === t, 'bare token')

    const c1 = []
    assert(unwrapDest(`https://go.move2link.co/?to=${b('https://host.example/f.bin')}`, c1) === 'https://host.example/f.bin', 'unwrap single')
    assert(c1.length === 1, 'unwrap chain')
    const c2 = []
    const two = `https://go.move2link.co/?to=${b(`https://go.move2link.co/?to=${b('https://host.example/g.bin')}`)}`
    assert(unwrapDest(two, c2) === 'https://host.example/g.bin', 'unwrap nested')
    assert(c2.length === 2, 'unwrap nested chain')
    const c3 = []
    assert(unwrapDest('https://host.example/f.bin', c3) === 'https://host.example/f.bin' && c3.length === 0, 'unwrap passthrough')

    // kind mapping
    assert(kindOf(mkFail('ip_blocked')) === 'ip_blocked', 'kind explicit')
    assert(kindOf(new Error('session expired, please try again')) === 'expired', 'kind expired')
    assert(kindOf(new Error('cloudflare challenge')) === 'ip_blocked', 'kind cf')
    assert(kindOf(new Error('Invalid URL')) === 'bad_input', 'kind invalid url')

    console.log('selftest ok')
}

async function main() {
    const argv = process.argv.slice(2)
    if (argv.includes('selftest')) return selftest()
    const flags = { hop: false }
    const inputs = []
    for (const a of argv) {
        if (a === 'hop' || a === '--hop') { flags.hop = true; continue }
        if (a === 'json' || a === '--json') continue
        if (a === '-h' || a === '--help' || a === 'help') { help(); return }
        inputs.push(a)
    }
    if (!inputs.length) { help(); process.exitCode = 1; return }

    const out = []
    let failed = 0
    for (const raw of inputs) {
        const p = parseInput(raw)
        if (!p) {
            failed++
            out.push({
                success: false, original_url: String(raw), kind: 'bad_input',
                error: KIND_MSG.bad_input, watermark: WM, source: SRC,
            })
            continue
        }
        try {
            const r = await resolve(p.url || p.token, { stopAtHop: flags.hop, bareToken: p.token || null })
            out.push({ success: true, ...r, ...(p.alias ? { alias: p.alias } : {}) })
        } catch (e) {
            failed++
            out.push({
                success: false, original_url: p.url || p.token, kind: kindOf(e),
                error: (e && e.message) || KIND_MSG.unknown,
                ...(e && e.detail ? { detail: String(e.detail).slice(0, 200) } : {}),
                watermark: WM, source: SRC,
            })
        }
    }
    console.log(out.length === 1 ? JSON.stringify(out[0], null, 2) : JSON.stringify(out, null, 2))
    process.exitCode = failed ? 1 : 0
}

main().catch(e => failOut(e))
