import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { htmlToReadableText, isBlockedWebHost, parseBingResults, parseDuckDuckGoResults, webFetch, webSearch } from '../web_tools.mjs'

describe('web_tools.mjs SSRF guard, Bing/Wiki search, and HTML readable fetch', () => {
  it('blocks loopback, private IPv4/IPv6, and .local hosts while allowing public hosts', () => {
    assert.equal(isBlockedWebHost('localhost'), true)
    assert.equal(isBlockedWebHost('127.0.0.1'), true)
    assert.equal(isBlockedWebHost('10.0.0.1'), true)
    assert.equal(isBlockedWebHost('172.16.0.1'), true)
    assert.equal(isBlockedWebHost('192.168.1.10'), true)
    assert.equal(isBlockedWebHost('169.254.169.254'), true)
    assert.equal(isBlockedWebHost('::1'), true)
    assert.equal(isBlockedWebHost('[::ffff:127.0.0.1]'), true)
    assert.equal(isBlockedWebHost('internal.local'), true)

    assert.equal(isBlockedWebHost('example.com'), false)
    assert.equal(isBlockedWebHost('nodejs.org'), false)
  })

  it('parses Bing search results, filters ad links, and falls back to Wikipedia', async () => {
    const sampleHtml = `
      <ul>
        <li class="b_algo"><h2><a href="https://www.bing.com/aclick?u=ad">Ad</a></h2><p>Ad text</p></li>
        <li class="b_algo"><h2><a href="https://nodejs.org/en">Node.js &amp; Docs</a></h2><div class="b_caption"><p>Run &quot;JS&quot; everywhere.</p></div></li>
      </ul>
    `
    const parsed = parseBingResults(sampleHtml, 5)
    assert.equal(parsed.length, 1)
    assert.equal(parsed[0].title, 'Node.js & Docs')
    assert.equal(parsed[0].url, 'https://nodejs.org/en')
    assert.equal(parsed[0].snippet, 'Run "JS" everywhere.')

    const resBing = await webSearch({
      query: 'Node.js',
      fetchFn: async () => ({ ok: true, status: 200, text: async () => sampleHtml }),
    })
    assert.equal(resBing.source, 'bing')
    assert.equal(resBing.results.length, 1)

    // Fallback to Wikipedia when Bing returns empty
    let call = 0
    const resWiki = await webSearch({
      query: 'TypeScript',
      fetchFn: async () => {
        call++
        if (call === 1) return { ok: true, status: 200, text: async () => '<html>no results</html>' }
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify(['TypeScript', ['TypeScript'], ['Typed JS'], ['https://en.wikipedia.org/wiki/TypeScript']]),
        }
      },
    })
    assert.equal(resWiki.source, 'wikipedia')
    assert.equal(resWiki.results[0].url, 'https://en.wikipedia.org/wiki/TypeScript')
    // Unwraps Bing ck/a base64 tracking links and multi-class b_algo items
    const encodedTarget = Buffer.from('https://react.dev/reference/react', 'utf8').toString('base64url')
    const bingCkHtml = `<li class="b_algo b_vtl_deeplinks"><h2><a href="https://www.bing.com/ck/a?!&amp;&amp;p=1&amp;u=a1${encodedTarget}">React Docs</a></h2><p>Official reference</p></li>`
    const unwrappedBing = parseBingResults(bingCkHtml, 5)
    assert.equal(unwrappedBing.length, 1)
    assert.equal(unwrappedBing[0].url, 'https://react.dev/reference/react')

    // Falls back to DuckDuckGo HTML and unwraps /l/?uddg= redirect links
    const ddgHtml = `
      <div class="result">
        <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=${encodeURIComponent('https://vitest.dev/guide/')}&rut=123">Vitest Guide</a>
        <a class="result__snippet" href="#">Next generation testing framework</a>
      </div>
    `
    const parsedDdg = parseDuckDuckGoResults(ddgHtml, 5)
    assert.equal(parsedDdg.length, 1)
    assert.equal(parsedDdg[0].url, 'https://vitest.dev/guide/')
    assert.equal(parsedDdg[0].snippet, 'Next generation testing framework')

    const resDdg = await webSearch({
      query: 'Vitest',
      fetchFn: async (url, options) => {
        assert.equal(options.redirect, 'manual')
        assert.match(options.headers['accept-language'], /^zh-CN/)
        if (url.includes('bing.com')) return { ok: false, status: 429, text: async () => '' }
        return { ok: true, status: 200, text: async () => ddgHtml }
      },
    })
    assert.equal(resDdg.source, 'duckduckgo')
    assert.equal(resDdg.results[0].url, 'https://vitest.dev/guide/')
  })

  it('rejects blocked Bing redirect targets after decoding', () => {
    const wrapped = target => `https://www.bing.com/ck/a?u=a1${Buffer.from(target).toString('base64url')}`
    const html = ['http://localhost/', 'https://example.org/path'].map((url, i) =>
      `<li class="b_algo"><h2><a href="${wrapped(url)}">Result ${i}</a></h2></li>`).join('')
    assert.deepEqual(parseBingResults(html).map(r => r.url), ['https://example.org/path'])
  })

  it('does not attach another DuckDuckGo result’s snippet to a result without one', () => {
    const html = `<div class="result"><a class="result__a" href="https://example.org/a">A</a></div>
      <div class="result"><a class="result__a" href="https://example.org/b">B</a>
      <a class="result__snippet">B description</a></div>`
    assert.deepEqual(parseDuckDuckGoResults(html).map(r => r.snippet), ['', 'B description'])
  })

  it('uses fresh timeout budgets when falling back from a slow search source', async () => {
    const signals = []
    const result = await webSearch({
      query: 'TypeScript', timeoutMs: 150,
      fetchFn: async (url, { signal, redirect }) => {
        assert.equal(redirect, 'manual')
        assert.ok(!signal.aborted)
        signals.push(signal)
        if (signals.length < 3) {
          const keepEventLoopAlive = setTimeout(() => {}, 500)
          try {
            await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
          } finally {
            clearTimeout(keepEventLoopAlive)
          }
        }
        assert.equal(new URL(url).hostname, 'en.wikipedia.org')
        return { ok: true, text: async () => JSON.stringify(['', ['TypeScript'], [''], ['https://en.wikipedia.org/wiki/TypeScript']]) }
      },
    })
    assert.equal(result.source, 'wikipedia')
    assert.equal(new Set(signals).size, 3)
    assert.deepEqual(signals.map(signal => signal.aborted), [true, true, false])
  })

  it('converts HTML to readable text and rejects internal/redirected SSRF targets', async () => {
    await assert.rejects(webFetch({ url: 'http://127.0.0.1:8317/v1/models' }), /安全策略拦截/)
    await assert.rejects(webFetch({ url: 'file:///C:/Windows/win.ini' }), /仅支持 http\/https/)
    await assert.rejects(webFetch({
      url: 'https://public.example.com/redir',
      fetchFn: async () => ({
        ok: true,
        status: 200,
        url: 'http://169.254.169.254/latest/meta-data',
        headers: { get: () => 'text/plain' },
        text: async () => 'secret',
      }),
    }), /安全策略拦截/)

    const readable = htmlToReadableText('<html><head><style>.x{}</style><script>alert(1)</script></head><body><h1>Title</h1><p>Hello &amp; World</p></body></html>')
    assert.equal(readable, 'Title\n\nHello & World')

    const fetched = await webFetch({
      url: 'https://example.com/doc',
      fetchFn: async () => ({
        ok: true,
        status: 200,
        url: 'https://example.com/doc',
        headers: { get: () => 'text/html; charset=utf-8' },
        text: async () => '<html><body><p>Doc body</p></body></html>',
      }),
    })
    assert.equal(fetched.ok, true)
    assert.equal(fetched.text, 'Doc body')

    // Blocks 302 redirect to localhost BEFORE issuing a second fetch
    let redirectCalls = 0
    await assert.rejects(webFetch({
      url: 'https://public.example.com/start',
      fetchFn: async () => {
        redirectCalls++
        return {
          ok: false,
          status: 302,
          headers: { get: k => (k.toLowerCase() === 'location' ? 'http://127.0.0.1:8080/admin' : null) },
          text: async () => '',
        }
      },
    }), /安全策略拦截/)
    assert.equal(redirectCalls, 1)

    // Caps streaming response bodies at 2MB
    const bigChunk = new Uint8Array(1024 * 1024 + 512).fill(65)
    let reads = 0
    let canceled = false
    const capped = await webFetch({
      url: 'https://example.com/big.txt',
      maxChars: 40_000,
      fetchFn: async () => ({
        ok: true,
        status: 200,
        url: 'https://example.com/big.txt',
        headers: { get: () => 'text/plain' },
        body: {
          getReader: () => ({
            async read() {
              if (reads++ < 3) return { done: false, value: bigChunk }
              return { done: true }
            },
            async cancel() { canceled = true },
            releaseLock() {},
          }),
        },
      }),
    })
    assert.equal(canceled, true)
    assert.equal(capped.truncated, true)
  })
})
