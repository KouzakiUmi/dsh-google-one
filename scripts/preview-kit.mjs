/** Offline DSH host for the production settings plugin. Only RPC data is simulated. */
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { buildClientSource } from './client-bundle.mjs'

const require = createRequire(import.meta.url)
export function writePreviewRuntime(dir) {
  mkdirSync(dir, { recursive: true })
  for (const [pkg, file] of [['react', 'react.production.min.js'], ['react-dom', 'react-dom.production.min.js']]) {
    writeFileSync(join(dir, file), readFileSync(join(dirname(require.resolve(pkg)), 'umd', file)))
  }
  writeFileSync(join(dir, 'fixture.js'), '(' + installPreviewHost.toString() + ')()\n')
  writeFileSync(join(dir, 'plugin.js'), buildClientSource())
}

function installPreviewHost() {
  const query = new URLSearchParams(location.search)
  const language = query.get('lang') || document.documentElement.lang
  document.documentElement.lang = language
  if (['light', 'dark'].includes(query.get('theme'))) document.documentElement.dataset.theme = query.get('theme')
  const noop = () => {}
  const ids = ['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-2.5-flash']
  const labels = ['Gemini 4 Hydrogen', 'Gemini 4 Neon', 'Gemini 2.5 Flash']
  const catalog = ids.map((id, index) => ({ id: 'aistudio-' + id, name: labels[index], inputModalities: ['text'] }))
  const counts = { requests: 3, reportedRequests: 3, inputTokens: 640, outputTokens: 120, reasoningTokens: 20, totalTokens: 780 }
  const errorMessage = /^zh/.test(language) ? '模拟服务暂时不可用。' : 'Simulated service unavailable.'
  function attach(registration, container) {
    const scenario = query.get('scenario') || container.dataset.scenario
    const configured = scenario !== 'fresh'
    const fault = scenario === 'failure'
    const partial = fault || scenario === 'partial'
    let revision = 1
    const pacificDay = '2026-12-05'
    const since = '2026-12-05T08:00:00Z'
    const storage = fault ? 'memory-only' : 'persistent'
    const priceRows = { 'gemini-4-hydrogen|global': { inputPerMillion: 1, outputPerMillion: 8, thinkingOutputPerMillion: 8 } }
    let price = configured && scenario !== 'unpriced' ? { status: 'ok', fetchedAt: since, source: 'cache', currency: 'USD', stale: fault,
      models: priceRows } : undefined
    const keyRefs = new Set(configured ? ['AISTUDIO_API_KEY'] : [])
    const settings = { aistudioCredentialRef: 'AISTUDIO_API_KEY', aistudioEnabled: configured,
      vertexEnabled: configured, vertexProject: configured ? 'demo-project' : '', vertexLocation: 'global',
      vertexAuthMode: 'auto', vertexModels: configured ? [ids[0], ids[1]] : [],
      // Exercise the model-row tags: custom parameters, a renamed row and a leftover setting outside the catalog.
      modelOverrides: configured ? { 'aistudio-gemini-4-neon': { maxTokens: 16384, reasoningEffort: 'high' },
        'vertex-ai-gemini-4-neon': { name: 'Neon (Vertex)' }, 'aistudio-gemini-retired-demo': { enabled: false } } : {} }
    const listeners = new Set()
    const remote = {
      settings: {
        describe: async () => ({ writable: true, namespaces: [{ ns: 'google-one', revision, value: structuredClone(settings) }] }),
        mutate: async (ns, changes, expectedRevision) => {
          if (ns !== 'google-one' || expectedRevision !== revision) throw Error('Settings revision changed.')
          for (const { op, path, value } of changes) {
            if (op !== 'set' || path.length !== 1) throw Error('Unsupported fixture mutation.')
            settings[path[0]] = structuredClone(value)
          }
          revision++
          for (const listener of listeners) listener(ns)
          return { ok: true, value: undefined }
        },
      },
      llm: { listProviders: async () => [...(settings.aistudioEnabled ? [{ id: 'aistudio' }] : []), ...(settings.vertexEnabled ? [{ id: 'vertex-ai' }] : [])] },
      $on: (_event, fn) => { listeners.add(fn); return () => listeners.delete(fn) },
      $mount: () => noop,
    }
    const hasKey = () => keyRefs.has(settings.aistudioCredentialRef)
    const ai = {
      keyStatus: async () => ({ status: 'ok', configured: hasKey(), writable: true, ...(hasKey() ? { source: 'store', masked: 'demo…1234' } : {}) }),
      setKey: async () => { keyRefs.add(settings.aistudioCredentialRef); return { status: 'ok' } },
      models: async () => fault ? { status: 'error', models: [], message: errorMessage }
        : { status: 'ok', models: hasKey() ? catalog : [] },
      usage: async () => !hasKey() ? { status: 'unconfigured' } : fault ? { status: 'error' }
        : { status: 'ok', pacificDay, storage, minute: counts, today: counts, minuteTruncated: false,
          models: [{ model: ids[0], minute: counts, today: counts }] },
    }
    const vertex = {
      authStatus: async ({ verify }) => ({ mode: settings.vertexAuthMode, source: 'adc-file', project: settings.vertexProject, location: settings.vertexLocation,
        state: fault && verify ? 'error' : verify ? 'verified' : 'selected', ...(fault && verify ? { message: errorMessage } : {}) }),
      models: async () => fault ? { status: 'error', message: errorMessage } : { status: 'ok', ids },
      usage: async () => {
        if (!configured && !settings.vertexEnabled) return { status: 'unconfigured' }
        const today = { ...counts, reportedRequests: partial ? 2 : counts.requests, cacheReadTokens: partial ? 42 : 0, totalTokens: counts.totalTokens + (partial ? 42 : 0) }
        const cost = price && { currency: price.currency, total: 0.00176, models: [{ model: ids[0], cost: 0.00176 }], missing: partial ? [ids[0]] : [],
          unreportedRequests: today.requests - today.reportedRequests, unpricedCacheTokens: today.cacheReadTokens, catalogStale: price.stale, pricingFetchedAt: price.fetchedAt }
        return { status: 'ok', pacificDay, since, storage, minute: today, today, models: [{ model: ids[0], minute: today, today }], ...(cost ? { cost } : {}) }
      },
      quotas: async () => fault ? { status: 'error', message: errorMessage }
        : { status: 'ok', fetchedAt: new Date().toISOString(), metrics: [], usage: [] },
      pricing: async ({ refresh } = {}) => {
        if (refresh) price = fault ? { ...price, refreshError: errorMessage } : { status: 'ok', fetchedAt: new Date().toISOString(),
          source: 'catalog', currency: 'USD', stale: false, models: priceRows }
        return price ?? { status: 'error', message: '价格目录未加载。' }
      },
    }
    const acpWritable = !['readonly', 'guest', 'missing'].includes(scenario)
    let acpEnabled = configured
    let acpConfig = { singleUser: configured, standaloneTool: scenario !== 'oar',
      executable: configured ? '/opt/antigravity/agy' : '' }
    let acpRevision = 1
    const revisionTag = () => acpRevision.toString(16).padStart(64, '0')
    function acpSnapshot(status = acpWritable ? 'ok' : 'readonly') {
      if (scenario === 'missing') return { status: 'missing', writable: false }
      if (scenario === 'guest') return { status: 'readonly', writable: false }
      return { status, writable: acpWritable, enabled: acpEnabled, revision: revisionTag(), config: { ...acpConfig } }
    }
    function editAcp(revision, apply) {
      if (!acpWritable) return acpSnapshot('readonly')
      if (revision !== revisionTag()) return acpSnapshot('conflict')
      apply()
      acpRevision++
      return acpSnapshot()
    }
    const acp = {
      read: async () => acpSnapshot(),
      save: async ({ revision, config }) => editAcp(revision, () => { acpConfig = { ...config } }),
      setEnabled: async ({ revision, enabled }) => enabled && !acpConfig.singleUser ? acpSnapshot('invalid')
        : editAcp(revision, () => { acpEnabled = enabled }),
    }
    const locale = { getSnapshot: () => ({ active: language }), subscribe: () => noop }
    const ctx = { locale, remote, effect: fn => fn(), get: name => ({ 'remote.agyAistudio': ai, 'remote.agyVertex': vertex,
      'remote.agyAntigravity': scenario === 'unavailable' ? undefined : acp })[name],
      slots: { inject: (_name, mount) => mount(), register: (slot, Card) => {
        const requestedTab = query.get('tab') || container.dataset.tab
        const tab = ['aistudio', 'vertex', 'antigravity'].includes(requestedTab) ? requestedTab : 'aistudio'
        const observer = new MutationObserver(() => {
          const button = container.querySelector('[role="tab"][id$="-' + tab + '"]')
          if (button) {
            observer.disconnect()
            button.click()
          }
        })
        observer.observe(container, { childList: true, subtree: true })
        ReactDOM.createRoot(container).render(React.createElement(Card, slot.inject()))
        return noop
      } },
    }
    registration.factory(id => { if (id === 'react') return React; throw Error('Unexpected preview dependency: ' + id) }).apply(ctx)
  }
  window.__ModuleLoader__ = { load: registration => {
    for (const container of document.querySelectorAll('[data-preview-card]')) attach(registration, container)
  } }
}
export function previewPage({ theme = 'dark', language = 'zh-CN', cards = [{ scenario: 'ready', tab: 'aistudio' }], runtime = './runtime/', comparison = false } = {}) {
  const layout = comparison ? 'comparison' : 'single'
  return '<!doctype html><html lang="' + language + '" data-theme="' + theme + '"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'self\' file:; style-src \'unsafe-inline\'; img-src data:; connect-src \'none\'; form-action \'none\'">'
    + '<title>Google One</title><style>*{box-sizing:border-box}html{font:14px/1.5 system-ui,sans-serif;color-scheme:dark;--dsh-surface:#20252e;--dsh-text:#e6e9ef;--canvas:#141820}'
    + 'html[data-theme=light]{color-scheme:light;--canvas:#f3f5f9;--dsh-surface:white;--dsh-text:#222936}body{margin:0;color:var(--dsh-text);background:var(--canvas)}'
    + 'button,input,select,textarea{font:inherit;color:inherit}.single{margin:auto;max-width:760px}.preview-card{min-width:0;background:var(--dsh-surface);padding:12px}.comparison{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:22px;padding:20px}.comparison .preview-card{border-radius:14px}'
    + '@media(max-width:600px){.comparison{grid-template-columns:1fr}.preview-card{padding:8px}}</style></head><body><main class="' + layout + '">'
    + cards.map(({ scenario, tab }) => '<section class="preview-card" data-preview-card data-scenario="' + scenario + '" data-tab="' + tab + '"></section>').join('')
    + '</main>' + ['react.production.min.js','react-dom.production.min.js','fixture.js','plugin.js'].map(file => '<script src="' + runtime + file + '"></script>').join('')
    + '</body></html>\n'
}

