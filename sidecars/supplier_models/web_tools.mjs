import { lookup } from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import tls from 'node:tls'

const MAX_WEB_FETCH_BYTES = 2 * 1024 * 1024

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

const HTML_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  reg: '®',
  copy: '©',
  trade: '™',
  mdash: '—',
  ndash: '–',
  hellip: '…',
  middot: '·',
}

export function decodeHtmlEntities(text) {
  return String(text || '').replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (full, entity) => {
    const lower = entity.toLowerCase()
    if (lower in HTML_ENTITIES) return HTML_ENTITIES[lower]
    if (lower.startsWith('#x')) {
      const code = Number.parseInt(lower.slice(2), 16)
      return Number.isFinite(code) ? String.fromCodePoint(code) : full
    }
    if (lower.startsWith('#')) {
      const code = Number.parseInt(lower.slice(1), 10)
      return Number.isFinite(code) ? String.fromCodePoint(code) : full
    }
    return full
  })
}

export function isBlockedWebHost(hostname) {
  const h = String(hostname || '').replace(/^\[|\]$/g, '').trim().toLowerCase()
  if (!h) return true
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal')) return true
  if (h === '::1' || h === '::' || h.startsWith('fe80:') || h.startsWith('fc00:') || h.startsWith('fd00:')) return true
  if (h.startsWith('::ffff:')) {
    return isBlockedWebHost(h.slice(7))
  }
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])]
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true
  }
  return false
}

function getProxyUrl() {
  return process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || ''
}

function requestViaHttpProxy(targetUrl, options = {}, proxyUrl, redirectLeft = 3) {
  return new Promise((resolve, reject) => {
    const target = new URL(targetUrl)
    const proxy = new URL(proxyUrl)
    const headers = { ...(options.headers || {}), 'accept-encoding': 'identity' }
    const signal = options.signal
    let settled = false
    let proxyReq = null
    let targetReq = null

    const finish = (err, val) => {
      if (settled) return
      settled = true
      signal?.removeEventListener('abort', onAbort)
      if (err) reject(err)
      else resolve(val)
    }
    const onAbort = () => {
      try { proxyReq?.destroy() } catch {}
      try { targetReq?.destroy() } catch {}
      finish(new Error('Request aborted or timed out'))
    }
    if (signal?.aborted) { onAbort(); return }
    signal?.addEventListener('abort', onAbort, { once: true })

    const handleResponse = res => {
      if (options.redirect !== 'manual' && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectLeft > 0) {
        res.resume()
        const nextUrl = new URL(res.headers.location, targetUrl).href
        const nextParsed = new URL(nextUrl)
        if (!['http:', 'https:'].includes(nextParsed.protocol) || isBlockedWebHost(nextParsed.hostname)) {
          finish(new Error(`Redirect to blocked URL: ${nextUrl}`))
          return
        }
        requestViaHttpProxy(nextUrl, options, proxyUrl, redirectLeft - 1).then(v => finish(null, v), e => finish(e))
        return
      }
      const chunks = []
      let total = 0
      res.on('data', c => {
        if (total < 2 * 1024 * 1024) { chunks.push(c); total += c.length }
      })
      res.on('end', () => {
        const textBody = Buffer.concat(chunks).toString('utf8')
        finish(null, {
          ok: res.statusCode >= 200 && res.statusCode < 300,
          status: res.statusCode,
          url: targetUrl,
          headers: { get: k => res.headers[String(k).toLowerCase()] || null },
          text: async () => textBody,
        })
      })
      res.on('error', e => finish(e))
    }

    if (target.protocol === 'http:') {
      proxyReq = http.request({
        hostname: proxy.hostname,
        port: Number(proxy.port) || 80,
        method: options.method || 'GET',
        path: targetUrl,
        headers: { ...headers, host: target.host },
      }, handleResponse)
      proxyReq.on('error', e => finish(e))
      proxyReq.end()
      return
    }

    const targetPort = Number(target.port) || 443
    proxyReq = http.request({
      hostname: proxy.hostname,
      port: Number(proxy.port) || 80,
      method: 'CONNECT',
      path: `${target.hostname}:${targetPort}`,
      headers: { host: `${target.hostname}:${targetPort}` },
    })
    proxyReq.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy()
        finish(new Error(`Proxy CONNECT failed: HTTP ${res.statusCode}`))
        return
      }
      targetReq = https.request({
        hostname: target.hostname,
        port: targetPort,
        path: target.pathname + target.search,
        method: options.method || 'GET',
        headers: { ...headers, host: target.host },
        createConnection: () => tls.connect({ socket, servername: target.hostname }),
      }, handleResponse)
      targetReq.on('error', e => finish(e))
      targetReq.end()
    })
    proxyReq.on('error', e => finish(e))
    proxyReq.end()
  })
}

