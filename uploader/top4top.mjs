#!/usr/bin/env node
/*
Base    : https://top4top.me
Author  : VenzioLûx
Saluran : https://whatsapp.com/channel/0029VarG5MaGE56eduecoC0N
Features:
- Upload files to top4top.me and get direct shareable links
- Auto-fetch CSRF token and cookies
- Returns download link (file page), preview link, and file info
- Zero dependency, Node >= 18 (global fetch/Buffer/FormData)
- Watermark: VenzioLûx — Vloûte Cataclysm

Usage:
  node top4top.mjs <file-path>        -> upload file and output JSON with links
  node top4top.mjs <file-path> link   -> print only download link
*/

import { fileURLToPath } from 'node:url'
import { basename, extname, resolve } from 'node:path'
import fs from 'node:fs'

const WM = 'VenzioLûx — Vloûte Cataclysm'
const SRC = 'top4top'
const BASE = 'https://top4top.me'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const KIND_MSG = {
    bad_input: 'invalid usage expected <file-path> [link]',
    not_found: 'top4top item not found or already deleted',
    ip_blocked: 'top4top blocked this ip or rate limited retry later',
    service_down: 'top4top origin returned server error retry later',
    network: 'top4top fetch failed check connection dns reset',
    parse_changed: 'top4top response changed parser needs update',
    expired: 'top4top session expired retry upload',
    redirect: 'top4top redirected unexpectedly check base url',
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
    if (/\b(403|429|forbidden|rate limit|too many requests|captcha|blocked)\b/.test(m)) return 'ip_blocked'
    if (/\b(400|bad request|invalid usage|unknown action)\b/.test(m)) return 'bad_input'
    if (/\b(404|not found)\b/.test(m)) return 'not_found'
    if (/\b(52[0-9]|503|service unavailable|bad gateway|gateway timeout)\b/.test(m)) return 'service_down'
    if (/\b(redirect|moved permanently|moved temporarily|301|302|307|308)\b/.test(m)) return 'redirect'
    if (/\b(ENOTFOUND|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|network|fetch failed|timeout)\b/.test(m)) return 'network'
    if (/\b(json|parse|unexpected token|structure|selector)\b/.test(m)) return 'parse_changed'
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

const httpFail = (status, step) => {
    if (status === 403 || status === 429) return mkFail('ip_blocked', `top4top ${step} blocked http ${status}`, `http ${status}`)
    if (status >= 500) return mkFail('service_down', `top4top ${step} origin error http ${status}`, `http ${status}`)
    return mkFail('unknown', `top4top ${step} failed http ${status}`, `http ${status}`)
}

function parseCsrf(html) {
    const m = html.match(/name=["']csrf-token["'] content=["']([^"']+)["']/i)
    return m ? m[1] : null
}

export async function uploadFile(filePath) {
    if (!filePath || typeof filePath !== 'string') {
        throw mkFail('bad_input', 'file path required')
    }
    const absPath = resolve(filePath)
    let stats
    try {
        stats = fs.statSync(absPath)
    } catch {
        throw mkFail('bad_input', `file not found ${filePath}`)
    }
    if (!stats.isFile()) {
        throw mkFail('bad_input', `not a regular file ${filePath}`)
    }
    const fileName = basename(absPath)
    const fileBuffer = fs.readFileSync(absPath)
    const pageUrl = `${BASE}/en`

    let pageRes
    try {
        pageRes = await fetch(pageUrl, {
            headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml' },
            redirect: 'follow',
        })
    } catch (e) {
        throw mkFail('network', 'top4top upload page unreachable', e.message)
    }
    if (!pageRes.ok) throw httpFail(pageRes.status, 'upload page')
    const html = await pageRes.text()

    const csrf = parseCsrf(html)
    if (!csrf) throw mkFail('parse_changed', 'top4top csrf token not found')

    const cookies = pageRes.headers.getSetCookie?.() || []
    const cookieHeader = cookies.map((c) => c.split(';')[0]).join('; ')

    const formData = new FormData()
    formData.append('file', new Blob([fileBuffer]), fileName)
    formData.append('upload_auto_delete', '0')

    let uploadRes
    try {
        uploadRes = await fetch(`${BASE}/upload`, {
            method: 'POST',
            headers: {
                'user-agent': UA,
                referer: pageUrl,
                'x-csrf-token': csrf,
                accept: 'application/json',
                'x-requested-with': 'XMLHttpRequest',
                ...(cookieHeader ? { cookie: cookieHeader } : {}),
            },
            body: formData,
            redirect: 'follow',
        })
    } catch (e) {
        throw mkFail('network', 'top4top upload request failed', e.message)
    }
    if (!uploadRes.ok) throw httpFail(uploadRes.status, 'upload')

    let result
    try {
        result = await uploadRes.json()
    } catch (e) {
        throw mkFail('parse_changed', 'top4top upload response not json', e.message)
    }
    if (result.type !== 'success') {
        const raw = String(result.msg || 'upload rejected')
        const ext = extname(fileName).slice(1)
        if (/لا يمكنك رفع|هذا النوع/.test(raw)) {
            throw mkFail('bad_input', `file extension "${ext}" not allowed by top4top.me`, raw)
        }
        if (/الحجم|كبير|ضخم/.test(raw)) {
            throw mkFail('bad_input', 'file exceeds top4top upload size limit', raw)
        }
        throw mkFail('bad_input', 'top4top rejected upload check file type or size', raw)
    }
    if (!result.download_link) {
        throw mkFail('parse_changed', 'top4top download link missing from upload response')
    }

    return {
        status: 'success',
        filename: fileName,
        size: stats.size,
        ...(result.preview_link ? { previewLink: result.preview_link } : {}),
        downloadLink: result.download_link,
        filePage: result.download_link,
        watermark: WM,
        source: SRC,
    }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const [filePath, action] = process.argv.slice(2)
    if (!filePath) failOut(mkFail('bad_input', 'invalid usage expected <file-path> [link]'))
    if (action && action !== 'link') failOut(mkFail('bad_input', `unknown action ${action} expected link`))
    uploadFile(filePath).then((res) => {
        if (action === 'link') console.log(res.downloadLink)
        else console.log(JSON.stringify(res, null, 2))
    }).catch(failOut)
}