/** The downloadable demo runs exactly the same client and mock host; no server or companion files. */
export function portableVertexPreview(runtimeDir) {
  const hashes = []
  const html = previewPage({ theme: 'light', cards: [{ scenario: 'partial', tab: 'vertex' }] })
    .replace(/<script src="\.\/runtime\/([\w.-]+\.js)"><\/script>/g, (_match, name) => {
      const script = readFileSync(join(runtimeDir, name), 'utf8').replace(/\r\n?/g, '\n').replace(/<\/script/gi, '<\\/script')
      hashes.push(`'sha256-${createHash('sha256').update(script, 'utf8').digest('base64')}'`)
      return `<script>${script}</script>`
    })
  if (hashes.length !== 4 || !html.includes("script-src 'self' file:")) throw new Error('Offline preview template changed')
  const notices = [new URL('../LICENSE', import.meta.url), join(dirname(require.resolve('react')), 'LICENSE'), join(dirname(require.resolve('react-dom')), 'LICENSE')]
  const credits = [...new Set(notices.map(path => readFileSync(path, 'utf8')))].join('\n\n').replace(/&/g, '&amp;').replace(/</g, '&lt;')
  return html.replace("script-src 'self' file:", `script-src ${hashes.join(' ')}`)
    .replace('<body>', '<body><aside style="max-width:760px;margin:auto;padding:8px 14px;font-size:13px">离线交互演示 · 使用模拟项目、价格和用量。操作仅影响此页；请勿输入真实密钥。</aside>')
    .replace('</body>', () => `<footer><details style="max-width:760px;margin:12px auto"><summary>开源许可 / Licenses</summary><pre style="white-space:pre-wrap">${credits}</pre></details></footer></body>`)
}
