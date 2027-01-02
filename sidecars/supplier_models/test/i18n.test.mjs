import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createContext, runInContext } from 'node:vm'
import { it } from 'node:test'
import { createLocale, readPreferredLocale, renderSupplierRuntime } from '../i18n.mjs'
import { EN, EN_DIAGNOSTICS } from '../i18n-en.mjs'
import { VI, VI_DIAGNOSTICS } from '../i18n-vi.mjs'
import { renderSidePanel } from '../main.mjs'

function loadPanel(preference, browserLanguage, savedUiLang = '') {
  const html = renderSidePanel(preference)
  const nodes = new Map()
  const createElement = () => ({
    children: [],
    append(...children) { this.children.push(...children) },
    appendChild(child) { this.append(child) },
    addEventListener() {},
  })
  const document = {
    createElement,
    documentElement: {},
    querySelector(selector) {
      if (!nodes.has(selector)) nodes.set(selector, createElement())
      return nodes.get(selector)
    },
    getElementById(id) { return this.querySelector('#' + id) },
  }
  const localStorage = {
    getItem: key => (key === 'agy-powertools-language' && savedUiLang ? savedUiLang : null),
  }
  // Register the real panel controls without starting the polling loop.
  const script = /<script>\n([\s\S]*?)\n<\/script>/.exec(html)[1].split(/\ntick\(/)[0]
  const context = createContext({ document, window: {}, navigator: { language: browserLanguage }, localStorage, location: { search: '' }, URLSearchParams })
  runInContext(script, context)
  const makeToolsRow = runInContext('makeToolsRow', context)
  const makeCallTimeoutRow = runInContext('makeCallTimeoutRow', context)
  return { html, document, nodes, makeToolsRow, makeCallTimeoutRow }
}

it('preserves exact upstream Simplified Chinese headings and controls as default fallback', () => {
  const { document, nodes } = loadPanel(undefined, 'de-DE')
  assert.equal(document.documentElement.lang, 'zh-CN')
  assert.equal(document.title, '供应商模型控制台')
  assert.equal(nodes.get('#panelTitle').textContent, '供应商模型控制台')
  assert.equal(nodes.get('#statusMain').textContent, '读取状态中…')
  assert.equal(nodes.get('#healthTitle').textContent, '模型状态')
  assert.equal(nodes.get('#probeAll').textContent, '全部测速')
  assert.equal(nodes.get('#resetHealth').textContent, '重置状态')
  assert.equal(nodes.get('#sessionTitle').textContent, '协作记录')
  assert.equal(nodes.get('#sessionList').textContent, '暂无记录')
})

it('renders English UI automatically when browser or config locale is en', () => {
  const { document, nodes } = loadPanel(undefined, 'en-US')
  assert.equal(document.documentElement.lang, 'en')
  assert.equal(document.title, 'Supplier Models Console')
  assert.equal(nodes.get('#panelTitle').textContent, 'Supplier Models Console')
  assert.equal(nodes.get('#healthTitle').textContent, 'Model Status')
  assert.equal(nodes.get('#probeAll').textContent, 'Probe All')
  assert.equal(nodes.get('#resetHealth').textContent, 'Reset Status')
  assert.equal(nodes.get('#sessionTitle').textContent, 'Collaboration History')
  assert.equal(nodes.get('#sessionList').textContent, 'No records yet')
  assert.equal(loadPanel('en', 'zh-CN').nodes.get('#panelTitle').textContent, 'Supplier Models Console')
  assert.equal(loadPanel('zh-CN', 'en-US').nodes.get('#panelTitle').textContent, '供应商模型控制台')
  assert.equal(loadPanel(undefined, 'zh-CN', 'en').document.documentElement.lang, 'en')
})

it('displays the saved call budget in seconds with localized bounds', () => {
  const { makeCallTimeoutRow } = loadPanel('en')
  const row = makeCallTimeoutRow(123456)
  assert.equal(row.children[0].textContent, 'Review timeout (seconds)')
  const input = row.children[2].children[0]
  assert.deepEqual([input.min, input.max, input.value], ['5', '300', '123.456'])
  assert.equal(makeCallTimeoutRow().children[2].children[0].value, '150')
})

it('renders all three direct-tool modes in each locale with hover hints and marks the selected mode', () => {
  const modes = ['off', 'web_readonly', 'full']
  const cases = [
    ['zh-CN', ['仅聊天', '联网只读', '联网读写']],
    ['en', ['Chat Only', 'Web + Read', 'Web + Write']],
    ['vi', ['Chỉ chat', 'Web + chỉ đọc', 'Web + đọc/ghi']],
  ]
  for (const [locale, labels] of cases) {
    const { makeToolsRow } = loadPanel(locale)
    for (const [index, mode] of modes.entries()) {
      const buttons = makeToolsRow(mode).children[1].children
      assert.deepEqual(buttons.map(button => button.textContent), labels, locale)
      assert.ok(buttons.every(button => typeof button.title === 'string' && button.title.length > 0), locale)
      assert.deepEqual(buttons.map(button => button.className), modes.map((_, i) => i === index ? 'seg-btn active' : 'seg-btn'))
    }
  }
})

it('uses a supported supplier locale before the Powertools language and falls back to the browser (#23)', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agy-locale-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const local = join(root, 'agy-supplier-models', 'config.json')
  const shared = join(root, 'agy-powertools', 'settings.json')
  await mkdir(join(root, 'agy-supplier-models'))
  await mkdir(join(root, 'agy-powertools'))
  await writeFile(shared, JSON.stringify({ language: 'en-US' }))
  assert.equal(readPreferredLocale(local), 'en')
  await writeFile(local, JSON.stringify({ locale: 'vi-VN' }))
  assert.equal(readPreferredLocale(local), 'vi')
  await writeFile(local, JSON.stringify({ locale: 'unknown' }))
  assert.equal(readPreferredLocale(local), 'en')
  await writeFile(shared, 'bad json')
  assert.equal(createLocale(readPreferredLocale(local), 'vi-VN').locale, 'vi')
})

