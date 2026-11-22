#!/usr/bin/env node
/*
Base    : https://bicolink.com
Author  : VenzioLûx
Saluran : https://whatsapp.com/channel/0029VarG5MaGE56eduecoC0N
Features:
- Bypass bicolink: lewatin halaman iklan + captcha + countdown, langsung dapet URL tujuan
- Ikutin chain asli situs (slug -> human gate -> verify -> rantai redirect -> form go -> /links/go) — nol browser, nol API pihak ketiga
- Turnstile dilewatin lewat jalur cadangan yang situs sediakan sendiri (HumanGate::jawabanCadangan): nonce dari halaman dihitung, dikirim sebagai nt_fb
- Output JSON: URL tujuan, host tujuan, seluruh rantai redirect, jumlah hop, elapsedMs
- Tiap link nunggu ~6 detik di halaman form (batas anti-bot bicolink). Di VPS ~8 detik/link; di mobile/Termux ~13-16 detik karena tiap hop TLS handshake baru lewat RTT seluler
- Batch: banyak link sekaligus -> JSON array
- Nol dependency npm (butuh binary curl di PATH — bicolink nolak TLS ClientHello Node), Node >= 18

Usage:
  node bicoLink.mjs <url|slug>            JSON: {status, destination_url, destination_host, ...}
  node bicoLink.mjs <url> <url> ...       batch -> JSON array
  node bicoLink.mjs selftest              cek fungsi internal

Contoh:
  node bicoLink.mjs https://bicolink.com/ik2B
  node bicoLink.mjs ik2B
*/

import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const WM = 'VenzioLûx — Vloûte Cataclysm'
const SRC = 'bicolink.com'
const BASE = 'https://bicolink.com'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
const T = 25000
const MAX_HOPS = 24
const GO_DWELL = 5500
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const KIND_MSG = {
    bad_input: 'input must be a bicolink url or slug',
    not_found: 'bicolink link not found',
    ip_blocked: 'bicolink blocked this request wait then retry',
    parse_changed: 'bicolink page structure changed',
    service_down: 'bicolink origin down',
    network: 'can not reach bicolink',
    unknown: 'unexpected bicolink failure',
}

class Fail extends Error {
    constructor(kind, msg, detail) {
        super(msg)
        this.kind = kind
        if (detail) this.detail = String(detail).replace(/\s+/g, ' ').trim().slice(0, 200)
    }
}
const fail = (kind, msg, detail) => { throw new Fail(kind, msg, detail) }

const kindOf = (e) => {
    if (e && e.kind && KIND_MSG[e.kind]) return e.kind
    const m = String((e && (e.message + ' ' + (e.detail || ''))) || '').toLowerCase()
    if (/\b(404|not found)\b/.test(m)) return 'not_found'
    if (/\b(403|429|forbidden|rate limit|too many requests|captcha|cloudflare|turnstile)\b/.test(m)) return 'ip_blocked'
    if (/\b(400|bad request|invalid|unknown command)\b/.test(m)) return 'bad_input'
    if (/\b(52[0-9]|503|service unavailable|bad gateway|gateway timeout)\b/.test(m)) return 'service_down'
    if (/\b(ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|timeout|aborted)\b/.test(m)) return 'network'
    if (/\b(json|parse|structure|selector|form)\b/.test(m)) return 'parse_changed'
    return 'unknown'
}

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

const TMP = mkdtempSync(join(tmpdir(), 'bicoLink-'))
const JAR = join(TMP, 'cookie.txt')
const BODY = join(TMP, 'body.html')
writeFileSync(JAR, '')
process.on('exit', () => rmSync(TMP, { recursive: true, force: true }))

async function req(url, opt = {}) {
    const args = [
        '-sS', '--compressed', '--max-time', String(Math.round(T / 1000)), '-A', UA,
        '-H', 'accept: ' + (opt.accept || 'text/html,application/xhtml+xml,*/*;q=0.8'),
        '-D', '-', '-o', BODY, '-w', '\n__CODE__%{http_code}',
        '-b', JAR, '-c', JAR, '-X', opt.method || 'GET',
    ]
    for (const [k, v] of Object.entries(opt.headers || {})) args.push('-H', `${k}: ${v}`)
    if (opt.body) args.push('--data-binary', opt.body)
    args.push(url)
    let out
    try {
        out = execFileSync('curl', args, { encoding: 'utf8', maxBuffer: 1 << 24 })
    } catch (e) {
        if (e && e.code === 'ENOENT') fail('network', 'curl not found in path install curl', e.message)
        fail('network', KIND_MSG.network, e && e.message)
    }
    const status = Number((out.match(/__CODE__(\d+)/) || [])[1] || 0)
    const loc = ((out.match(/^location: (.+?)\r?$/im) || [])[1] || '').trim()
    const body = readFileSync(BODY, 'utf8')
    if (/Bicolink - Connection Check/.test(body)) fail('ip_blocked', KIND_MSG.ip_blocked, `http ${status}`)
    return { status, loc, body }
}

