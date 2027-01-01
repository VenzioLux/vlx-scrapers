#!/usr/bin/env node
/*
Base    : https://sfl.gl
Author  : VenzioLûx
Saluran : https://whatsapp.com/channel/0029VarG5MaGE56eduecoC0N
Features:
- Bypass SafelinkU (sfl.gl): lewatin halaman iklan + countdown, langsung dapet URL tujuan
- Kalau sfl.gl kena Cloudflare challenge, otomatis pakai host mirror safelinku (khaddavi.net / safelinku.com)
- Ikutin chain asli situs (shortlink -> redirect -> token anti-bot -> verify -> go -> file page) — tanpa API pihak ketiga, tanpa key/login/browser
- Output JSON: URL tujuan, host tujuan, dan redirect chain
- Batch: banyak link sekaligus -> JSON array
- Nol dependency, Node >= 18

Usage:
  node sflGl.mjs <url|alias>           JSON: {status, original_url, alias, destination_url,
                                              destination_host, redirect_chain,
                                              elapsedMs}
  node sflGl.mjs <url|alias> hop       berhenti di hasil /api/go (sebelum file page)
  node sflGl.mjs <url> <url> ...        batch -> JSON array

Contoh:
  node sflGl.mjs https://sfl.gl/PdKKCb
  node sflGl.mjs PdKKCb hop
  node sflGl.mjs PdKKCb PdKKCb
*/

import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'

const WM = 'VenzioLûx — Vloûte Cataclysm'
const SRC = 'sfl.gl'
const UA = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Mobile Safari/537.36'
const MAX_HOPS = 15
const FALLBACK_HOSTS = ['https://khaddavi.net', 'https://safelinku.com']
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const fail = (message, detail) => {
    const e = new Error(message)
    if (detail) e.detail = String(detail).slice(0, 200)
    return e
}

class CookieJar {
    constructor() { this.cookies = new Map() }
    setFromHeaders(headers) {
        const list = typeof headers.getSetCookie === 'function'
            ? headers.getSetCookie()
            : headers.get('set-cookie') ? [headers.get('set-cookie')] : []
        for (const raw of list) {
            if (!raw) continue
            const nv = raw.split(';')[0].trim()
            const i = nv.indexOf('=')
            if (i > 0) this.cookies.set(nv.slice(0, i).trim(), nv.slice(i + 1).trim())
        }
    }
    header() { return [...this.cookies.entries()].map(([k, v]) => `${k}=${v}`).join('; ') }
    get(name) { return this.cookies.get(name) }
}

class HeaderJar {
    constructor() { this.map = new Map() }
    absorb(headers) {
        for (const [k, v] of headers.entries()) {
            if (['x-session', 'x-dl', 'x-vt', 'x-referer'].includes(k.toLowerCase())) this.map.set(k.toLowerCase(), v)
        }
    }
    toObject() {
        const out = {}
        for (const [k, v] of this.map.entries()) out[k.replace(/(^|-)([a-z])/g, (_, p, c) => p + c.toUpperCase())] = v
        return out
    }
}

async function fetchWithJar(url, options, jar, xJar) {
    let currentUrl = url
    let method = options.method || 'GET'
    let body = options.body
    const reqHeaders = {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
        'Accept-Encoding': 'gzip, deflate',
        ...(options.headers || {}),
    }
    let redirectCount = 0
    while (true) {
        if (jar) {
            const c = jar.header()
            if (c) reqHeaders.Cookie = c
        }
        if (xJar) Object.assign(reqHeaders, xJar.toObject())
        const response = await fetch(currentUrl, {
            method,
            headers: reqHeaders,
            body,
            redirect: 'manual',
            signal: AbortSignal.timeout(25000),
        })
        if (jar) jar.setFromHeaders(response.headers)
        if (xJar) xJar.absorb(response.headers)
        if (response.status >= 300 && response.status < 400) {
            const loc = response.headers.get('location')
            if (!loc || redirectCount >= MAX_HOPS) return { response, url: currentUrl }
            redirectCount++
            reqHeaders.Referer = currentUrl
            currentUrl = new URL(loc, currentUrl).href
            method = 'GET'
            body = undefined
            delete reqHeaders['Content-Type']
            delete reqHeaders['Content-Length']
            continue
        }
        return { response, url: currentUrl }
    }
}