async function assertPublicDns(hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').trim()
  if (!host || isIP(host)) return
  let records
  try {
    records = await lookup(host, { all: true })
  } catch {
    return
  }
  for (const rec of records || []) {
    if (rec?.address && isBlockedWebHost(rec.address)) {
      throw new Error(`安全策略拦截：域名 ${host} 解析到内网或本地地址 (${rec.address})`)
    }
  }
}

export async function proxyAwareFetch(url, options = {}) {
  const parsed = new URL(url)
  if (isBlockedWebHost(parsed.hostname)) {
    throw new Error(`安全策略拦截：禁止抓取内网或本地回环地址 (${parsed.hostname})`)
  }
  const proxyUrl = getProxyUrl()
  if (proxyUrl && process.env.NODE_USE_ENV_PROXY !== '1') {
    return requestViaHttpProxy(url, options, proxyUrl)
  }
  await assertPublicDns(parsed.hostname)
  return fetch(url, options)
}

function stripTags(html) {
  return decodeHtmlEntities(String(html || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim())
}

export function htmlToReadableText(html) {
  let out = String(html || '')
  out = out.replace(/<(script|style|noscript|svg|template)\b[\s\S]*?<\/\1>/gi, ' ')
  out = out.replace(/<!--[\s\S]*?-->/g, ' ')
  out = out.replace(/<\/?(?:p|div|section|article|header|footer|aside|main|nav|br|hr|li|tr|h[1-6]|pre|blockquote)\b[^>]*>/gi, '\n')
  out = out.replace(/<[^>]+>/g, ' ')
  out = decodeHtmlEntities(out)
  out = out.replace(/[ \t\r\f\v]+/g, ' ')
  out = out.replace(/\n[ \t]+/g, '\n').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n')
  return out.trim()
}

function isPublicResultUrl(value) {
  try {
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !isBlockedWebHost(url.hostname)
  } catch { return false }
}

function unwrapBingUrl(rawUrl) {
  try {
    const u = new URL(rawUrl)
    if (u.hostname === 'www.bing.com' && u.pathname.startsWith('/ck/a')) {
      const encoded = u.searchParams.get('u') || ''
      if (encoded.startsWith('a1') && encoded.length > 2) {
        const b64 = encoded.slice(2).replace(/-/g, '+').replace(/_/g, '/')
        const pad = b64 + '='.repeat((4 - (b64.length % 4)) % 4)
        const decoded = Buffer.from(pad, 'base64').toString('utf8')
        if (/^https?:\/\//i.test(decoded)) return decoded
      }
    }
  } catch {}
  return rawUrl
}

function unwrapDuckDuckGoUrl(rawHref) {
  let href = decodeHtmlEntities(rawHref).trim()
  if (href.startsWith('//')) href = `https:${href}`
  else if (href.startsWith('/l/?')) href = `https://duckduckgo.com${href}`
  try {
    const u = new URL(href)
    if (['duckduckgo.com', 'html.duckduckgo.com'].includes(u.hostname) && u.pathname === '/l/') {
      const target = u.searchParams.get('uddg') || ''
      if (/^https?:\/\//i.test(target) && !/duckduckgo\.com\/y\.js/i.test(target)) return target
      return ''
    }
    if (/duckduckgo\.com\/y\.js/i.test(href)) return ''
  } catch {}
  return /^https?:\/\//i.test(href) ? href : ''
}

export function parseBingResults(html, maxResults = 6) {
  const blocks = [...String(html || '').matchAll(/<li\b[^>]*\bclass=["'][^"']*\bb_algo\b[^"']*["'][^>]*>([\s\S]*?)<\/li>/gi)]
  const results = []
  for (const b of blocks) {
    if (results.length >= maxResults) break
    const a = b[1].match(/<h2[^>]*>[\s\S]*?<a[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i)
    if (!a) continue
    const rawUrl = decodeHtmlEntities(a[1])
    if (!isPublicResultUrl(rawUrl) || /bing\.com\/aclick/i.test(rawUrl)) continue
    const url = unwrapBingUrl(rawUrl)
    if (!isPublicResultUrl(url)) continue
    const title = stripTags(a[2])
    const snMatch = b[1].match(/<div class="b_caption"[^>]*>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/i)
      || b[1].match(/<p[^>]*>([\s\S]*?)<\/p>/i)
    const snippet = stripTags(snMatch?.[1] || '').slice(0, 320)
    if (title && url) results.push({ title, url, snippet })
  }
  return results
}

export function parseDuckDuckGoResults(html, maxResults = 6) {
  const text = String(html || '')
  const links = [
    ...text.matchAll(/<a\b[^>]*class=["'][^"']*result__a[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi),
  ]
  const results = []
  for (let i = 0; i < links.length && results.length < maxResults; i++) {
    const url = unwrapDuckDuckGoUrl(links[i][1])
    if (!isPublicResultUrl(url)) continue
    const title = stripTags(links[i][2])
    const afterLink = links[i].index + links[i][0].length
    const beforeNextLink = links[i + 1]?.index ?? text.length
    const snippetMatch = text.slice(afterLink, beforeNextLink)
      .match(/<(?:a|div|span)\b[^>]*class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div|span)>/i)
    const snippet = stripTags(snippetMatch?.[1] || '').slice(0, 320)
    if (title && url) results.push({ title, url, snippet })
  }
  return results
}

export async function webSearch({ query, maxResults = 6, timeoutMs = 12_000, fetchFn = proxyAwareFetch } = {}) {
  const q = String(query || '').trim()
  if (!q) throw new Error('query 不能为空')
  const limit = Math.max(1, Math.min(10, Math.floor(Number(maxResults) || 6)))
  const headers = {
    'user-agent': DEFAULT_UA,
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
  }
  const deadline = performance.now() + timeoutMs
  const signalFor = remainingSources => AbortSignal.timeout(
    Math.max(0, Math.floor((deadline - performance.now()) / remainingSources)),
  )

  const errors = []
  try {
    const bingUrl = `https://www.bing.com/search?q=${encodeURIComponent(q)}&mkt=zh-CN`
    const res = await fetchFn(bingUrl, { headers, signal: signalFor(3), redirect: 'manual' })
    if (res.ok) {
      const html = await res.text()
      const results = parseBingResults(html, limit)
      if (results.length) return { ok: true, query: q, source: 'bing', results }
      errors.push('bing: 无结果')
    } else {
      errors.push(`bing: HTTP ${res.status}`)
    }
  } catch (err) {
    errors.push(`bing: ${err?.message || String(err)}`)
  }

  try {
    const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`
    const res = await fetchFn(ddgUrl, { headers, signal: signalFor(2), redirect: 'manual' })
    if (res.ok) {
      const html = await res.text()
      const results = parseDuckDuckGoResults(html, limit)
      if (results.length) return { ok: true, query: q, source: 'duckduckgo', results }
      errors.push('duckduckgo: 无结果')
    } else {
      errors.push(`duckduckgo: HTTP ${res.status}`)
    }
  } catch (err) {
    errors.push(`duckduckgo: ${err?.message || String(err)}`)
  }

  try {
    const wikiUrl = `https://en.wikipedia.org/w/api.php?action=opensearch&search=${encodeURIComponent(q)}&limit=${limit}&format=json`
    const res = await fetchFn(wikiUrl, { headers, signal: signalFor(1), redirect: 'manual' })
    if (res.ok) {
      const arr = JSON.parse(await res.text())
      const titles = Array.isArray(arr?.[1]) ? arr[1] : []
      const descs = Array.isArray(arr?.[2]) ? arr[2] : []
      const urls = Array.isArray(arr?.[3]) ? arr[3] : []
      const results = titles.map((title, i) => ({
        title: String(title || ''),
        url: String(urls[i] || ''),
        snippet: String(descs[i] || ''),
      })).filter(r => isPublicResultUrl(r.url))
      if (results.length) return { ok: true, query: q, source: 'wikipedia', results }
      errors.push('wikipedia: 无结果')
    } else {
      errors.push(`wikipedia: HTTP ${res.status}`)
    }
  } catch (err) {
    errors.push(`wikipedia: ${err?.message || String(err)}`)
  }

  throw new Error(`联网搜索未获取到结果 (${errors.join('; ')})`)
}

async function readTextLimited(res, maxBytes = MAX_WEB_FETCH_BYTES) {
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    const parts = []
    let total = 0
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        const bytes = value instanceof Uint8Array ? value : new Uint8Array(value)
        const remaining = maxBytes - total
        if (remaining <= 0) {
          await reader.cancel().catch(() => {})
          break
        }
        if (bytes.byteLength > remaining) {
          parts.push(decoder.decode(bytes.subarray(0, remaining), { stream: true }))
          total += remaining
          await reader.cancel().catch(() => {})
          break
        }
        parts.push(decoder.decode(bytes, { stream: true }))
        total += bytes.byteLength
      }
      parts.push(decoder.decode())
      return parts.join('')
    } finally {
      try { reader.releaseLock() } catch {}
    }
  }
  const text = await res.text()
  return text.length > maxBytes ? text.slice(0, maxBytes) : text
}

export async function webFetch({ url, maxChars = 16_000, timeoutMs = 15_000, fetchFn = proxyAwareFetch } = {}) {
  const rawUrl = String(url || '').trim()
  if (!rawUrl) throw new Error('url 不能为空')
  let current
  try {
    current = new URL(rawUrl)
  } catch {
    throw new Error(`无效 URL: ${rawUrl}`)
  }
  if (!['http:', 'https:'].includes(current.protocol)) {
    throw new Error(`仅支持 http/https 协议: ${current.protocol}`)
  }
  if (isBlockedWebHost(current.hostname)) {
    throw new Error(`安全策略拦截：禁止抓取内网或本地回环地址 (${current.hostname})`)
  }
  const limit = Math.max(500, Math.min(40_000, Math.floor(Number(maxChars) || 16_000)))
  const signal = AbortSignal.timeout(timeoutMs)
  const reqHeaders = {
    'user-agent': DEFAULT_UA,
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
    accept: 'text/html,application/json,text/plain,*/*;q=0.8',
  }
  let res
  for (let hop = 0; hop <= 5; hop++) {
    res = await fetchFn(current.href, {
      headers: reqHeaders,
      redirect: 'manual',
      signal,
    })
    if (res.status >= 300 && res.status < 400) {
      const location = res.headers?.get?.('location')
      if (location) {
        if (hop === 5) throw new Error('重定向次数过多')
        const nextUrl = new URL(location, current.href)
        if (!['http:', 'https:'].includes(nextUrl.protocol) || isBlockedWebHost(nextUrl.hostname)) {
          await res.body?.cancel?.().catch(() => {})
          throw new Error(`安全策略拦截：重定向到内网或本地地址 (${nextUrl.hostname})`)
        }
        await res.body?.cancel?.().catch(() => {})
        current = nextUrl
        continue
      }
    }
    break
  }
  const finalUrl = res.url || current.href
  if (res.url) {
    try {
      const finalHost = new URL(res.url).hostname
      if (isBlockedWebHost(finalHost)) {
        throw new Error(`安全策略拦截：重定向到内网或本地地址 (${finalHost})`)
      }
    } catch (e) {
      if (String(e?.message || '').includes('安全策略拦截')) throw e
    }
  }
  const contentType = (res.headers.get('content-type') || '').toLowerCase()
  const rawText = await readTextLimited(res, MAX_WEB_FETCH_BYTES)
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${rawText.slice(0, 300)}`)
  }
  let text = rawText
  if (contentType.includes('html')) {
    text = htmlToReadableText(rawText)
  } else if (contentType.includes('json')) {
    try { text = JSON.stringify(JSON.parse(rawText), null, 2) } catch {}
  }
  const truncated = text.length > limit
  return {
    ok: true,
    url: finalUrl,
    status: res.status,
    contentType,
    truncated,
    text: truncated ? `${text.slice(0, limit)}\n\n... [truncated at ${limit} chars]` : text,
  }
}
