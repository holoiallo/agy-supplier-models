import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { VI, VI_DIAGNOSTICS } from './i18n-vi.mjs'

const RUNTIME = readFileSync(new URL('./runtime.js', import.meta.url), 'utf8')

export function defaultLocalConfigPath() {
  return process.env.AGY_SUPPLIER_LOCAL_STORE
    || join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-supplier-models', 'config.json')
}

export function readPreferredLocale(configPath = defaultLocalConfigPath()) {
  try {
    const locale = JSON.parse(readFileSync(configPath, 'utf8'))?.locale
    return typeof locale === 'string' ? locale : ''
  } catch { return '' }
}

// Serialized into the panel and injected renderer: keep this factory self-contained.
export function createLocale(preferred, language, messages = VI, diagnostics = VI_DIAGNOSTICS) {
  const supported = value => {
    const tag = typeof value === 'string' ? value.trim().toLowerCase() : ''
    if (tag === 'vi' || tag === 'vi-vn') return 'vi'
    if (tag === 'zh' || tag === 'zh-cn' || tag === 'zh-hans' || tag === 'zh-hans-cn') return 'zh-CN'
    return ''
  }
  const setting = supported(preferred)
  const locale = setting || supported(language) || 'zh-CN'
  const format = (template, value) => template.replace(/\{(\d+)\}/g, (_, i) => value(i))
  const t = (key, ...values) => format(locale === 'vi' && Object.hasOwn(messages, key) ? messages[key] : key, i => values[i] ?? '')
  if (locale === 'zh-CN') return { locale, setting, t, diagnostic: String }

  const patterns = Object.entries(diagnostics).filter(([key]) => /\{\d+\}/.test(key)).map(([key, value]) => {
    const indexes = []
    const pattern = key.split(/\{(\d+)\}/).map((part, i) => {
      if (i % 2) { indexes.push(part); return '([\\s\\S]*?)' }
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    }).join('')
    return [new RegExp(`^${pattern}$`), value, indexes]
  })
  const diagnostic = value => {
    const text = String(value)
    if (Object.hasOwn(diagnostics, text)) return diagnostics[text]
    for (const [pattern, translated, indexes] of patterns) {
      const match = pattern.exec(text)
      if (match) return format(translated, i => match[indexes.indexOf(i) + 1])
    }
    return text
  }
  return { locale, setting, t, diagnostic }
}

// Only the normalized setting and checked-in strings are passed to either browser surface.
const scriptJson = value => JSON.stringify(value).replace(/</g, '\\u003c')
export const normalizePreferredLocale = preferred => createLocale(preferred, '', {}, {}).setting

export function localeExpression(preferred) {
  const setting = normalizePreferredLocale(preferred)
  return `(${createLocale.toString()})(${scriptJson(setting)}, globalThis.navigator?.language, ${scriptJson(VI)}, ${scriptJson(VI_DIAGNOSTICS)})`
}

export function renderSupplierRuntime(preferred) {
  return `${RUNTIME.trimEnd()}(${localeExpression(preferred)})`
}