function sessionToken(rawXsrfCookie) {
    const unquoted = decodeURIComponent(rawXsrfCookie)
    const dummyFp = crypto.createHash('sha256').update('webgl:dummy||audio:12.34||canvas:abc||fonts:20||system:8CPU,8GB||env:Asia/Jakarta').digest('hex')
    const suffix = '#' + Buffer.from(dummyFp).toString('base64')
    const base = unquoted.length > 128 ? unquoted.slice(0, 128) : unquoted
    return base.slice(0, 128 - suffix.length) + suffix
}

function detectSafelink(html) {
    const form = html.match(/<form[^>]+action=["']([^"']+)["'][^>]*>([\s\S]*?)<\/form>/i)
    const ray = html.match(/name=["']ray_id["']\s+value=["']([^"']+)["']/i)
    const alias = html.match(/name=["']alias["']\s+value=["']([^"']+)["']/i)
    if (!form || !ray) return null
    return { action: form[1], rayId: ray[1], alias: alias ? alias[1] : null }
}

function extractDestination(html) {
    const patterns = [
        /window\.location\.href\s*=\s*["']([^"']+)["']/i,
        /window\.location\.replace\(\s*["']([^"']+)["']\s*\)/i,
        /location\.href\s*=\s*["']([^"']+)["']/i,
        /location\.replace\(\s*["']([^"']+)["']\s*\)/i,
        /window\.location\s*=\s*["']([^"']+)["']/i,
        /<meta[^>]+http-equiv=["']refresh["'][^>]+content=["'][^"']*url=([^"']+)["']/i,
    ]
    for (const re of patterns) {
        const m = html.match(re)
        if (!m) continue
        const u = m[1]
            .replace(/\\\//g, '/')
            .replace(/\\u0026/g, '&')
            .replace(/&amp;/g, '&')
            .replace(/\\u003d/g, '=')
            .replace(/\\u003f/g, '?')
        if (/^https?:\/\//i.test(u)) return u
    }
    return null
}

function isFinalDestination(url) {
    if (!url || !/^https?:\/\//i.test(url)) return false
    if (/sfl\.gl|safelinku|khaddavi|comun\.id|cloudflare|challenge/i.test(url)) return false
    if (/\/ready\/go|\/redirect\.php|\/api\//i.test(url)) return false
    return true
}

function isChallenge(res, html) {
    if (res.status === 403 || res.status === 429 || res.status === 503) return true
    if (res.headers.get('cf-mitigated')) return true
    const sample = String(html || '').slice(0, 4000)
    return /<title>\s*Just a moment\.\.\.\s*<\/title>|cf-browser-verification|cf_chl_opt|Enable JavaScript and cookies to continue/i.test(sample)
}

function hostOf(url) {
    try { return new URL(url).hostname.replace(/^www\./, '') } catch { return null }
}

function toUrl(raw) {
    const s = String(raw || '').trim()
    if (!s) return null
    if (/^https?:\/\//i.test(s)) {
        try { return new URL(s).toString() } catch { return null }
    }
    if (/^[A-Za-z0-9_-]{4,12}$/.test(s)) return `https://sfl.gl/${s}`
    return null
}

function shortCode(url) {
    try {
        const parts = new URL(url).pathname.split('/').filter(Boolean)
        return parts.length ? parts[parts.length - 1] : null
    } catch { return null }
}

async function bypassSafelink(shortUrl, initialHtml, jar, opts = {}) {
    const xJar = new HeaderJar()
    const html = initialHtml || await (await fetchWithJar(shortUrl, {}, jar, xJar)).response.text()
    const sl = detectSafelink(html)
    if (!sl) return null

    const chain = [shortUrl]
    const parsedAction = new URL(sl.action, shortUrl)
    const gateway = `${parsedAction.protocol}//${parsedAction.host}`
    const aliasParam = sl.alias ? `&alias=${encodeURIComponent(sl.alias)}` : ''
    const redirectUrl = `${gateway}/redirect.php?ray_id=${encodeURIComponent(sl.rayId)}${aliasParam}`

    const r2 = await fetchWithJar(redirectUrl, { headers: { Referer: shortUrl } }, jar, xJar)
    chain.push(r2.url)
    await r2.response.text()
    let referer = r2.url

    const apiHeaders = () => {
        const xTok = jar.get('XSRF-TOKEN')
        const h = {
            Origin: gateway,
            Referer: referer,
            'Content-Type': 'application/json',
            Accept: '*/*',
            'X-Requested-With': 'XMLHttpRequest',
            'ngrok-skip-browser-warning': 'true',
            'Idempotency-Key': crypto.randomUUID(),
            'Sec-Fetch-Site': 'same-origin',
            'Sec-Fetch-Mode': 'cors',
            'Sec-Fetch-Dest': 'empty',
        }
        if (xTok) h['X-Token-Auth'] = sessionToken(xTok)
        return h
    }

    let xsrf = jar.get('XSRF-TOKEN')
    if (!xsrf) throw fail('safelink session missing xsrf token retry')

    const s1 = await fetchWithJar(`${gateway}/api/session`, {
        method: 'POST', headers: apiHeaders(), body: JSON.stringify({ _token: sessionToken(xsrf) }),
    }, jar, xJar)
    await s1.response.text()
    referer = s1.url

    await sleep(opts.stepDelayMs ?? 800)
    const v = await fetchWithJar(`${gateway}/api/verify`, {
        method: 'POST', headers: apiHeaders(), body: JSON.stringify({ _a: 0 }),
    }, jar, xJar)
    const vText = await v.response.text()
    let vData
    try { vData = JSON.parse(vText) } catch { throw fail('safelink verify api returned non json', vText) }
    if (!vData.target) throw fail('safelink verify response missing target')
    referer = v.url

    let targetUrl = vData.target
    if (!/^https?:\/\//i.test(targetUrl)) targetUrl = gateway + (targetUrl.startsWith('/') ? '' : '/') + targetUrl

    const r3 = await fetchWithJar(targetUrl, { headers: { Referer: referer } }, jar, xJar)
    chain.push(r3.url)
    const r3Html = await r3.response.text()
    referer = r3.url

    const directFinal = extractDestination(r3Html)
    if (directFinal && isFinalDestination(directFinal)) {
        chain.push(directFinal)
        return { destination: directFinal, alias: sl.alias, chain }
    }

    await sleep(opts.sessionDelayMs ?? 1000)
    xsrf = jar.get('XSRF-TOKEN') || xsrf
    const s2 = await fetchWithJar(`${gateway}/api/session`, {
        method: 'POST', headers: apiHeaders(), body: JSON.stringify({ _token: sessionToken(xsrf) }),
    }, jar, xJar)
    await s2.response.text()
    referer = s2.url

    await sleep(opts.goDelayMs ?? 1500)
    const key = 500
    const size = `${(1920 + key) * 2}.${(1080 + key) * 2}`
    const go = await fetchWithJar(`${gateway}/api/go`, {
        method: 'POST', headers: apiHeaders(), body: JSON.stringify({ key, size }),
    }, jar, xJar)
    const goText = await go.response.text()

    let goData
    try { goData = JSON.parse(goText) } catch { throw fail('safelink go api returned non json', goText) }
    let readyUrl = goData.url
    if (!readyUrl) {
        const d = extractDestination(goText)
        if (d && isFinalDestination(d)) return { destination: d, alias: sl.alias, chain: [...chain, d] }
        throw fail('safelink go response missing redirect url')
    }
    if (!/^https?:\/\//i.test(readyUrl)) readyUrl = new URL(readyUrl, gateway).href
    try {
        const readyOrigin = new URL(readyUrl).origin
        const gatewayOrigin = new URL(gateway).origin
        if (/sfl\.gl/i.test(readyOrigin) && readyOrigin !== gatewayOrigin) {
            const swapped = new URL(readyUrl)
            readyUrl = `${gatewayOrigin}${swapped.pathname}${swapped.search}`
        }
    } catch { }
    referer = go.url
    chain.push(readyUrl)

    if (opts.stopAtHop) return { destination: readyUrl, alias: sl.alias, chain }

    const r6 = await fetchWithJar(readyUrl, {
        headers: {
            Referer: referer,
            'Sec-Fetch-Site': 'cross-site',
            'Sec-Fetch-Mode': 'navigate',
            'Sec-Fetch-Dest': 'document',
        },
    }, jar, xJar)
    const r6Html = await r6.response.text()

    const finalFromReady = extractDestination(r6Html)
    if (finalFromReady) {
        chain.push(finalFromReady)
        return { destination: finalFromReady, alias: sl.alias, chain }
    }
    if (isFinalDestination(readyUrl)) return { destination: readyUrl, alias: sl.alias, chain }
    throw fail('safelink ready page missing destination')
}

async function resolve(link, opts = {}) {
    const started = Date.now()
    const code = shortCode(link)
    const jar = new CookieJar()
    const first = await fetchWithJar(link, {}, jar, new HeaderJar())
    const firstHtml = await first.response.text()

    if (isChallenge(first.response, firstHtml)) {
        let challenge = true
        let notFound = false
        let lastErr = null
        const fallback = code ? [...FALLBACK_HOSTS] : []
        for (const host of fallback) {
            const candidate = `${host}/${encodeURIComponent(code)}`
            try {
                const r = await fetchWithJar(candidate, {}, jar, new HeaderJar())
                const html = await r.response.text()
                if (r.response.status === 404) { notFound = true; continue }
                if (isChallenge(r.response, html)) continue
                if (r.response.status !== 200) continue
                const sl = detectSafelink(html)
                if (!sl) continue
                challenge = false
                const res = await bypassSafelink(candidate, html, jar, opts)
                if (!res) throw fail('safelink form not found page changed')
                return {
                    original_url: link,
                    alias: res.alias || code,
                    destination_url: res.destination,
                    destination_host: hostOf(res.destination) || '',
                    redirect_chain: [link, ...res.chain],
                    elapsedMs: Date.now() - started,
                    watermark: WM,
                    source: SRC,
                }
            } catch (e) {
                lastErr = e
            }
        }
        if (lastErr) throw lastErr
        if (notFound && challenge) throw fail('sfl.gl link not found or already removed')
        if (challenge) throw fail('cloudflare challenge on sfl.gl and fallback hosts')
    }

    if (first.response.status === 404) throw fail('sfl.gl link not found or already removed')
    if (first.response.status >= 400 && first.response.status !== 403) {
        throw fail(`sfl.gl returned http ${first.response.status}`)
    }
    if (first.response.status !== 200) throw fail(`sfl.gl returned http ${first.response.status}`)

    const res = await bypassSafelink(link, firstHtml, jar, opts)
    if (!res) throw fail('safelink form not found page changed')
    return {
        original_url: link,
        alias: res.alias || code,
        destination_url: res.destination,
        destination_host: hostOf(res.destination) || '',
        redirect_chain: res.chain,
        elapsedMs: Date.now() - started,
        watermark: WM,
        source: SRC,
    }
}

async function resolveRetry(link, opts = {}) {
    let lastErr
    for (let round = 0; round < 3; round++) {
        try {
            return await resolve(link, opts)
        } catch (e) {
            lastErr = e
            if (/fetch failed|network|timeout|ECONN|ETIMEDOUT|EAI_AGAIN/i.test(String(e && e.message)) && round < 2) {
                await sleep(300 * (round + 1))
                continue
            }
            throw e
        }
    }
    throw lastErr
}

function help() {
    const t = readFileSync(process.argv[1], 'utf8')
    const m = t.match(/Usage:\n([\s\S]*?)\n\*\//)
    console.log(m ? m[1].replace(/^ {2}/gm, '') : 'node sflGl.mjs <url|alias> [hop]')
}

async function main() {
    const argv = process.argv.slice(2)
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
        const link = toUrl(raw)
        if (!link) {
            failed++
            out.push({
                status: 'error',
                original_url: String(raw),
                error: 'input must be full url or sfl.gl alias 4-12 chars',
                watermark: WM,
                source: SRC,
            })
            continue
        }
        try {
            const r = await resolveRetry(link, { stopAtHop: flags.hop })
            out.push({ status: 'success', ...r })
        } catch (e) {
            failed++
            out.push({
                status: 'error',
                original_url: link,
                error: (e && e.message) || 'unknown error',
                ...(e && e.detail ? { detail: String(e.detail).slice(0, 200) } : {}),
                watermark: WM,
                source: SRC,
            })
        }
    }
    console.log(out.length === 1 ? JSON.stringify(out[0], null, 2) : JSON.stringify(out, null, 2))
    process.exitCode = failed ? 1 : 0
}

main().catch((e) => {
    console.log(JSON.stringify({
        status: 'error',
        error: (e && e.message) || 'unknown error',
        ...(e && e.detail ? { detail: String(e.detail).slice(0, 200) } : {}),
        watermark: WM,
        source: SRC,
    }, null, 2))
    process.exit(1)
})