const post = (url, form, referer) => req(url, {
    method: 'POST',
    body: form,
    accept: 'application/json, text/html;q=0.9, */*;q=0.8',
    headers: {
        'content-type': 'application/x-www-form-urlencoded',
        'x-requested-with': 'XMLHttpRequest',
        ...(referer ? { referer } : {}),
    },
})

const abs = (u, base) => { try { return new URL(u, base).toString() } catch { return '' } }
const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, '') } catch { return '' } }
const unesc = (s) => String(s).replace(/&amp;/g, '&').replace(/&#0?38;/g, '&').replace(/&quot;/g, '"')

const answer = (nonce) => {
    let sum = 0
    for (let i = 0; i < nonce.length; i++) sum = (sum * 31 + nonce.charCodeAt(i) + i) % 1000000007
    return sum.toString(36)
}

const nextHref = (html) => {
    let m = html.match(/id="wpsafe-link"[\s\S]{0,200}?<a[^>]+href="([^"]+)"/)
    if (m) return unesc(m[1])
    m = html.match(/window\.location\.replace\("([^"]+)"\)/)
    if (m) return JSON.parse('"' + m[1] + '"')
    m = html.match(/http-equiv="refresh"[^>]*url=([^">]+)/i)
    if (m) return unesc(m[1])
    return ''
}

const goForm = (html) => {
    const m = html.match(/<form[^>]*id="go-link"[^>]*action="([^"]*)"[^>]*>([\s\S]*?)<\/form>/)
    if (!m) return null
    const pairs = []
    for (const inp of m[2].matchAll(/<input[^>]*>/g)) {
        const name = (inp[0].match(/name="([^"]*)"/) || [])[1]
        if (!name) continue
        pairs.push([unesc(name), unesc((inp[0].match(/value="([^"]*)"/) || [])[1] || '')])
    }
    return { action: m[1] || '/links/go', body: new URLSearchParams(pairs).toString() }
}

async function resolve(raw) {
    const T0 = performance.now()
    const chain = []
    let cur = raw
    let r = await req(cur)
    chain.push(cur)
    if (r.status >= 300 && r.status < 400 && r.loc) {
        cur = abs(r.loc, cur)
        r = await req(cur)
        chain.push(cur)
    }
    if (r.status === 404) fail('not_found', KIND_MSG.not_found, cur)
    if (r.status >= 500) fail('service_down', KIND_MSG.service_down, `http ${r.status}`)

    const origin = new URL(cur).origin
    const slug = (new URL(cur).pathname.split('/').filter(Boolean).pop() || '')
    if (!slug) fail('bad_input', KIND_MSG.bad_input, cur)
    const freeUrl = `${origin}/al/free/${slug}`

    // human gate
    r = await req(freeUrl)
    chain.push(freeUrl)
    const nonce = (r.body.match(/var nonce = "([a-f0-9]+)"/) || [])[1] || ''
    if (nonce) {
        const v = await post(`${origin}/al/verify/${slug}`, `nt_fb=${answer(nonce)}&nt_dari=tantangan`, freeUrl)
        let ok = false
        try { ok = !!JSON.parse(v.body).ok } catch { }
        if (!ok) fail('ip_blocked', 'bicolink human gate rejected verification', v.body)
        r = await req(freeUrl)
        chain.push(freeUrl)
    }

    // rantai redirect -> form go
    let hops = 0
    let form = goForm(r.body)
    while (!form && hops++ < MAX_HOPS) {
        let next = ''
        if (r.status >= 300 && r.status < 400 && r.loc) next = abs(r.loc, cur)
        else next = abs(nextHref(r.body), cur)
        if (!next) fail('parse_changed', KIND_MSG.parse_changed, `${cur} http ${r.status}`)
        cur = next
        r = await req(cur)
        chain.push(cur)
        if (r.status === 404) fail('not_found', KIND_MSG.not_found, cur)
        form = goForm(r.body)
    }
    if (!form) fail('parse_changed', 'bicolink go form not found after redirect chain', cur)

    let g
    for (let i = 0; i < 3; i++) {
        await sleep(i ? 3000 : GO_DWELL)
        g = await post(abs(form.action, cur), form.body, cur)
        if (!/Bad Request/.test(g.body)) break
    }
    let dest = ''
    let msg = ''
    try {
        const j = JSON.parse(g.body)
        dest = typeof j.url === 'string' ? j.url.replace(/&amp;/g, '&') : ''
        msg = typeof j.message === 'string' ? j.message : ''
    } catch { }
    if (!dest) {
        if (/Bad Request/.test(msg)) fail('ip_blocked', KIND_MSG.ip_blocked, msg)
        fail('parse_changed', 'bicolink did not return a destination url', msg || g.body)
    }

    return {
        slug,
        original_url: raw,
        destination_url: dest,
        destination_host: hostOf(dest),
        hops,
        elapsedMs: Math.round(performance.now() - T0),
        watermark: WM,
        source: SRC,
        redirect_chain: chain,
    }
}

const toUrl = (raw) => {
    const s = String(raw || '').trim()
    if (!s) return ''
    if (/^https?:\/\//i.test(s)) return s
    if (/^[A-Za-z0-9_-]{2,20}$/.test(s)) return `${BASE}/${s}`
    return ''
}

function selftest() {
    const assert = (c, m) => { if (!c) throw new Error('selftest: ' + m) }
    // jawabanCadangan
    assert(answer('6e8ff928ce3a183f') === answer('6e8ff928ce3a183f'), 'answer deterministic')
    assert(/^[0-9a-z]+$/.test(answer('abc123')), 'answer base36')
    assert(answer('') === '0', 'answer empty -> 0')
    // nextHref
    assert(nextHref('<div id="wpsafe-link"><a href="https://x/?geo=1" rel="nofollow">') === 'https://x/?geo=1', 'wpsafe-link href')
    assert(nextHref('<script>window.location.replace("https:\\/\\/a.b\\/c")</script>') === 'https://a.b/c', 'js replace')
    assert(nextHref('<meta http-equiv="refresh" content="0;url=https://a.b/?id=1">') === 'https://a.b/?id=1', 'meta refresh')
    assert(nextHref('<p>nothing</p>') === '', 'no next')
    // goForm
    const f = goForm('<form id="go-link" action="/links/go"><input type="hidden" name="_method" value="POST"/><input type="hidden" name="ad_form_data" value="AAA&amp;BBB"/></form>')
    assert(f && f.action === '/links/go', 'form action')
    assert(f.body === '_method=POST&ad_form_data=AAA%26BBB', 'form body encoded+unescaped')
    assert(goForm('<div>x</div>') === null, 'no form -> null')
    // toUrl
    assert(toUrl('ik2B') === 'https://bicolink.com/ik2B', 'slug -> url')
    assert(toUrl('https://bicolink.com/ik2B') === 'https://bicolink.com/ik2B', 'url passthrough')
    assert(toUrl('a b c') === '', 'bad input rejected')
    console.log(JSON.stringify({ status: 'success', source: SRC, watermark: WM, selftest: 'ok' }, null, 2))
}

async function main() {
    const argv = process.argv.slice(2)
    if (!argv.length) { console.error('usage: node bicoLink.mjs <url|slug> [url|slug ...]'); process.exit(1) }
    if (argv[0] === 'selftest') return selftest()

    const out = []
    let failed = 0
    for (const raw of argv) {
        const url = toUrl(raw)
        if (!url) {
            failed++
            out.push({ status: 'error', original_url: String(raw), kind: 'bad_input', error: KIND_MSG.bad_input, watermark: WM, source: SRC })
            continue
        }
        try {
            out.push({ status: 'success', ...(await resolve(url)) })
        } catch (e) {
            failed++
            out.push({
                status: 'error', original_url: url, kind: kindOf(e),
                error: (e && e.message) || KIND_MSG.unknown,
                ...(e && e.detail ? { detail: e.detail } : {}),
                watermark: WM, source: SRC,
            })
        }
    }
    console.log(out.length === 1 ? JSON.stringify(out[0], null, 2) : JSON.stringify(out, null, 2))
    process.exitCode = failed ? 1 : 0
}

main().catch(failOut)