it('uses the saved locale before the browser, and falls back safely', async () => {
  // Use an isolated config fixture, never the real plugin data directory.
  const config = new URL('./fixtures/locale-config.json', import.meta.url)
  assert.equal(JSON.parse(await readFile(config, 'utf8')).locale, 'vi')
  const saved = readPreferredLocale(config)
  assert.equal(loadPanel(saved, 'zh-CN').document.documentElement.lang, 'vi')
  assert.equal(loadPanel(undefined, 'vi-VN').nodes.get('#probeAll').textContent, 'Đo tốc độ tất cả mô hình')
  assert.equal(loadPanel('zh-CN', 'vi-VN').nodes.get('#probeAll').textContent, '全部测速')
  assert.equal(loadPanel('fr-FR', 'vi-VN').document.documentElement.lang, 'vi')
  assert.equal(loadPanel('fr-FR', 'de-DE').document.documentElement.lang, 'zh-CN')
  assert.equal(readPreferredLocale(new URL('./missing-fixture', import.meta.url)), '')
  assert.ok(!renderSidePanel('</script><script>untrusted()</script>').includes('untrusted()'))
  assert.ok(!renderSupplierRuntime('</script><script>untrusted()</script>').includes('untrusted()'))
})

it('translates display diagnostics cleanly in en and vi without placeholder typos or stray quotes', () => {
  const zh = createLocale('zh-CN')
  const en = createLocale('en')
  const vi = createLocale('vi')
  const source = '供应商流式响应空闲超时（90 秒无新数据）'
  assert.equal(zh.diagnostic(source), source)
  assert.equal(en.diagnostic(source), 'Supplier stream idle timeout (90s without new data)')
  assert.equal(vi.diagnostic(source), 'Luồng phản hồi của nhà cung cấp đã hết thời gian chờ (90 giây không có dữ liệu mới)')
  assert.equal(en.diagnostic('12 条结果 (bing)'), '12 results (bing)')
  assert.equal(vi.diagnostic('12 条结果 (bing)'), '12 kết quả (bing)')
  assert.equal(en.diagnostic('CDP 页面列表读取失败：HTTP 500'), 'Failed to read CDP page list: HTTP 500')
  assert.equal(vi.diagnostic('CDP 页面列表读取失败：HTTP 500'), 'Không đọc được danh sách trang CDP: HTTP 500')
  assert.equal(en.diagnostic('已达到本轮工具调用上限（30 轮），可回复「继续」接着执行。'), 'Reached the tool call limit for this turn (30 rounds). Reply "continue" to keep going.')
  assert.equal(vi.diagnostic('已达到本轮工具调用上限（30 轮），可回复「继续」接着执行。'), 'Đã đạt giới hạn gọi công cụ cho lượt này (30 vòng). Hãy nhắn "tiếp tục" để chạy tiếp.')
  assert.equal(en.diagnostic('未检测到已打开的工作目录，本次仅启用联网工具；请先打开项目文件夹或在右侧控制台设置工作目录。'), 'No open workspace detected; running with web tools only. Open a project folder or set a Default Workspace in the side panel console.')
  assert.equal(vi.diagnostic('未检测到已打开的工作目录，本次仅启用联网工具；请先打开项目文件夹或在右侧控制台设置工作目录。'), 'Chưa phát hiện thư mục làm việc đang mở; lần này chỉ bật công cụ web. Hãy mở thư mục dự án hoặc đặt Thư mục làm việc mặc định trong bảng điều khiển.')
  assert.equal(en.diagnostic('Unknown upstream error'), 'Unknown upstream error')
  assert.equal(en.t('外接模型：{0} · 思考深度：{1}', 'GPT', 'high'), 'Supplier model: GPT · Thinking: high')
  assert.equal(vi.t('{0} 个', 5), '5 mô hình')
  assert.equal(vi.t('停止'), 'Dừng')
  assert.equal(vi.t('复制'), 'Sao chép')

  for (const [name, dict] of [['EN', EN], ['EN_DIAG', EN_DIAGNOSTICS], ['VI', VI], ['VI_DIAG', VI_DIAGNOSTICS]]) {
    for (const [key, val] of Object.entries(dict)) {
      assert.equal(val.includes('}}'), false, `${name}[${key}] has stray double brace: ${val}`)
      assert.equal(/^'.*'$/.test(val), false, `${name}[${key}] has accidental wrapping quotes: ${val}`)
    }
  }
})
