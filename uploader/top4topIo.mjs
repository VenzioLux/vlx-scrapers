#!/usr/bin/env node
/*
Base    : https://top4top.io
Author  : VenzioLûx
Saluran : https://whatsapp.com/channel/0029VarG5MaGE56eduecoC0N
Features:
- Upload image/file to top4top.io and get shareable links
- Auto-fetch sid token and cookie from the Kleeja upload form
- Returns download link, image preview, delete link, and file info
- Zero dependency, Node >= 18 (global fetch/Buffer/FormData)
- Watermark: VenzioLûx — Vloûte Cataclysm

Usage:
  node top4topIo.mjs <file-path>        -> upload file and output JSON
  node top4topIo.mjs <file-path> link   -> print only download link
*/

import { fileURLToPath } from 'node:url'
import { basename, extname, resolve } from 'node:path'
import fs from 'node:fs'

const WM = 'VenzioLûx — Vloûte Cataclysm'
const SRC = 'top4topIo'
const BASE = 'https://top4top.io'
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const RETRY_DELAYS = [300, 700, 1200, 1800]
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// top4top.io balas 500 acak dari origin (~30-50%), bukan limit IP; retry aman.
async function fetchRetry(url, opts) {
    for (let i = 0; i <= RETRY_DELAYS.length; i++) {
        try {
            const res = await fetch(url, opts)
            if ((res.status >= 500 || res.status === 429) && i < RETRY_DELAYS.length) {
                await res.body?.cancel().catch(() => {})
                await sleep(RETRY_DELAYS[i])
                continue
            }
            return res
        } catch (e) {
            if (i >= RETRY_DELAYS.length) throw e
            await sleep(RETRY_DELAYS[i])
        }
    }
}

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

    let pageRes
    try {
        pageRes = await fetchRetry(`${BASE}/`, {
            headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml' },
            redirect: 'follow',
        })
    } catch (e) {
        throw mkFail('network', 'top4top upload page unreachable', e.message)
    }
    if (!pageRes.ok) throw httpFail(pageRes.status, 'upload page')
    const html = await pageRes.text()

    const sid = html.match(/name=["']sid["'][^>]*value=["']([^"']+)["']/i)?.[1]
    if (!sid) throw mkFail('parse_changed', 'top4top upload form sid token not found')

    const setCookie = pageRes.headers.get('set-cookie') || ''
    const cookieSid = setCookie.match(/(?:^|,\s*)sid=([^;,\s]+)/)?.[1] || sid

    const formData = new FormData()
    formData.append('sid', sid)
    formData.append('submitr', '[ رفع الملفات ]')
    formData.append('file_1_', new Blob([fileBuffer]), fileName)

    let uploadRes
    try {
        uploadRes = await fetchRetry(`${BASE}/index.php`, {
            method: 'POST',
            headers: {
                'user-agent': UA,
                origin: BASE,
                referer: `${BASE}/`,
                cookie: `sid=${cookieSid}`,
            },
            body: formData,
            redirect: 'follow',
        })
    } catch (e) {
        throw mkFail('network', 'top4top upload request failed', e.message)
    }
    if (!uploadRes.ok) throw httpFail(uploadRes.status, 'upload')
    const result = await uploadRes.text()

    const errBlock = result.match(/<ul class="index_err">([\s\S]*?)<\/ul>/i)
    if (errBlock) {
        const raw = errBlock[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()
        if (/الامتداد|امتداد/.test(raw)) {
            const ext = raw.match(/"([^"]+)"/)?.[1] || extname(fileName).slice(1)
            throw mkFail('bad_input', `file extension "${ext}" not allowed by top4top`, raw)
        }
        if (/الحجم|كبير|ضخم/.test(raw)) {
            throw mkFail('bad_input', 'file exceeds top4top upload size limit', raw)
        }
        throw mkFail('bad_input', 'top4top rejected upload check file type or size', raw)
    }

    const urls = [...result.matchAll(/value="(https?:\/\/[^"]+)"/g)].map((m) => m[1])
    const downloadLink = urls.find((u) => !/\/del[0-9a-f]+\.html/i.test(u))
    if (!downloadLink) {
        throw mkFail('parse_changed', 'top4top direct link missing from upload response', `http ${uploadRes.status}`)
    }
    const deleteLink = urls.find((u) => /\/del[0-9a-f]+\.html/i.test(u))
    const previewLink = result.match(/\[img\](https?:\/\/[^"'\[\]]+)/)?.[1]

    return {
        status: 'success',
        filename: fileName,
        size: stats.size,
        ...(previewLink ? { previewLink } : {}),
        downloadLink,
        filePage: downloadLink,
        ...(deleteLink ? { deleteLink } : {}),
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
