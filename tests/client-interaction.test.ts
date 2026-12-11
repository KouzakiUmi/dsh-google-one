import { buildClientSource } from '../scripts/client-bundle.mjs'
import { runInNewContext } from 'node:vm'
import React from 'react'
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Config, LIVE_SETTING_KEYS, liveHostConfig } from '../src/settings.js'

type SettingsDocument = { writable: boolean; namespaces: Array<{ ns: string; revision: number; value: Record<string, unknown> }> }

function document(value: Record<string, unknown> = {}, revision = 1, writable = true): SettingsDocument {
  return { writable, namespaces: [{ ns: 'google-one', revision, value }] }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

const renderers: ReactTestRenderer[] = []

describe('设置体验简化', () => {
  it('区域预设、自定义与外部重置沿用同一草稿字段', async () => {
    const service = transport(document({ vertexLocation: 'global' }))
    const { renderer } = await mount(service.remote)
    const select = () => fieldInput(renderer, 'vertexLocation-select')
    expect(select().props.value).toBe('global')
    await act(async () => { select().props.onChange({ target: { value: '__custom__' } }) })
    expect(fieldInput(renderer, 'vertexLocation').props.style.display).not.toBe('none')
    await act(async () => { fieldInput(renderer, 'vertexLocation').props.onChange({ target: { value: 'us-central1' } }) })
    expect(select().props.value).toBe('__custom__')
    await act(async () => { button(renderer, '放弃更改').props.onClick() })
    expect(select().props.value).toBe('global')
    await act(async () => { select().props.onChange({ target: { value: 'eu' } }) })
    expect(fieldInput(renderer, 'vertexLocation').props.value).toBe('eu')
  })

  it('停止序列超限不静默回滚，并在修正后清除错误', async () => {
    const id = 'vertex-ai-gemini-4-neon'
    const service = transport(document({ vertexModels: ['gemini-4-neon'] }))
    const { renderer } = await mount(service.remote)
    const stop = () => fieldInput(renderer, `model-stop-${id}`)
    const target = { value: 'a\nb\nc\nd\ne\nf' }
    await act(async () => { stop().props.onBlur({ target }) })
    expect(target.value).toBe('a\nb\nc\nd\ne\nf')
    expect(stop().props['aria-invalid']).toBe(true)
    expect(renderedText(renderer)).toContain('该更改未保存')
    await act(async () => { stop().props.onBlur({ target: { value: 'done' } }) })
    expect(stop().props['aria-invalid']).toBe(false)
    expect(service.mutate).not.toHaveBeenCalled()
  })

  it('外部保存的自定义区域展开输入，放弃更改后回到同一状态', async () => {
    const service = transport(document({ vertexLocation: 'us-central1' }))
    const { renderer } = await mount(service.remote)
    const select = () => fieldInput(renderer, 'vertexLocation-select')
    expect(select().props.value).toBe('__custom__')
    expect(fieldInput(renderer, 'vertexLocation').props.style.display).not.toBe('none')
    await act(async () => { select().props.onChange({ target: { value: 'us' } }) })
    await act(async () => { button(renderer, '放弃更改').props.onClick() })
    expect(select().props.value).toBe('__custom__')
    expect(fieldInput(renderer, 'vertexLocation').props.value).toBe('us-central1')
  })

  it('恢复参数默认会清除停止序列的残留错误', async () => {
    const id = 'vertex-ai-gemini-4-neon'
    const service = transport(document({ vertexModels: ['gemini-4-neon'], modelOverrides: { [id]: { temperature: 1 } } }))
    const { renderer } = await mount(service.remote)
    await act(async () => { fieldInput(renderer, `model-stop-${id}`).props.onBlur({ target: { value: '1\n2\n3\n4\n5\n6' } }) })
    expect(renderedText(renderer)).toContain('该更改未保存')
    await act(async () => { button(renderer, '恢复参数默认').props.onClick() })
    expect(renderedText(renderer)).not.toContain('该更改未保存')
  })
})

afterEach(async () => {
  await act(async () => { for (const renderer of renderers.splice(0)) renderer.unmount() })
  vi.useRealTimers()
})

/** Real React hooks and rerenders; only the DSH loader/transport and browser timers are substituted. */
function loadCard(viewportWidth = 1200, locale?: { getSnapshot(): { active: string }; subscribe(listener: () => void): () => void }) {
  let registration: { factory(require: (id: string) => unknown): { apply(ctx: unknown): void } } | undefined
  const components = new Map<string, React.ComponentType<Record<string, unknown>>>()
  const intervals = new Map<number, { callback: () => void; delay: number }>()
  type WireResult = { service: string; method: string; result: { create(): { parse(value: unknown): unknown } } }
  const codecs = new Map<string, (value: unknown) => unknown>()
  let timerId = 0
  runInNewContext(buildClientSource(), {
    window: { __ModuleLoader__: { load: (value: typeof registration) => { registration = value } }, innerHeight: 800, addEventListener: () => {}, removeEventListener: () => {} },
    document: { documentElement: { clientWidth: viewportWidth }, addEventListener: () => {}, removeEventListener: () => {} },
    navigator: locale ? { language: 'en-US' } : undefined,
    setInterval: (callback: () => void, delay: number) => { intervals.set(++timerId, { callback, delay }); return timerId },
    clearInterval: (id: number) => intervals.delete(id),
    setTimeout, clearTimeout,
    // 沿用测试进程的 Date：vi.setSystemTime 才能固定 client 的退役判定（vm 上下文默认有自己的内建 Date）。
    Date,
  })
  const slots = {
    inject: (_name: string, callback: () => void) => { callback(); return () => {} },
    register: (row: { id: string }, component: React.ComponentType<Record<string, unknown>>) => {
      components.set(row.id, component)
      return () => {}
    },
  }
  const ctx = {
    slots,
    locale,
    remote: { $mount: (remote: { descriptors: WireResult[] }) => {
      for (const row of remote.descriptors) codecs.set(`${row.service}.${row.method}`, row.result.create().parse)
      return () => {}
    } },
    // 设置页的目录 / 账户读取器仍按服务名短轮询等待 Host 挂载。
    get: (name: string) => name === 'remote.agyQuota' ? { models: async () => ({ status: 'ok', models: [] }) } : undefined,
    effect: (callback: () => unknown) => callback(),
    inject: (_names: string[], callback: (scope: unknown) => void) => callback(ctx),
  }
  registration!.factory(() => React).apply(ctx)
  return { Card: components.get('google-one')!, intervals, codecs }
}

function transport(initial = document()) {
  let current = initial
  let listener: ((namespace: string) => void) | undefined
  const describe = vi.fn(async () => current)
  const mutate = vi.fn(async (_namespace: string, _ops: unknown[], _revision: number) => ({ ok: true, value: undefined }))
  return {
    describe, mutate,
    remote: {
      settings: { describe, mutate },
      llm: { listProviders: async () => [{ id: 'antigravity-acp' }] },
      $on: (_event: string, callback: (namespace: string) => void) => { listener = callback; return () => { listener = undefined } },
    },
    change(next: SettingsDocument) { current = next; listener?.('google-one') },
    set(next: SettingsDocument) { current = next },
    notify() { listener?.('google-one') },
  }
}

async function mount(remote: unknown, control?: unknown, aistudioControl?: unknown, readVertexModels?: unknown, readVertexUsage?: unknown, readVertexQuotas?: unknown, readVertexPricing?: unknown, readVertexAuth?: unknown) {
  const { Card, intervals } = loadCard()
  let renderer!: ReactTestRenderer
  await act(async () => { renderer = create(React.createElement(Card, { remote, control, aistudioControl, readVertexModels, readVertexUsage, readVertexQuotas, readVertexPricing, readVertexAuth })) })
  renderers.push(renderer)
  return { renderer, intervals }
}

function button(renderer: ReactTestRenderer, label: string): ReactTestInstance {
  return renderer.root.findAllByType('button').find((node) => node.children.join('') === label || node.props['aria-label'] === label)!
}
function fieldInput(renderer: ReactTestRenderer, name: string): ReactTestInstance {
  return renderer.root.findByProps({ name })
}
/** 逐模型列表里某一行的控件。 */
function modelControl(renderer: ReactTestRenderer, kind: 'enabled' | 'effort' | 'target' | 'name', id: string): ReactTestInstance {
  return renderer.root.findByProps({ name: `model-${kind}-${id}` })
}
function renderedText(renderer: ReactTestRenderer): string { return JSON.stringify(renderer.toJSON()) }
function settingsBar(renderer: ReactTestRenderer): ReactTestInstance {
  return renderer.root.findByProps({ role: 'region', 'aria-label': '设置保存操作' })
}
/** 只读指定子树；保密断言还核对 title、可访问名称及其他字符串属性，不把旁边正在编辑的输入框误算为摘要。 */
function subtreeText(node: ReactTestInstance, includeAttributes = false): string {
  const attributes = includeAttributes && typeof node.type === 'string'
    ? Object.entries(node.props).filter(([key, value]) => key !== 'children' && typeof value === 'string').map(([, value]) => value).join(' ') : ''
  return attributes + node.children.map(child => typeof child === 'string' ? child : subtreeText(child, includeAttributes)).join('')
}
function changeScope(renderer: ReactTestRenderer): ReactTestInstance {
  const details = settingsBar(renderer).find(node => node.type === 'details')
  const summary = details.children[0] as ReactTestInstance
  expect(summary.type).toBe('summary')
  expect(subtreeText(summary)).toBe('查看更改范围')
  return details
}
function oauthLinks(renderer: ReactTestRenderer): ReactTestInstance[] {
  return renderer.root.findAllByType('a').filter(node => node.props.href?.startsWith('https://accounts.google.com/'))
}

it('设置卡片跟随 DSH 语言，不因浏览器语言或界面切换丢失草稿', async () => {
  let snapshot = { active: 'zh' }
  const listeners = new Set<() => void>()
  const locale = {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  const changeLocale = (active: string) => { snapshot = { active }; for (const listener of listeners) listener() }
  const { Card } = loadCard(1200, locale)
  const { remote, mutate } = transport(document({ vertexEnabled: true, vertexModels: ['gemini-4-hydrogen'] }))
  let card!: ReactTestRenderer
  await act(async () => { card = create(React.createElement(Card, { remote })) })
  renderers.push(card)
  const name = () => modelControl(card, 'name', 'vertex-ai-gemini-4-hydrogen')
  const labels = () => JSON.stringify(card.toJSON())
  expect(labels()).toContain('Google Cloud 项目')
  await act(async () => { name().props.onChange({ target: { value: '自定义名称' } }) })
  await act(async () => changeLocale('en'))
  expect(labels()).toContain('Google Cloud project')
  expect(button(card, 'Apply 1 change').props.disabled).toBe(false)
  expect(card.root.findAllByType('summary').some(node => subtreeText(node) === 'Review changes')).toBe(true)
  expect(button(card, 'Save key (takes effect immediately)')).toBeDefined()
  expect(name().props.value).toBe('自定义名称')
  await act(async () => changeLocale('ja'))
  expect(labels()).toContain('Google Cloud project')
  await act(async () => changeLocale('zh'))
  expect(labels()).toContain('Google Cloud 项目')
  expect(button(card, '应用 1 项更改').props.disabled).toBe(false)
  expect(name().props.value).toBe('自定义名称')
  expect(mutate).not.toHaveBeenCalled()
  await act(async () => { card.unmount() })
  expect(listeners.size).toBe(0)
  renderers.splice(renderers.indexOf(card), 1)
})


describe('settings card with real React state and effects', () => {
  it('宿主读取悬挂时显示可重试错误，恢复后仍保留草稿', async () => {
    vi.useFakeTimers()
    const service = transport()
    const { renderer } = await mount(service.remote, controlWith())
    await act(async () => { fieldInput(renderer, 'proxyUrl').props.onChange({ target: { value: 'http://127.0.0.1:7890' } }) })
    const stalled = deferred<SettingsDocument>()
    service.describe.mockReturnValueOnce(stalled.promise)
    const refresh = () => renderer.root.findByProps({ title: '重新读取配置并保留草稿' })
    await act(async () => { void refresh().props.onClick(); await vi.advanceTimersByTimeAsync(12_001) })
    expect(renderedText(renderer)).toContain('读取设置超时，请点击刷新重试。')
    expect(refresh().props.disabled).toBe(false)
    await act(async () => { await refresh().props.onClick() })
    expect(renderedText(renderer)).not.toContain('读取设置超时')
    expect(fieldInput(renderer, 'proxyUrl').props.value).toBe('http://127.0.0.1:7890')
    await act(async () => { stalled.resolve(document({ proxyUrl: 'http://stale:7890' }, 99)) })
    expect(fieldInput(renderer, 'proxyUrl').props.value).toBe('http://127.0.0.1:7890')
  })
  it('顶部只有一个全局提交按钮；改回基线或撤销时不再有可应用的更改', async () => {
    const service = transport(document())
    const { renderer } = await mount(service.remote)
    const bar = settingsBar(renderer)
    const globalActions = () => renderer.root.findAllByType('button').map(node => subtreeText(node))
      .filter(label => label === '保存' || /^应用(?: \d+ 项)?更改$/u.test(label))
    expect(bar.props.style).toMatchObject({ position: 'sticky', top: 0, display: 'none' })
    expect(globalActions()).toEqual(['应用更改'])
    expect(button(renderer, '应用更改').props.disabled).toBe(true)
    const editProxy = async (value: string) => { await act(async () => { fieldInput(renderer, 'proxyUrl').props.onChange({ target: { value } }) }) }
    await editProxy('http://fixture.invalid:7890')
    expect(globalActions()).toEqual(['应用 1 项更改'])
    expect(button(renderer, '应用 1 项更改').props.disabled).toBe(false)
    expect(bar.props.style.display).toBe('grid')
    expect(changeScope(renderer).findAllByType('li')).toHaveLength(1)
    await editProxy('')
    expect(globalActions()).toEqual(['应用更改'])
    expect(button(renderer, '应用更改').props.disabled).toBe(true)
    expect(bar.findAllByType('details')).toHaveLength(0)
    await editProxy('http://another-fixture.invalid:7890')
    await act(async () => { button(renderer, '放弃更改').props.onClick() })
    expect(fieldInput(renderer, 'proxyUrl').props.value).toBe('')
    expect(globalActions()).toEqual(['应用更改'])
    expect(button(renderer, '应用更改').props.disabled).toBe(true)
    expect(bar.findAllByType('details')).toHaveLength(0)
    expect(service.mutate).not.toHaveBeenCalled()
  })

  it('跨页预览只列 AI Studio、Vertex 与共享网络真正要写的字段；不披露引用、项目、路径或代理', async () => {
    const base = { aistudioCredentialRef: 'OLD_FIXTURE_REF', vertexEnabled: true, vertexAuthMode: 'service-account',
      vertexServiceAccountKey: '/fake/old-signer.json', vertexProject: 'old-scope-only', vertexLocation: 'global' }
    const edits = { aistudioCredentialRef: 'NEW_PRIVATE_FIXTURE_REF', vertexProject: 'new-private-scope',
      vertexServiceAccountKey: '/fake/private-signer.json', proxyUrl: 'http://fixture-user:fixture-password@proxy-fixture.invalid:8080' }
    const service = transport(document(base))
    const { renderer } = await mount(service.remote)
    const click = async (label: string) => { await act(async () => { await button(renderer, label).props.onClick() }) }
    const edit = async (key: string, value: string) => { await act(async () => { fieldInput(renderer, key).props.onChange({ target: { value } }) }) }
    await edit('aistudioCredentialRef', edits.aistudioCredentialRef)
    await click('Vertex AI')
    await edit('vertexProject', edits.vertexProject)
    await edit('vertexServiceAccountKey', edits.vertexServiceAccountKey)
    await edit('vertexLocation', 'region-not-for-saving')
    await edit('proxyUrl', edits.proxyUrl)
    expect(button(renderer, '应用 5 项更改').props.disabled).toBe(false)
    await edit('vertexLocation', base.vertexLocation)
    const items = () => changeScope(renderer).findAllByType('li').map(node => subtreeText(node))
    const reviewed = items()
    expect(reviewed).toHaveLength(4)
    for (const [label, scope] of [['凭据引用名', 'AI Studio'], ['Google Cloud 项目', 'Vertex AI'], ['服务账号密钥文件路径', 'Vertex AI'], ['出网代理', '共享网络（AI Studio 与 Vertex AI）']] as const) {
      const rows = reviewed.filter(row => row.includes(label))
      expect(rows, label).toHaveLength(1)
      expect(rows[0], label).toContain(scope)
    }
    const review = subtreeText(settingsBar(renderer), true)
    for (const privateText of [base.aistudioCredentialRef, base.vertexProject, 'old-signer', edits.aistudioCredentialRef, edits.vertexProject,
      'private-signer', 'fixture-user', 'fixture-password', 'proxy-fixture.invalid', 'region-not-for-saving']) expect(review).not.toContain(privateText)
    expect(review).not.toContain('Vertex AI 区域')
    const riskIds = String(button(renderer, '应用 4 项更改').props['aria-describedby'] || '').split(/\s+/u)
    expect(settingsBar(renderer).findAllByType('p').some(node => riskIds.includes(node.props.id)
      && subtreeText(node).includes('旧连接上正在生成的请求可能停止'))).toBe(true)
    expect(subtreeText(changeScope(renderer))).not.toContain('旧连接上正在生成的请求可能停止') // 风险不是只能展开才可读
    await click('AI Studio')
    expect(fieldInput(renderer, 'aistudioCredentialRef').props.value).toBe(edits.aistudioCredentialRef)
    expect(items()).toEqual(reviewed)
    expect(service.mutate).not.toHaveBeenCalled()
    service.set(document({ ...base, ...edits }, 2))
    await click('应用 4 项更改')
    expect(service.mutate).toHaveBeenCalledTimes(1)
    expect(service.mutate.mock.calls[0]![1]).toHaveLength(reviewed.length)
    expect(service.mutate).toHaveBeenCalledWith('google-one', expect.arrayContaining(
      Object.entries(edits).map(([key, value]) => ({ op: 'set', path: [key], value }))), 1)
    expect(button(renderer, '应用更改').props.disabled).toBe(true)
    expect(settingsBar(renderer).findAllByType('details')).toHaveLength(0)
    expect(subtreeText(settingsBar(renderer))).toContain('Gemini 设置已应用。')
    expect(subtreeText(settingsBar(renderer))).not.toContain('会话不会被中断')
  })

  /** 目录桩：两个模型，供逐模型设置渲染。 */
  const catalog = () => ({ status: 'ok' as const, models: [
    { id: 'gemini-3-pro', name: 'Gemini 3 Pro', inputModalities: ['text', 'image'] },
    { id: 'claude-sonnet-5-5', name: 'Claude Sonnet' },
  ] })
  const controlWith = (models: unknown = catalog(), account: Record<string, unknown> = { state: 'idle', message: 'ready' }) =>
    vi.fn(async (method: string) => method === 'account' ? account : models)
  /** 退役判定的固定时钟：GPT-OSS 120B（11-18）已过下线日，Argon / 3.8 Flash（11-30）尚未。 */
  const NOW = new Date(2026, 10, 26, 12, 0, 0)

  it('自动清理只列待删条数，不冒充当前 Gemini 路由的更改；撤销后刷新不会重新列入', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    const service = transport(document({ modelOverrides: {
      'antigravity-gpt-oss-120b-low': { name: 'Private retired alias' }, 'vertex-ai-gemini-4-neon': { name: 'Keep Vertex alias' },
    } }))
    const { renderer } = await mount(service.remote)
    expect(button(renderer, '应用 1 项更改').props.disabled).toBe(false)
    const rows = changeScope(renderer).findAllByType('li').map(node => subtreeText(node, true))
    expect(rows).toHaveLength(1)
    expect(rows[0]).toContain('自动清理已退役模型：1 条设置')
    expect(rows[0]).not.toMatch(/AI Studio|Vertex AI|gpt-oss|gemini-4-neon|Private retired alias|Keep Vertex alias/u)
    await act(async () => { button(renderer, '放弃更改').props.onClick() })
    await act(async () => { service.notify() })
    expect(button(renderer, '应用更改').props.disabled).toBe(true)
    expect(settingsBar(renderer).findAllByType('details')).toHaveLength(0)
    expect(service.mutate).not.toHaveBeenCalled()
  })

  it('缺少设置 namespace 时解释禁用原因，宿主恢复后重新启用控件', async () => {
    const service = transport({ writable: true, namespaces: [] })
    const { renderer } = await mount(service.remote)
    expect(fieldInput(renderer, 'proxyUrl').props.disabled).toBe(true)
    expect(renderedText(renderer)).toContain('尚未提供 Google One 的可编辑设置')
    await act(async () => { service.change(document({ proxyUrl: 'http://restored:7890' })) })
    expect(fieldInput(renderer, 'proxyUrl').props.disabled).toBe(false)
    expect(renderedText(renderer)).not.toContain('尚未提供 Google One 的可编辑设置')
  })

  it('只读不能提交，编辑中变为只读时仍能核对已保留的草稿', async () => {
    const initial = { proxyUrl: 'http://old:7890', vertexEnabled: true, vertexModels: ['gemini-3-pro'] }
    const service = transport(document(initial, 1, false))
    const { renderer } = await mount(service.remote, controlWith())
    expect(fieldInput(renderer, 'proxyUrl').props.disabled).toBe(true)
    expect(modelControl(renderer, 'enabled', 'vertex-ai-gemini-3-pro').props.disabled).toBe(true)
    expect(button(renderer, '应用更改').props.disabled).toBe(true)
    expect(renderedText(renderer)).toContain('只读设置')
    await act(async () => { service.change(document(initial, 2)) })
    await act(async () => { fieldInput(renderer, 'proxyUrl').props.onChange({ target: { value: 'http://draft.invalid:7888' } }) })
    await act(async () => { service.change(document(initial, 3, false)) })
    expect(fieldInput(renderer, 'proxyUrl').props.value).toBe('http://draft.invalid:7888')
    expect(fieldInput(renderer, 'proxyUrl').props.disabled).toBe(true)
    expect(button(renderer, '应用 1 项更改').props.disabled).toBe(true)
    expect(subtreeText(settingsBar(renderer))).toContain('只读')
    expect(subtreeText(changeScope(renderer))).toContain('出网代理')
    await act(async () => { await button(renderer, '应用 1 项更改').props.onClick() })
    expect(service.mutate).not.toHaveBeenCalled()
  })

  it('preserves edited fields and merges untouched fields after an external update', async () => {
    const id = 'vertex-ai-gemini-3-pro'
    const initial = { proxyUrl: 'http://old:7890', vertexEnabled: true, vertexModels: ['gemini-3-pro'], modelOverrides: { [id]: { target: 'official-pro' } } }
    const service = transport(document(initial))
    const { renderer } = await mount(service.remote, controlWith())
    await act(async () => { modelControl(renderer, 'target', id).props.onChange({ target: { value: 'custom-target' } }) })
    // 外部同时改了代理和同一个模型的官方 ID：草稿里的映射必须保留并提示冲突。
    const external = { ...initial, proxyUrl: 'http://new:7890', modelOverrides: {
      [id]: { target: 'server-target' }, 'aistudio-gemini-4-untouched': { name: 'External edit' },
    } }
    await act(async () => { service.change(document(external, 2)) })
    expect(modelControl(renderer, 'target', id).props.value).toBe('custom-target')
    expect(fieldInput(renderer, 'proxyUrl').props.value).toBe('http://new:7890')
    expect(renderedText(renderer)).toContain('已保留你的输入')
    expect(renderedText(renderer)).toContain('模型列表设置')
    expect(button(renderer, '应用 1 项更改').props.disabled).toBe(false)
    const items = changeScope(renderer).findAllByType('li').map(node => subtreeText(node))
    expect(items).toHaveLength(1)
    expect(items[0]).toContain('Vertex AI：1 个模型')
    expect(items[0]).not.toMatch(/AI Studio|出网代理|External edit|custom-target|server-target/u)
    const expected = { ...external.modelOverrides, [id]: { target: 'custom-target' } }
    service.set(document({ ...external, modelOverrides: expected }, 3))
    await act(async () => { await button(renderer, '应用 1 项更改').props.onClick() })
    expect(service.mutate).toHaveBeenCalledWith('google-one', [{ op: 'set', path: ['modelOverrides'], value: expected }], 2)
    expect(button(renderer, '应用更改').props.disabled).toBe(true)
  })

  it('ignores an old settings request that resolves after the latest revision', async () => {
    const service = transport()
    const first = deferred<SettingsDocument>()
    service.describe.mockImplementationOnce(() => first.promise)
    const { renderer } = await mount(service.remote, controlWith())
    await act(async () => { service.change(document({ proxyUrl: 'http://latest:7890' }, 3)) })
    await act(async () => { first.resolve(document({ proxyUrl: 'http://stale:7890' }, 1)) })
    expect(fieldInput(renderer, 'proxyUrl').props.value).toBe('http://latest:7890')
    expect(button(renderer, '应用更改').props.disabled).toBe(true)
  })

  it('can discard a conflicted draft and restore the latest server settings', async () => {
    const id = 'vertex-ai-gemini-3-pro'
    const service = transport(document({ vertexEnabled: true, vertexModels: ['gemini-3-pro'], modelOverrides: { [id]: { target: 'draft-target' } } }))
    const { renderer } = await mount(service.remote, controlWith())
    await act(async () => { modelControl(renderer, 'target', id).props.onChange({ target: { value: 'custom-target' } }) })
    await act(async () => { service.change(document({ vertexEnabled: true, vertexModels: ['gemini-3-pro'], modelOverrides: { [id]: { target: 'server-target' } } }, 2)) })
    await act(async () => { button(renderer, '放弃更改').props.onClick() })
    expect(modelControl(renderer, 'target', id).props.value).toBe('server-target')
    expect(button(renderer, '应用更改').props.disabled).toBe(true)
    expect(settingsBar(renderer).findAllByType('details')).toHaveLength(0)
    expect(renderedText(renderer)).not.toContain('已保留你的输入')
    expect(service.mutate).not.toHaveBeenCalled()
  })

  it('serializes save clicks and submits only edited fields, including a cleared value', async () => {
    const service = transport(document({ proxyUrl: 'http://proxy:7890' }))
    const saved = deferred<{ ok: boolean; value: undefined }>()
    service.mutate.mockImplementationOnce(() => saved.promise)
    const { renderer } = await mount(service.remote, controlWith())
    await act(async () => { fieldInput(renderer, 'proxyUrl').props.onChange({ target: { value: '' } }) })
    const save = button(renderer, '应用 1 项更改').props.onClick as () => Promise<void>
    await act(async () => { void save(); void save() })
    expect(service.mutate).toHaveBeenCalledTimes(1)
    expect(service.mutate).toHaveBeenCalledWith('google-one', [{ op: 'set', path: ['proxyUrl'], value: '' }], 1)
    expect(button(renderer, '应用中…').props.disabled).toBe(true)
    expect(fieldInput(renderer, 'proxyUrl').props.disabled).toBe(true)
    await act(async () => {
      service.change(document({ proxyUrl: '' }, 2))
      saved.resolve({ ok: true, value: undefined })
    })
    expect(fieldInput(renderer, 'proxyUrl').props.value).toBe('')
    expect(button(renderer, '应用更改').props.disabled).toBe(true)
    expect(settingsBar(renderer).findAllByType('details')).toHaveLength(0)
    expect(subtreeText(settingsBar(renderer))).not.toContain('会话不会被中断')
  })

  it('preserves the draft and refreshes the revision after a rejected mutation', async () => {
    const service = transport(document({ proxyUrl: 'http://old:7890' }))
    service.mutate.mockRejectedValueOnce(new Error('revision conflict: fixture-private-transport-detail'))
    const { renderer } = await mount(service.remote, controlWith())
    await act(async () => { fieldInput(renderer, 'proxyUrl').props.onChange({ target: { value: 'http://mine:7890' } }) })
    service.set(document({ proxyUrl: 'http://other:7890' }, 2))
    await act(async () => { await button(renderer, '应用 1 项更改').props.onClick() })
    expect(fieldInput(renderer, 'proxyUrl').props.value).toBe('http://mine:7890')
    expect(subtreeText(settingsBar(renderer))).toContain('请核对后重新应用')
    expect(renderedText(renderer)).not.toContain('fixture-private-transport-detail')
    expect(renderedText(renderer)).toContain('已保留你的输入')
    expect(button(renderer, '应用 1 项更改').props.disabled).toBe(false)
    service.set(document({ proxyUrl: 'http://mine:7890' }, 3))
    await act(async () => { await button(renderer, '应用 1 项更改').props.onClick() })
    expect(service.mutate.mock.calls[1]?.[2]).toBe(2)
  })

  it('提交遇到非冲突错误时仅展示可操作的提示，不把宿主报错里的敏感值带到界面', async () => {
    const service = transport()
    service.mutate.mockRejectedValueOnce(new Error('fixture-private-error-detail: could not write new setting'))
    const { renderer } = await mount(service.remote)
    await act(async () => { fieldInput(renderer, 'vertexProject').props.onChange({ target: { value: 'fixture-draft-project' } }) })
    await act(async () => { await button(renderer, '应用 1 项更改').props.onClick() })
    const bar = settingsBar(renderer)
    expect(bar.findAllByProps({ role: 'alert' }).some(node => subtreeText(node).includes('请核对设置后直接重新应用'))).toBe(true)
    expect(subtreeText(bar, true)).not.toMatch(/fixture-private-error-detail|fixture-draft-project/u)
    expect(fieldInput(renderer, 'vertexProject').props.value).toBe('fixture-draft-project')
    expect(button(renderer, '应用 1 项更改').props.disabled).toBe(false)
    expect(service.mutate).toHaveBeenCalledTimes(1)
  })

  it('设置加载与保存不等待独立 provider 注册查询', async () => {
    const service = transport(document({ aistudioEnabled: false }))
    const providers = deferred<{ id: string }[]>()
    const remote = { ...service.remote, llm: { listProviders: () => providers.promise } }
    const { renderer } = await mount(remote)
    const enabled = fieldInput(renderer, 'aistudioEnabled')
    expect(enabled.props.disabled).toBe(false)
    await act(async () => { enabled.props.onChange({ target: { checked: true } }) })
    expect(subtreeText(settingsBar(renderer))).not.toContain('旧连接上正在生成的请求可能停止')
    service.set(document({ aistudioEnabled: true }, 2))
    await act(async () => { await button(renderer, '应用 1 项更改').props.onClick() })
    expect(service.mutate).toHaveBeenCalledWith('google-one', [{ op: 'set', path: ['aistudioEnabled'], value: true }], 1)
    await act(async () => { enabled.props.onChange({ target: { checked: false } }) })
    expect(subtreeText(settingsBar(renderer))).toContain('旧连接上正在生成的请求可能停止')
    await act(async () => { providers.resolve([{ id: 'antigravity-acp' }]) })
  })

  it('AI Studio 同引用换 key 成功后立即隐藏旧目录与掩码，待新结果再展示', async () => {
    const service = transport(document({ aistudioEnabled: true }))
    const newModels = deferred<unknown>()
    const newKey = deferred<unknown>()
    let changed = false
    const control = vi.fn(async (method: string) => {
      if (method === 'models') return changed ? newModels.promise : { status: 'ok', models: [{ id: 'aistudio-gemini-4-old', name: 'Old model' }] }
      if (method === 'keyStatus') return changed ? newKey.promise : { status: 'ok', configured: true, writable: true, masked: 'old-mask' }
      if (method === 'setKey') { changed = true; return { status: 'ok' } }
      return { status: 'unconfigured' }
    })
    const { renderer } = await mount(service.remote, undefined, control)
    await act(async () => { button(renderer, 'AI Studio').props.onClick() })
    const current = () => JSON.stringify(renderer.toJSON())
    expect(current()).toContain('4 Old')
    expect(current()).toContain('old-mask')
    const keyInput = renderer.root.findByProps({ 'aria-label': 'AI Studio API key' })
    await act(async () => { keyInput.props.onChange({ target: { value: 'synthetic-new-key' } }) })
    await act(async () => { button(renderer, '保存密钥（立即生效）').props.onClick() })
    expect(current()).not.toContain('4 Old')
    expect(current()).not.toContain('old-mask')
    expect(control).toHaveBeenCalledWith('models', { force: true })
    await act(async () => {
      newModels.resolve({ status: 'ok', models: [{ id: 'aistudio-gemini-4-new', name: 'Fresh model' }] })
      newKey.resolve({ status: 'ok', configured: true, writable: true, masked: 'new-mask' })
    })
    expect(current()).toContain('4 New')
    expect(current()).toContain('new-mask')
    expect(current()).not.toContain('synthetic-new-key')
  })

  it('AI Studio 即时密钥既不进入应用范围也不能被撤销，保存后只显示掩码', async () => {
    const service = transport(document({ aistudioEnabled: true, aistudioCredentialRef: 'AISTUDIO_API_KEY', modelOverrides: { 'aistudio-gemini-3-pro': { name: 'Gemini 3 Pro（长）' } } }))
    const control = vi.fn(async (method: string) => method === 'account' ? { state: 'idle', message: 'ready' } : { status: 'ok', models: [] })
    const aistudioControl = vi.fn(async (method: string) => {
      if (method === 'models') return { status: 'ok', models: [
        { id: 'aistudio-gemini-3.8-flash', name: 'Gemini 3.8 Flash', inputModalities: ['text'], contextWindow: 1048576 },
        { id: 'aistudio-gemini-3-pro', name: 'Gemini 3 Pro', inputModalities: ['text'] },
      ] }
      if (method === 'keyStatus') return { status: 'ok', configured: true, writable: true, masked: 'AIza…xxxx' }
      if (method === 'setKey') return { status: 'ok' }
      return undefined
    })
    const { renderer } = await mount(service.remote, control, aistudioControl)
    await act(async () => { await button(renderer, 'AI Studio').props.onClick() })
    await act(async () => {})
    // 独立模型表：aistudio- 目录行在场，显示名覆盖生效。
    expect(modelControl(renderer, 'enabled', 'aistudio-gemini-3.8-flash')).toBeDefined()
    expect(modelControl(renderer, 'name', 'aistudio-gemini-3-pro').props.value).toBe('Gemini 3 Pro（长）')
    // 首期不映射思考档：AI Studio 行无 effort 选择器。
    expect(renderer.root.findAllByProps({ name: 'model-effort-aistudio-gemini-3.8-flash' })).toHaveLength(0)
    // 掩码状态显示已配置。
    expect(renderedText(renderer)).toContain('已配置')
    // 尚未提交的密码只存在密码输入框；普通设置不能提前保存它。
    const secret = 'fixture-only-in-the-password-box'
    const keyInput = renderer.root.findByProps({ 'aria-label': 'AI Studio API key' })
    expect(keyInput.props.type).toBe('password')
    await act(async () => { keyInput.props.onChange({ target: { value: secret } }) })
    expect(button(renderer, '应用更改').props.disabled).toBe(true)
    expect(renderedText(renderer)).toContain('使用旧密钥的生成请求可能停止')
    expect(aistudioControl.mock.calls.filter(([method]) => method === 'setKey')).toHaveLength(0)
    // 普通草稿尚未提交时，明确保存密钥仍立即写一次宿主，不改变草稿计数。
    await act(async () => { modelControl(renderer, 'name', 'aistudio-gemini-3-pro').props.onChange({ target: { value: 'New name' } }) })
    expect(button(renderer, '应用 1 项更改').props.disabled).toBe(false)
    expect(changeScope(renderer).findAllByType('li')).toHaveLength(1)
    expect(subtreeText(settingsBar(renderer), true)).not.toContain(secret)
    await act(async () => { await button(renderer, '保存密钥（立即生效）').props.onClick() })
    expect(aistudioControl).toHaveBeenCalledWith('setKey', { value: secret })
    expect(keyInput.props.value).toBe('')
    expect(renderedText(renderer)).not.toContain(secret)
    expect(renderedText(renderer)).not.toContain('使用旧密钥的生成请求可能停止')
    expect(renderedText(renderer)).toContain('密钥已保存到宿主凭据存储，无需再应用更改。')
    expect(button(renderer, '应用 1 项更改').props.disabled).toBe(false)
    await act(async () => { button(renderer, '放弃更改').props.onClick() })
    expect(modelControl(renderer, 'name', 'aistudio-gemini-3-pro').props.value).toBe('Gemini 3 Pro（长）')
    expect(button(renderer, '应用更改').props.disabled).toBe(true)
    expect(aistudioControl.mock.calls.filter(([method]) => method === 'setKey')).toHaveLength(1)
    expect(service.mutate).not.toHaveBeenCalled()
    expect(renderedText(renderer)).toContain('AIza…xxxx')
  })

  it('原生 Google 参数区分两条线路；保存独立覆盖并展示兼容信息', async () => {
    const ai = 'aistudio-gemini-4-hydrogen'
    const otherAi = 'aistudio-gemini-4-neon'
    const vertex = 'vertex-ai-gemini-4-hydrogen'
    const service = transport(document({ aistudioEnabled: true, vertexEnabled: true, vertexModels: ['gemini-4-hydrogen'] }))
    const aistudio = vi.fn(async (method: string) => method === 'models' ? { status: 'ok', models: [
      { id: ai, name: 'Hydrogen', inputModalities: ['text'], compat: { wireModel: 'gemini-4-hydrogen', protocolMaxOutputTokens: 32000 } },
      { id: otherAi, name: 'Neon', inputModalities: ['text'] },
    ] } : { status: 'ok', configured: true })
    const { renderer } = await mount(service.remote, controlWith(), aistudio)
    await act(async () => { button(renderer, 'AI Studio').props.onClick() })
    const field = (name: string, id: string) => renderer.root.find(node => typeof node.type === 'string' && node.props.name === `model-${name}-${id}`)
    expect(renderedText(renderer)).toContain('Google GenerateContent')
    expect(field('maxTokens', ai).props.max).toBe(32000)
    const tiers = (name: string, id: string) => renderer.root.find(node => node.props['data-name'] === `model-${name}-${id}`).findAllByType('button')
    const tier = (name: string, id: string, value: string) => tiers(name, id).find(node => node.props['data-value'] === value)!
    expect(tiers('reasoningEffort', ai).map(node => node.props['data-value'])).toContain('xhigh')
    // Vertex v1 实测同样接受 4 Hydrogen 的 XHIGH。
    expect(tiers('reasoningEffort', vertex).map(node => node.props['data-value'])).toContain('xhigh')
    // 「默认」段在前且默认按下；与默认相同的档位合并进默认段，不重复出现。
    expect(tiers('reasoningEffort', ai)[0]!.props['aria-pressed']).toBe(true)
    expect(subtreeText(tiers('maxTokens-tiers', ai)[0]!)).toBe('默认（32K）')
    await act(async () => {
      tier('reasoningEffort', ai, 'xhigh').props.onClick()
      modelControl(renderer, 'name', otherAi).props.onChange({ target: { value: 'Private catalog alias' } })
    })
    const overrideRow = () => {
      const rows = changeScope(renderer).findAllByType('li')
      expect(rows).toHaveLength(1)
      return subtreeText(rows[0]!, true)
    }
    await act(async () => { button(renderer, 'Vertex AI').props.onClick() })
    await act(async () => { field('maxTokens', vertex).props.onChange({ target: { value: '8192' } }) })
    expect(overrideRow()).toContain('Vertex AI：1 个模型')
    await act(async () => { field('maxTokens', vertex).props.onChange({ target: { value: '' } }) })
    expect(overrideRow()).toContain('AI Studio：2 个模型')
    expect(overrideRow()).not.toContain('Vertex AI')
    await act(async () => {
      field('maxTokens', vertex).props.onChange({ target: { value: '2048' } })
      field('stop', vertex).props.onBlur({ target: { value: 'private-stop-marker\nend' } })
    })
    const scope = overrideRow()
    for (const label of ['模型列表设置', 'AI Studio：2 个模型', 'Vertex AI：1 个模型']) expect(scope).toContain(label)
    for (const value of ['gemini-4-hydrogen', 'gemini-4-neon', 'Private catalog alias', '2048', 'private-stop-marker', 'xhigh']) expect(scope).not.toContain(value)
    expect(subtreeText(settingsBar(renderer))).not.toMatch(/旧连接|请求可能停止|中断/u)
    await act(async () => { await button(renderer, '应用 1 项更改').props.onClick() })
    expect(service.mutate.mock.calls[0]![1]).toEqual([{ op: 'set', path: ['modelOverrides'], value: {
      [ai]: { reasoningEffort: 'xhigh' }, [otherAi]: { name: 'Private catalog alias' }, [vertex]: { maxTokens: 2048, stop: ['private-stop-marker', 'end'] },
    } }])
    expect(subtreeText(settingsBar(renderer))).toContain('模型设置已应用。')
    expect(subtreeText(settingsBar(renderer))).not.toMatch(/旧连接|请求可能停止|中断/u)
  })

  it('Vertex AI 使用独立目录，将模型列表和逐模型设置一同保存', async () => {
    const id = 'vertex-ai-gemini-4-hydrogen'
    const service = transport(document({ vertexEnabled: true, vertexProject: 'example-project', vertexLocation: 'global',
      vertexModels: ['gemini-4-hydrogen'], modelOverrides: { [id]: { name: 'Hydrogen on Vertex' } } }))
    const { renderer } = await mount(service.remote, controlWith(), undefined, async () => ({ status: 'ok', ids: ['gemini-4-neon'] }))
    const vertex = renderer.root.findByProps({ id: button(renderer, 'Vertex AI').props['aria-controls'] })
    await act(async () => { button(renderer, 'Vertex AI').props.onClick() })
    expect(vertex.props.style.display).toBe('flex')
    expect(modelControl(renderer, 'enabled', id).props.checked).toBe(true)
    expect(modelControl(renderer, 'name', id).props.value).toBe('Hydrogen on Vertex')
    expect(renderer.root.findAllByProps({ name: 'model-effort-' + id })).toHaveLength(0)
    expect(renderer.root.findAllByProps({ name: 'vertexModels' })).toHaveLength(0)
    await act(async () => { await button(renderer, '拉取模型').props.onClick() })
    await act(async () => { modelControl(renderer, 'enabled', id).props.onChange({ target: { checked: false } }) })
    expect(modelControl(renderer, 'enabled', 'vertex-ai-gemini-4-neon').props.checked).toBe(true)
    await act(async () => { await button(renderer, '应用 2 项更改').props.onClick() })
    expect(service.mutate.mock.calls[0]![1]).toEqual(expect.arrayContaining([
      { op: 'set', path: ['vertexModels'], value: ['gemini-4-hydrogen', 'gemini-4-neon'] },
      { op: 'set', path: ['modelOverrides'], value: { [id]: { enabled: false, name: 'Hydrogen on Vertex' } } },
    ]))
  })

  it.each(['aistudio', 'vertex'])('模型表规则适用于 %s，按启用排序并保留原行实例', async (route) => {
    const prefix = route === 'aistudio' ? 'aistudio-' : 'vertex-ai-'
    const old = 'gemini-2.5-flash'
    const manual = 'gemini-2.0-pro'
    const fresh = 'gemini-4-flash-lite'
    const hidden = 'gemini-4-pro'
    const nonchat = 'gemini-4-image'
    const supplemental = 'gemini-4-embedding'
    const models = [old, manual, fresh, hidden, nonchat].map(id => ({ id: prefix + id, name: prefix + id }))
    const service = transport(document({ aistudioEnabled: route === 'aistudio', vertexEnabled: route === 'vertex',
      vertexModels: [old, manual, fresh, hidden, nonchat], modelOverrides: {
        [prefix + manual]: { enabled: true, name: 'Chosen legacy' }, [prefix + hidden]: { enabled: false }, [prefix + supplemental]: { enabled: true },
      } }))
    const aistudioControl = async (method: string) => method === 'models' ? { status: 'ok', models } : { status: 'ok', configured: true, writable: true }
    const control = controlWith()
    const { renderer } = await mount(service.remote, control, aistudioControl)
    const page = renderer.root.findByProps({ id: button(renderer, route === 'aistudio' ? 'AI Studio' : 'Vertex AI').props['aria-controls'] })
    const toggles = () => page.findAllByType('input').filter(node => String(node.props.name).startsWith('model-enabled-'))
    expect(toggles().slice(0, 2).map(node => node.props.name)).toEqual([`model-enabled-${prefix + manual}`, `model-enabled-${prefix + fresh}`])
    expect(toggles().find(node => node.props.name === `model-enabled-${prefix + fresh}`)?.props['aria-label']).toBe('4 Flash-Lite')
    expect(toggles().map(node => node.props.name)).not.toContain(`model-enabled-${prefix + nonchat}`)
    expect(toggles().map(node => node.props.name)).not.toContain(`model-enabled-${prefix + supplemental}`)
    expect(page.findAllByProps({ className: 'agy-model-legacy' }).length).toBeGreaterThanOrEqual(2)
    const oldToggle = page.findByProps({ name: `model-enabled-${prefix + old}` })
    const oldInput = page.findByProps({ name: `model-name-${prefix + old}` })
    expect(oldToggle.props.checked).toBe(false)
    const doc = { activeElement: null as object | null, body: {} }
    const focused = { isConnected: true, ownerDocument: doc, focus: vi.fn() }
    doc.activeElement = focused
    await act(async () => {
      oldToggle.props.onChange({ currentTarget: focused, target: { checked: true } })
      doc.activeElement = doc.body
    })
    expect(focused.focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(toggles()[0]).toBe(oldToggle)
    expect(page.findByProps({ name: `model-name-${prefix + old}` })).toBe(oldInput)
    await act(async () => { page.findByProps({ 'aria-label': '搜索模型' }).props.onChange({ target: { value: 'Chosen legacy' } }) })
    expect(toggles().map(node => node.props.name)).toEqual([`model-enabled-${prefix + manual}`])
    await act(async () => { await button(renderer, '应用 1 项更改').props.onClick() })
    expect(service.mutate.mock.calls[0]![1]).toEqual([{ op: 'set', path: ['modelOverrides'], value: {
      [prefix + old]: { enabled: true }, [prefix + manual]: { enabled: true, name: 'Chosen legacy' },
      [prefix + hidden]: { enabled: false }, [prefix + supplemental]: { enabled: true },
    } }])
  })

  it('模型离开当前筛选时把焦点移到下一项或筛选控件', async () => {
    const service = transport(document({ vertexEnabled: true, vertexModels: ['gemini-4-hydrogen', 'gemini-4-neon'] }))
    const { Card } = loadCard()
    const doc = { body: {}, activeElement: null as object | null }
    const first = { isConnected: true, ownerDocument: doc, focus: vi.fn() }
    const next = { isConnected: true, ownerDocument: doc, focus: vi.fn() }
    const filter = { focus: vi.fn() }
    const list = { querySelectorAll: () => [first, next].filter(item => item.isConnected) }
    let renderer!: ReactTestRenderer
    await act(async () => {
      renderer = create(React.createElement(Card, { remote: service.remote }), { createNodeMock: node => {
        if (node.props.role === 'list') return list
        if (node.props['aria-label'] === '筛选模型') return filter
        return null
      } })
    })
    renderers.push(renderer)
    await act(async () => { button(renderer, 'Vertex AI').props.onClick() })
    const page = renderer.root.findByProps({ id: button(renderer, 'Vertex AI').props['aria-controls'] })
    await act(async () => { page.findByProps({ 'aria-label': '筛选模型' }).props.onChange({ target: { value: 'enabled' } }) })
    expect(button(renderer, '隐藏筛选结果').props.disabled).toBe(false)
    for (const [id, node] of [['hydrogen', first], ['neon', next]] as const) {
      doc.activeElement = node
      await act(async () => {
        modelControl(renderer, 'enabled', `vertex-ai-gemini-4-${id}`).props.onChange({ currentTarget: node, target: { checked: false } })
        node.isConnected = false
        doc.activeElement = doc.body
      })
      expect(page.findAllByProps({ name: `model-enabled-vertex-ai-gemini-4-${id}` })).toHaveLength(0)
    }
    expect(next.focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(filter.focus).toHaveBeenCalledWith({ preventScroll: true })
    expect(button(renderer, '隐藏筛选结果').props.disabled).toBe(true)
  })

  it('Vertex 拉取不自动调用、不自动保存；空范围可拉取并保留已有模型', async () => {
    const service = transport(document({ vertexModels: ['gemini-manual'], modelOverrides: { 'vertex-ai-gemini-manual': { name: 'Custom' } } }))
    const pending = deferred<unknown>()
    const read = vi.fn().mockReturnValue(pending.promise)
      .mockResolvedValueOnce({ status: 'error', message: 'AUTH: test ADC unavailable' })
      .mockResolvedValueOnce({ status: 'ok', ids: [] })
    const { renderer } = await mount(service.remote, undefined, undefined, read)
    await act(async () => { button(renderer, 'Vertex AI').props.onClick() })
    expect(read).not.toHaveBeenCalled()
    expect(fieldInput(renderer, 'vertexLocation').props.value).toBe('')
    expect(button(renderer, '拉取模型').props.disabled).toBe(false)
    await act(async () => { await button(renderer, '拉取模型').props.onClick() })
    expect(renderedText(renderer)).toContain('AUTH: test ADC unavailable')
    await act(async () => { await button(renderer, '拉取模型').props.onClick() })
    expect(renderedText(renderer)).toContain('发布商目录未返回 Gemini 模型。')
    expect(modelControl(renderer, 'name', 'vertex-ai-gemini-manual').props.value).toBe('Custom')
    await act(async () => { void button(renderer, '拉取模型').props.onClick() })
    expect(button(renderer, '拉取模型').props.disabled).toBe(true)
    await act(async () => { pending.resolve({ status: 'ok', ids: [' gemini-catalog ', 'gemini-catalog', 'gemini-manual', 'invalid'] }) })
    expect(modelControl(renderer, 'enabled', 'vertex-ai-gemini-catalog')).toBeDefined()
    expect(modelControl(renderer, 'name', 'vertex-ai-gemini-manual').props.value).toBe('Custom')
    expect(service.mutate).not.toHaveBeenCalled()
    expect(read.mock.calls).toEqual(Array.from({ length: 3 }, () => [{ project: '', location: '' }]))
    const row = changeScope(renderer).find(node => node.type === 'li')
    expect(subtreeText(row)).toContain('Vertex AI 模型列表')
    expect(subtreeText(row, true)).not.toMatch(/gemini-manual|gemini-catalog|Custom/u)
    expect(subtreeText(settingsBar(renderer))).not.toMatch(/旧连接|请求可能停止|中断/u)
    await act(async () => { await button(renderer, '应用 1 项更改').props.onClick() })
    expect(service.mutate).toHaveBeenCalledWith('google-one', [{ op: 'set', path: ['vertexModels'], value: ['gemini-manual', 'gemini-catalog'] }], 1)
  })

  it('Vertex 首屏先展示本机今日用量和费用，展开本地明细与联网查配额是独立操作', async () => {
    const service = transport(document({ vertexEnabled: true, vertexProject: 'fixture-project', vertexLocation: 'global', vertexModels: ['gemini-3.7-flash'] }))
    const counts = { requests: 2, inputTokens: 1000, outputTokens: 500, reasoningTokens: 100, totalTokens: 1600, reportedRequests: 1 }
    const usage = {
      status: 'ok', pacificDay: '2026-11-29', since: '2026-11-29T00:00:00.000Z', minute: counts, today: counts,
      models: [{ model: 'gemini-3.7-flash', minute: counts, today: counts }],
      cost: { currency: 'USD', total: 0.012, models: [{ model: 'gemini-3.7-flash', cost: 0.012 }], missing: [] },
      last429: { at: '2026-11-29T12:00:00.000Z', source: 'http', model: 'gemini-3.7-flash', retryAfterMs: 2500, quotaId: '/min/project/base_model', quotaValue: '600' },
    }
    const quotas = {
      status: 'ok', fetchedAt: '2026-11-29T12:00:00.000Z',
      metrics: [{ metric: 'aiplatform.googleapis.com/global_generate_content_requests_per_minute_per_project_per_base_model', displayName: 'Global generate content requests', unit: '1/min/{project}/{base_model}', limits: [{ value: 600 }, { value: 600, dimensions: { base_model: 'gemini-3.7-flash-qcd' } }] }],
      usage: [],
    }
    const pricing = { status: 'ok', fetchedAt: '2026-11-29T12:00:00.000Z', currency: 'USD', source: 'cache', models: {} }
    const readModels = vi.fn(async () => ({ status: 'ok', ids: ['gemini-3.7-flash'] }))
    const readUsage = vi.fn(async () => usage)
    const readQuotas = vi.fn(async () => quotas)
    const readPrices = vi.fn(async (_force: boolean) => pricing)
    const { renderer } = await mount(service.remote, undefined, undefined, readModels, readUsage, readQuotas, readPrices)
    expect(readUsage).not.toHaveBeenCalled()
    expect(readPrices).not.toHaveBeenCalled()
    await act(async () => { await button(renderer, 'Vertex AI').props.onClick() })
    const page = renderer.root.findByProps({ role: 'tabpanel', id: button(renderer, 'Vertex AI').props['aria-controls'] })
    expect(page.props.hidden).toBe(false)
    const sections = ['Vertex AI 用量与费用', 'Vertex AI 连接', 'Vertex AI 模型']
    expect(page.findAllByType('section').map(node => node.props['aria-label']).filter(label => sections.includes(label))).toEqual(sections)
    expect(page.findByProps({ 'aria-label': sections[1] }).findByProps({ name: 'vertexProject' })).toBeDefined()
    expect(page.findByProps({ 'aria-label': sections[2] }).findByProps({ name: 'model-enabled-vertex-ai-gemini-3.7-flash' })).toBeDefined()
    const overview = page.findByProps({ 'aria-label': 'Vertex AI 用量与费用' })
    expect(overview.findAllByType('h3').map(node => node.children.join(''))).toContain('本机今日用量')
    for (const expected of ['已记录 2 次请求', '已知小计：$0.01', '币种：USD', '项目：fixture-project · 区域：global']) expect(subtreeText(overview)).toContain(expected)
    expect(subtreeText(overview)).not.toContain('/min/project/base_model')
    expect(button(renderer, '查看本地明细').props['aria-expanded']).toBe(false)
    expect(page.findAllByProps({ 'aria-label': 'Vertex AI 本地用量' })).toHaveLength(0)
    expect(readUsage).toHaveBeenCalledTimes(1)
    expect(readQuotas).not.toHaveBeenCalled()

    await act(async () => { button(renderer, '查看本地明细').props.onClick() })
    expect(button(renderer, '收起本地明细').props['aria-expanded']).toBe(true)
    const table = page.findByProps({ 'aria-label': 'Vertex AI 本地用量' })
    expect(table.findAllByType('th').map(cell => cell.children.join(''))).toContain('gemini-3.7-flash')
    for (const expected of ['最近一次 429', '/min/project/base_model', '限额值 600']) expect(subtreeText(overview)).toContain(expected)
    expect(readQuotas).not.toHaveBeenCalled()
    await act(async () => { button(renderer, '联网查配额').props.onClick() })
    expect(readQuotas.mock.calls).toEqual([[{ project: 'fixture-project', location: 'global' }, ['gemini-3.7-flash']]])
    for (const expected of ['配额限额（Service Usage）', 'Global generate content requests', 'gemini-3.7-flash-qcd: 600', 'Cloud Monitoring 未返回配额用量数据']) expect(subtreeText(page)).toContain(expected)
    expect(readPrices.mock.calls).toEqual([[false]])
    expect(readModels).not.toHaveBeenCalled()
    expect(service.mutate).not.toHaveBeenCalled()
  })

  it('Vertex 范围编辑后禁止拉取并丢弃旧结果，已保存的新范围可重新拉取', async () => {
    const initial = { vertexProject: 'old-project', vertexLocation: 'global', vertexModels: ['gemini-manual'] }
    const service = transport(document(initial))
    const old = deferred<unknown>()
    const read = vi.fn().mockReturnValueOnce(old.promise).mockResolvedValue({ status: 'ok', ids: ['gemini-fresh'] })
    const { renderer } = await mount(service.remote, undefined, undefined, read)
    await act(async () => { button(renderer, 'Vertex AI').props.onClick() })
    await act(async () => { void button(renderer, '拉取模型').props.onClick() })
    await act(async () => { fieldInput(renderer, 'vertexLocation').props.onChange({ target: { value: 'us-central1' } }) })
    expect(button(renderer, '拉取模型').props.disabled).toBe(true)
    expect(renderedText(renderer)).toContain('请先应用连接更改，再拉取模型。')
    service.set(document({ ...initial, vertexLocation: 'us-central1' }, 2))
    await act(async () => { await button(renderer, '应用 1 项更改').props.onClick() })
    await act(async () => { await button(renderer, '拉取模型').props.onClick() })
    await act(async () => { old.resolve({ status: 'ok', ids: ['gemini-stale'] }) })
    expect(modelControl(renderer, 'enabled', 'vertex-ai-gemini-manual')).toBeDefined()
    expect(modelControl(renderer, 'enabled', 'vertex-ai-gemini-fresh')).toBeDefined()
    expect(renderer.root.findAllByProps({ name: 'model-enabled-vertex-ai-gemini-stale' })).toHaveLength(0)
    expect(read.mock.calls).toEqual([[{ project: 'old-project', location: 'global' }], [{ project: 'old-project', location: 'us-central1' }]])
  })

  it('AI Studio 本地用量显示窗口、0 与未知、最近 429 和官方链接，轮换时丢弃旧返回', async () => {
    const settings = transport(document({ aistudioEnabled: true }))
    const old = deferred<unknown>()
    const sample = {
      status: 'ok', pacificDay: '2026-11-27', storage: 'persistent', minuteTruncated: false,
      minute: { requests: 1, inputTokens: null, reportedRequests: 0 },
      today: { requests: 2, inputTokens: 0, reportedRequests: 1 }, models: [],
      last429: { at: '2026-11-27T12:00:00.000Z', source: 'sse', model: 'gemini-4-argon', retryAfterMs: 1250 },
    }
    let reads = 0
    const control = vi.fn(async (method: string) => {
      if (method === 'usage') {
        reads++
        if (reads === 2) return old.promise
        return reads === 1 ? sample : { status: 'unconfigured' }
      }
      return method === 'keyStatus' ? { status: 'ok', configured: true, writable: true } : { status: 'ok', models: [] }
    })
    const { renderer } = await mount(settings.remote, undefined, control)
    expect(reads).toBe(0)
    await act(async () => { button(renderer, '查看 AI Studio 用量').props.onClick() })
    expect(reads).toBe(1)
    await act(async () => { await button(renderer, 'AI Studio').props.onClick() })
    const current = () => JSON.stringify(renderer.toJSON())
    for (const text of ['每日用量保存在本机', '仅在内存中，重启后不恢复', '上游报告的输入 token。这不是费用或账单', '最近 1 分钟', 'Pacific 今日（2026-11-27）', '上游输入 token 未报告', '0 输入 token', 'SSE · gemini-4-argon', '1.25 秒', 'https://aistudio.google.com/rate-limit', 'https://aistudio.google.com/usage']) expect(current()).toContain(text)
    await act(async () => { void renderer.root.findByProps({ 'aria-label': '刷新 AI Studio 本地用量' }).props.onClick() })
    await act(async () => { settings.change(document({ aistudioEnabled: true, aistudioCredentialRef: 'NEW_KEY' }, 2)) })
    await act(async () => { old.resolve(sample) })
    expect(current()).toContain('配置 API key 后即可查看本地用量。')
    expect(current()).not.toContain('SSE · gemini-4-argon')
  })

  it('AI Studio 凭据引用变化会刷新目录和掩码，并丢弃旧响应', async () => {
    const settings = transport(document({ aistudioEnabled: true, aistudioCredentialRef: 'OLD_KEY' }))
    const oldModels = deferred<unknown>()
    const oldKey = deferred<unknown>()
    let changed = false
    const control = vi.fn(async (method: string) => {
      if (method === 'keyStatus') return changed ? { status: 'ok', configured: true, writable: true, masked: 'new-mask' } : oldKey.promise
      if (method === 'models') return changed ? { status: 'ok', models: [{ id: 'aistudio-gemini-4-new', name: 'Fresh model' }] } : oldModels.promise
      return { status: 'unconfigured' }
    })
    const { renderer } = await mount(settings.remote, undefined, control)
    await act(async () => { button(renderer, 'AI Studio').props.onClick() })
    expect(control.mock.calls.some(([method]) => method === 'models')).toBe(false)
    await act(async () => { void button(renderer, '刷新 AI Studio 模型目录').props.onClick() })
    const reads = control.mock.calls.length
    changed = true
    await act(async () => { settings.change(document({ aistudioEnabled: true, aistudioCredentialRef: 'NEW_KEY' }, 2)) })
    expect(control.mock.calls.slice(reads).map(([method]) => method)).toEqual(expect.arrayContaining(['models', 'keyStatus']))
    await act(async () => {
      oldModels.resolve({ status: 'ok', models: [{ id: 'aistudio-gemini-4-old', name: 'Old model' }] })
      oldKey.resolve({ status: 'ok', configured: true, writable: true, masked: 'old-mask' })
    })
    const rendered = JSON.stringify(renderer.toJSON())
    expect(rendered).toContain('4 New')
    expect(rendered).toContain('new-mask')
    expect(rendered).not.toContain('4 Old')
    expect(rendered).not.toContain('old-mask')
  })

  it('AI Studio 默认仅 4 系开启、启用置顶、显式启用非 4 系落盘', async () => {
    const service = transport(document({ aistudioEnabled: true }))
    const control = vi.fn(async (method: string) => method === 'account' ? { state: 'idle', message: 'ready' } : { status: 'ok', models: [] })
    const aistudioControl = vi.fn(async (method: string) => {
      if (method === 'models') return { status: 'ok', models: [
        { id: 'aistudio-gemini-3.8-flash', name: 'Gemini 3.8 Flash', inputModalities: ['text'] },
        { id: 'aistudio-gemini-4-argon', name: 'Gemini 4 Argon', inputModalities: ['text'] },
        { id: 'aistudio-gemini-2.5-flash', name: 'Gemini 2.5 Flash', inputModalities: ['text'] },
      ] }
      if (method === 'keyStatus') return { status: 'ok', configured: true, writable: true }
      return { status: 'ok' }
    })
    const { renderer } = await mount(service.remote, control, aistudioControl)
    await act(async () => { await button(renderer, 'AI Studio').props.onClick() })
    await act(async () => {})
    const toggles = renderer.root.findAllByProps({ type: 'checkbox' }).filter(node => String(node.props.name).startsWith('model-enabled-aistudio-'))
    // 启用置顶：4 系排第一。
    expect(toggles[0]!.props.name).toBe('model-enabled-aistudio-gemini-4-argon')
    const byId = new Map(toggles.map(node => [node.props.name, node]))
    expect(byId.get('model-enabled-aistudio-gemini-4-argon')!.props.checked).toBe(true)
    expect(byId.get('model-enabled-aistudio-gemini-3.8-flash')!.props.checked).toBe(false)
    expect(byId.get('model-enabled-aistudio-gemini-2.5-flash')!.props.checked).toBe(false)
    // 显式启用非 4 系 → 保存落盘 enabled:true（默认关闭模型的启用必须落盘）。
    await act(async () => { byId.get('model-enabled-aistudio-gemini-3.8-flash')!.props.onChange({ target: { checked: true } }) })
    await act(async () => { await button(renderer, '应用 1 项更改').props.onClick() })
    const ops = service.mutate.mock.calls.at(-1)![1] as Array<{ path: string[]; value: Record<string, unknown> }>
    const overrides = ops.find(op => op.path[0] === 'modelOverrides')!.value
    expect(overrides['aistudio-gemini-3.8-flash']).toMatchObject({ enabled: true })
    // 4 系默认开启不写 enabled:true（默认值不落盘）。
    expect(overrides['aistudio-gemini-4-argon']).toBeUndefined()
  })
})

describe('model list UX (aligned with Unified Router)', () => {
  it('行内显示上游默认摘要与自定义标签，参数面板默认收起并可展开', async () => {
    const id = 'vertex-ai-gemini-4-hydrogen'
    const service = transport(document({ vertexEnabled: true, vertexModels: ['gemini-4-hydrogen', 'gemini-4-neon'],
      modelOverrides: { [id]: { maxTokens: 8192, name: 'Hydrogen' } } }))
    const { renderer } = await mount(service.remote)
    await act(async () => { button(renderer, 'Vertex AI').props.onClick() })
    const row = renderer.root.findAllByProps({ role: 'listitem' }).find(node => node.findAllByProps({ name: `model-enabled-${id}` }).length)!
    expect(subtreeText(row.findByProps({ className: 'agy-model-defaults' }))).toMatch(/^上下文 .+ · 输出 .+/u)
    expect(subtreeText(row)).toContain('自定义 输出 8K')
    expect(subtreeText(row)).toContain('已改名')
    const toggle = row.findByProps({ 'aria-label': 'Hydrogen 的参数' })
    const editor = row.findByProps({ id: toggle.props['aria-controls'] })
    expect(toggle.props['aria-expanded']).toBe(false)
    expect(editor.props.hidden).toBe(true)
    await act(async () => { toggle.props.onClick() })
    expect(toggle.props['aria-expanded']).toBe(true)
    expect(editor.props.hidden).toBe(false)
    expect(subtreeText(toggle)).toBe('收起')
  })

  it('「恢复推荐」只清除开关覆盖，保留名称与参数', async () => {
    const service = transport(document({ vertexEnabled: true, vertexModels: ['gemini-4-hydrogen', 'gemini-2.5-flash'],
      modelOverrides: { 'vertex-ai-gemini-4-hydrogen': { enabled: false, name: 'Keep' }, 'vertex-ai-gemini-2.5-flash': { enabled: true } } }))
    const { renderer } = await mount(service.remote)
    await act(async () => { button(renderer, 'Vertex AI').props.onClick() })
    expect(button(renderer, '恢复推荐').props.disabled).toBe(false)
    await act(async () => { button(renderer, '恢复推荐').props.onClick() })
    expect(modelControl(renderer, 'enabled', 'vertex-ai-gemini-4-hydrogen').props.checked).toBe(true)
    expect(modelControl(renderer, 'enabled', 'vertex-ai-gemini-2.5-flash').props.checked).toBe(false)
    expect(button(renderer, '恢复推荐').props.disabled).toBe(true)
    await act(async () => { await button(renderer, '应用 1 项更改').props.onClick() })
    expect(service.mutate.mock.calls[0]![1]).toEqual([{ op: 'set', path: ['modelOverrides'], value: { 'vertex-ai-gemini-4-hydrogen': { name: 'Keep' } } }])
  })

  it('Vertex 可手动添加与移出模型，移出同时清掉该行设置', async () => {
    const service = transport(document({ vertexEnabled: true, vertexModels: ['gemini-4-hydrogen'],
      modelOverrides: { 'vertex-ai-gemini-4-hydrogen': { name: 'Gone' } } }))
    const { renderer } = await mount(service.remote)
    await act(async () => { button(renderer, 'Vertex AI').props.onClick() })
    const input = renderer.root.findByProps({ 'aria-label': '添加 Vertex 模型 ID' })
    await act(async () => { input.props.onChange({ target: { value: 'image-model' } }) })
    await act(async () => { button(renderer, '添加模型').props.onClick() })
    expect(renderedText(renderer)).toContain('请输入 gemini- 开头的聊天模型 ID。')
    await act(async () => { input.props.onChange({ target: { value: 'models/gemini-4-neon' } }) })
    await act(async () => { button(renderer, '添加模型').props.onClick() })
    expect(modelControl(renderer, 'enabled', 'vertex-ai-gemini-4-neon')).toBeDefined()
    await act(async () => { button(renderer, '移出列表 · Gone').props.onClick() })
    expect(renderer.root.findAllByProps({ name: 'model-enabled-vertex-ai-gemini-4-hydrogen' })).toHaveLength(0)
    await act(async () => { await button(renderer, '应用 2 项更改').props.onClick() })
    expect(service.mutate.mock.calls[0]![1]).toEqual(expect.arrayContaining([
      { op: 'set', path: ['vertexModels'], value: ['gemini-4-neon'] },
      { op: 'set', path: ['modelOverrides'], value: {} },
    ]))
  })

  it('超过一页时分页，搜索回到第一页；「已自定义」筛选只列有覆盖的模型', async () => {
    const ids = Array.from({ length: 18 }, (_, index) => `gemini-4-m${String(index).padStart(2, '0')}`)
    const service = transport(document({ vertexEnabled: true, vertexModels: ids, modelOverrides: { 'vertex-ai-gemini-4-m17': { temperature: 0.5 } } }))
    const { renderer } = await mount(service.remote)
    await act(async () => { button(renderer, 'Vertex AI').props.onClick() })
    const toggles = () => renderer.root.findAllByType('input').filter(node => String(node.props.name).startsWith('model-enabled-vertex-ai-'))
    expect(toggles()).toHaveLength(15)
    expect(renderedText(renderer)).toContain('1 / 2')
    await act(async () => { button(renderer, '下一页').props.onClick() })
    expect(toggles()).toHaveLength(3)
    await act(async () => { renderer.root.findByProps({ 'aria-label': '筛选模型' }).props.onChange({ target: { value: 'custom' } }) })
    expect(toggles().map(node => node.props.name)).toEqual(['model-enabled-vertex-ai-gemini-4-m17'])
    expect(renderer.root.findAllByProps({ 'aria-label': '模型分页' })).toHaveLength(0)
  })

  it('AI Studio 不在目录的残留设置可一键清除', async () => {
    const service = transport(document({ aistudioEnabled: true, modelOverrides: { 'aistudio-gemini-ghost': { name: 'Ghost' } } }))
    const control = async (method: string) => method === 'models' ? { status: 'ok', models: [] } : { status: 'ok', configured: true, writable: true }
    const { renderer } = await mount(service.remote, undefined, control)
    expect(renderedText(renderer)).toContain('不在目录')
    await act(async () => { button(renderer, '清除残留设置 · Ghost').props.onClick() })
    await act(async () => { await button(renderer, '应用 1 项更改').props.onClick() })
    expect(service.mutate.mock.calls[0]![1]).toEqual([{ op: 'set', path: ['modelOverrides'], value: {} }])
  })
})

it('AUDIT: registered AI Studio must not show route unregistered', async () => {
  const service = transport(document({ aistudioEnabled: true }))
  service.remote.llm.listProviders = async () => [{ id: 'aistudio' }]
  const { renderer } = await mount(service.remote)
  expect(renderedText(renderer)).toContain('AI Studio · 已注册')
  expect(renderedText(renderer)).not.toContain('路由未注册')
  await act(async () => { button(renderer, 'Vertex AI').props.onClick() })
  expect(renderedText(renderer)).toContain('Vertex AI · 已关闭')
})

it('distinguishes checking, unavailable, missing and read-only AI Studio credentials', async () => {
  const service = transport(document({}))
  const key = deferred<unknown>()
  const readStatus = vi.fn()
    .mockReturnValueOnce(key.promise)
    .mockResolvedValueOnce({ status: 'ok', configured: false, writable: true })
    .mockResolvedValue({ status: 'ok', configured: true, writable: false, masked: '••••1234', source: 'env' })
  const control = vi.fn(async (method: string) => method === 'keyStatus' ? readStatus() : { status: 'ok', models: [] })
  const { renderer } = await mount(service.remote, undefined, control)
  expect(readStatus.mock.calls).toEqual([[]])
  expect(renderedText(renderer)).toContain('正在读取凭据状态')
  expect(renderedText(renderer)).not.toContain('尚未配置 API key')
  await act(async () => { key.reject(new Error('private storage detail')) })
  expect(renderedText(renderer)).toContain('无法读取凭据状态')
  expect(renderedText(renderer)).not.toContain('private storage detail')
  await act(async () => { await button(renderer, '重查凭据').props.onClick() })
  expect(renderedText(renderer)).toContain('尚未配置 API key')
  expect(button(renderer, '刷新 AI Studio 模型目录').props.disabled).toBe(true)
  expect(control.mock.calls.map(([method]) => method)).not.toContain('models')
  const input = () => renderer.root.findByProps({ 'aria-label': 'AI Studio API key' })
  await act(async () => { input().props.onChange({ target: { value: 'fixture-key-not-for-new-reference' } }) })
  expect(button(renderer, '保存密钥（立即生效）').props.disabled).toBe(false)
  await act(async () => { fieldInput(renderer, 'aistudioCredentialRef').props.onChange({ target: { value: 'NEW_REF' } }) })
  expect(renderedText(renderer)).toContain('请先应用凭据引用名的更改')
  expect(button(renderer, '保存密钥（立即生效）').props.disabled).toBe(true)
  await act(async () => { button(renderer, '保存密钥（立即生效）').props.onClick() })
  expect(control.mock.calls.map(([method]) => method)).not.toContain('setKey')
  service.set(document({ aistudioCredentialRef: 'NEW_REF' }, 2))
  await act(async () => { await button(renderer, '应用 1 项更改').props.onClick() })
  expect(renderedText(renderer)).toContain('••••1234')
  expect(renderedText(renderer)).toContain('当前凭据来源只读')
  expect(renderedText(renderer)).toContain('宿主环境变量')
  expect(input().props.disabled).toBe(true)
  expect(input().props.value).toBe('')
  expect(service.mutate).toHaveBeenCalledWith('google-one', [{ op: 'set', path: ['aistudioCredentialRef'], value: 'NEW_REF' }], 1)
  expect(renderedText(renderer)).not.toContain('fixture-key-not-for-new-reference')
})

it('shows host credential errors and environment file sources in the active desktop language', async () => {
  const settings = transport(document({ aistudioCredentialRef: '   ' }))
  const english = { active: 'en' }
  const { Card } = loadCard(1200, { getSnapshot: () => english, subscribe: () => () => {} })
  const status = vi.fn()
    .mockResolvedValueOnce({ status: 'error', configured: false, writable: false, message: 'AI Studio 凭据设置已变更' })
    .mockResolvedValueOnce({ status: 'ok', configured: true, writable: true, source: 'project-env' })
    .mockResolvedValueOnce({ status: 'ok', configured: true, writable: true, source: 'user-env' })
  const control = (method: string) => method === 'keyStatus' ? status() : Promise.resolve({ status: 'ok', models: [] })
  let renderer!: ReactTestRenderer
  await act(async () => { renderer = create(React.createElement(Card, { remote: settings.remote, aistudioControl: control })) })
  renderers.push(renderer)
  expect(renderedText(renderer)).toContain('AI Studio credential settings changed')
  expect(renderedText(renderer)).not.toContain('凭据设置已变更')
  await act(async () => { await button(renderer, 'Check credentials again').props.onClick() })
  expect(renderedText(renderer)).toContain('Source: project environment file.')
  expect(renderer.root.findByProps({ 'aria-label': 'AI Studio API key' }).props.disabled).toBe(false)
  await act(async () => { button(renderer, 'Vertex AI').props.onClick() })
  await act(async () => { button(renderer, 'AI Studio').props.onClick() })
  expect(renderedText(renderer)).toContain('Source: user environment file.')
})

it('checks the saved Vertex credential source only on request and rejects stale verification and discovery', async () => {
  const path = 'C:/fixture/account.json'
  const initial = { vertexEnabled: true, vertexServiceAccountKey: path }
  const service = transport(document(initial))
  const oldReport = deferred<unknown>()
  const oldCatalog = deferred<unknown>()
  const selected = { mode: 'service-account', source: 'service-account', project: 'fixture-one', location: 'global', state: 'selected' }
  const next = { ...selected, mode: 'gcloud', source: 'gcloud', project: 'fixture-two' }
  const auth = vi.fn().mockResolvedValueOnce(selected).mockReturnValueOnce(oldReport.promise)
    .mockResolvedValueOnce(next).mockResolvedValueOnce({ ...next, state: 'verified' })
  const readModels = vi.fn(() => oldCatalog.promise)
  const { renderer } = await mount(service.remote, undefined, undefined, readModels, undefined, undefined, undefined, auth)
  expect(auth).not.toHaveBeenCalled()
  await act(async () => { button(renderer, 'Vertex AI').props.onClick() })
  expect(fieldInput(renderer, 'vertexAuthMode').props.value).toBe('service-account')
  expect(fieldInput(renderer, 'vertexServiceAccountKey').props.value).toBe(path)
  expect(renderedText(renderer)).toContain('fixture-one')
  expect(auth.mock.calls).toEqual([[{ verify: false }]])
  await act(async () => { button(renderer, '检查凭据').props.onClick(); button(renderer, '拉取模型').props.onClick() })
  await act(async () => { fieldInput(renderer, 'vertexAuthMode').props.onChange({ target: { value: 'gcloud' } }) })
  expect(button(renderer, '检查凭据').props.disabled).toBe(true)
  expect(renderedText(renderer)).toContain('请先应用连接更改，再检查凭据。')
  expect(button(renderer, '拉取模型').props.disabled).toBe(true)
  expect(renderer.root.findAllByProps({ name: 'vertexServiceAccountKey' })).toHaveLength(0)
  await act(async () => { oldReport.resolve({ ...selected, state: 'verified' }); oldCatalog.resolve({ status: 'ok', ids: ['gemini-4-stale'] }) })
  expect(renderedText(renderer)).not.toContain('fixture-one')
  expect(renderedText(renderer)).not.toContain('gemini-4-stale')
  service.set(document({ ...initial, vertexAuthMode: 'gcloud' }, 2))
  await act(async () => { await button(renderer, '应用 1 项更改').props.onClick() })
  expect(service.mutate.mock.calls[0]?.[1]).toEqual([{ op: 'set', path: ['vertexAuthMode'], value: 'gcloud' }])
  expect(renderedText(renderer)).toContain('fixture-two')
  await act(async () => { await button(renderer, '检查凭据').props.onClick() })
  expect(auth.mock.calls).toEqual([[{ verify: false }], [{ verify: true }], [{ verify: false }], [{ verify: true }]])
  expect(renderedText(renderer)).toContain('凭据检查通过')
  await act(async () => { fieldInput(renderer, 'vertexAuthMode').props.onChange({ target: { value: 'service-account' } }) })
  expect(fieldInput(renderer, 'vertexServiceAccountKey').props.value).toBe(path)
})

it('blocks both catalogs while a shared proxy edit is pending', async () => {
  const service = transport(document({ vertexProject: 'fixture', vertexAuthMode: 'environment' }))
  const read = vi.fn(async (method: string) => method === 'keyStatus'
    ? { status: 'ok', configured: true, writable: true } : { status: 'ok', models: [] })
  const { renderer } = await mount(service.remote, undefined, read, vi.fn())
  await act(async () => { fieldInput(renderer, 'proxyUrl').props.onChange({ target: { value: 'http://localhost:8888' } }) })
  expect(button(renderer, '刷新 AI Studio 模型目录').props.disabled).toBe(true)
  expect(renderedText(renderer)).toContain('请先应用连接更改，再拉取模型。')
  await act(async () => { button(renderer, 'Vertex AI').props.onClick() })
  expect(button(renderer, '拉取模型').props.disabled).toBe(true)
  expect(fieldInput(renderer, 'vertexAuthMode').props.value).toBe('environment')
  expect(renderer.root.findAllByProps({ name: 'vertexServiceAccountKey' })).toHaveLength(0)
})

it('supports keyboard navigation and limits the Vertex credential report to its documented fields', async () => {
  const service = transport(document({}))
  const auth = vi.fn(async ({ verify }: { verify: boolean }) => ({
    mode: 'auto', source: 'adc-file', project: 'fixture', location: 'global', state: verify ? 'verified' : 'selected',
    ...(verify ? { accessToken: 'synthetic-secret' } : {}),
  }))
  const { renderer } = await mount(service.remote, undefined, undefined, undefined, undefined, undefined, undefined, auth)
  const focus = vi.fn()
  const event = { key: 'ArrowRight', preventDefault: vi.fn(), currentTarget: { parentElement: { querySelectorAll: () => [{}, { focus }] } } }
  await act(async () => { button(renderer, 'AI Studio').props.onKeyDown(event) })
  expect(focus).toHaveBeenCalled()
  expect(event.preventDefault).toHaveBeenCalled()
  expect(button(renderer, 'Vertex AI').props['aria-selected']).toBe(true)
  expect(fieldInput(renderer, 'vertexAuthMode').props.value).toBe('auto')
  expect(renderedText(renderer)).toContain('本机默认 ADC 文件')
  await act(async () => { await button(renderer, '检查凭据').props.onClick() })
  expect(renderedText(renderer)).not.toContain('synthetic-secret')
  expect(renderedText(renderer)).not.toContain('凭据检查通过')
  expect(renderedText(renderer)).toContain('无法读取 Vertex AI 凭据状态')
})

it('keeps API and ACP drafts separate, gates enablement on consent, and reconciles external component changes', async () => {
  const host = transport(document())
  const before = { state: 'available', writable: true, revision: '1', enabled: false, singleUser: false, standaloneTool: true, executable: '' }
  const manager = { read: vi.fn().mockResolvedValue(before), save: vi.fn() }
  const { Card } = loadCard()
  let renderer!: ReactTestRenderer
  await act(async () => { renderer = create(React.createElement(Card, { remote: host.remote, acpSettings: manager })) })
  renderers.push(renderer)
  const toggle = async (key: string, checked: boolean) => {
    await act(async () => { fieldInput(renderer, key).props.onChange({ target: { checked } }) })
  }
  const text = async (key: string, value: string) => {
    await act(async () => { fieldInput(renderer, key).props.onChange({ target: { value } }) })
  }
  const click = async (name: string) => { await act(async () => { await button(renderer, name).props.onClick() }) }
  expect(manager.read).not.toHaveBeenCalled()
  await text('proxyUrl', 'http://localhost:8080')
  const focus = vi.fn()
  const event = { key: 'End', preventDefault: vi.fn(), currentTarget: { parentElement: { querySelectorAll: () => [{}, {}, { focus }] } } }
  await act(async () => { button(renderer, 'AI Studio').props.onKeyDown(event) })
  expect(focus).toHaveBeenCalledOnce()
  expect(button(renderer, 'Antigravity ACP').props['aria-selected']).toBe(true)
  expect(manager.read).toHaveBeenCalledTimes(1)
  expect(settingsBar(renderer).props.style.display).toBe('none')
  expect(manager.save).not.toHaveBeenCalled()
  expect(renderedText(renderer)).toContain('组件已关闭')
  await toggle('enabled', true)
  expect(button(renderer, '保存 ACP 设置').props.disabled).toBe(true)
  await toggle('singleUser', true)
  await toggle('standaloneTool', false)
  await text('executable', 'relative/path')
  expect(button(renderer, '保存 ACP 设置').props.disabled).toBe(true)
  await text('executable', '/local/agy')
  expect(button(renderer, '保存 ACP 设置').props.disabled).toBe(false)
  manager.read.mockResolvedValueOnce({ state: 'unavailable' })
  await click('刷新组件状态')
  expect(fieldInput(renderer, 'executable').props.value).toBe('/local/agy')
  expect(button(renderer, '保存 ACP 设置').props.disabled).toBe(true)
  await click('AI Studio')
  expect(fieldInput(renderer, 'proxyUrl').props.value).toBe('http://localhost:8080')
  expect(button(renderer, '应用 1 项更改').props.disabled).toBe(false)
  expect(changeScope(renderer).findAllByType('li')).toHaveLength(1)
  expect(subtreeText(changeScope(renderer), true)).not.toMatch(/Antigravity ACP|standaloneTool|\/local\/agy/u)
  // 两份草稿同时存在：应用 Gemini 只写代理，不向组件管理器提交草稿。
  host.set(document({ proxyUrl: 'http://localhost:8080' }, 2))
  await click('应用 1 项更改')
  expect(host.mutate).toHaveBeenCalledTimes(1)
  expect(host.mutate).toHaveBeenCalledWith('google-one', [{ op: 'set', path: ['proxyUrl'], value: 'http://localhost:8080' }], 1)
  expect(manager.save).not.toHaveBeenCalled()
  await text('proxyUrl', 'http://draft.invalid:8081')
  const changed = { ...before, revision: '2', executable: '/external/agy' }
  manager.read.mockResolvedValueOnce(changed)
  await click('Antigravity ACP')
  expect(renderedText(renderer)).toContain('组件配置已在其他位置更改')
  expect(button(renderer, '保存 ACP 设置').props.disabled).toBe(true)
  await click('保留 ACP 草稿')
  const wanted = { enabled: true, singleUser: true, standaloneTool: false, executable: '/local/agy' }
  manager.save.mockResolvedValueOnce({ ...changed, ...wanted, revision: '3' })
  await click('保存 ACP 设置')
  expect(manager.save).toHaveBeenCalledWith(changed, wanted, expect.any(Function))
  expect(renderedText(renderer)).toContain('已确认个人独占')
  expect(renderedText(renderer)).toContain('ACP 组件设置已保存')
  expect(host.mutate).toHaveBeenCalledTimes(1)
  await toggle('enabled', false)
  expect(renderedText(renderer)).toContain('会中断正在执行的 Antigravity 子任务')
  await click('Vertex AI')
  expect(button(renderer, '应用 1 项更改').props.disabled).toBe(false)
  expect(fieldInput(renderer, 'proxyUrl').props.value).toBe('http://draft.invalid:8081')
})

it('renders missing, read-only and guest ACP states and permits disabling a component with a legacy CLI path', async () => {
  const host = transport(document())
  const legacy = { state: 'available', revision: '1', writable: false, executable: 'legacy', singleUser: false, standaloneTool: true, enabled: true }
  const manager = { read: vi.fn().mockResolvedValueOnce({ state: 'missing' }).mockResolvedValueOnce({ ...legacy, outcome: 'readonly' })
    .mockResolvedValueOnce({ state: 'readonly' }).mockResolvedValueOnce({ ...legacy, writable: true }), save: vi.fn() }
  const { Card } = loadCard()
  let renderer!: ReactTestRenderer
  await act(async () => { renderer = create(React.createElement(Card, { remote: host.remote, acpSettings: manager })) })
  renderers.push(renderer)
  const click = async (name: string) => { await act(async () => { await button(renderer, name).props.onClick() }) }
  await click('Antigravity ACP')
  expect(renderedText(renderer)).toContain('没有 Antigravity ACP 组件')
  await click('刷新组件状态')
  expect(fieldInput(renderer, 'executable').props.disabled).toBe(true)
  expect(renderedText(renderer).match(/此 Profile 的组件配置为只读/g)).toHaveLength(1)
  await click('刷新组件状态')
  expect(renderer.root.findAllByProps({ name: 'executable' })).toHaveLength(0)
  await click('刷新组件状态')
  await act(async () => { fieldInput(renderer, 'enabled').props.onChange({ target: { checked: false } }) })
  expect(button(renderer, '保存 ACP 设置').props.disabled).toBe(false)
  expect(manager.save).not.toHaveBeenCalled()
})



it('keeps the last Vertex quota after a failed refresh and labels sample region and time', async () => {
  const service = transport(document({ vertexEnabled: true, vertexProject: 'fixture-project', vertexLocation: 'global' }))
  const read = vi.fn()
    .mockResolvedValueOnce({ status: 'ok', fetchedAt: '2026-11-29T12:00:00Z',
      metrics: [], usage: [{ metric: 'aiplatform.googleapis.com/requests', location: 'asia-east1', endTime: '2026-11-29T11:57:00Z', dimensions: { base_model: 'gemini-4-hydrogen' }, value: 12 }] })
    .mockResolvedValueOnce({ status: 'error', message: 'fixture refresh failed' })
  const { renderer } = await mount(service.remote, undefined, undefined, undefined, undefined, read)
  await act(async () => { button(renderer, 'Vertex AI').props.onClick() })
  expect(read).not.toHaveBeenCalled()
  const checkQuotas = () => button(renderer, '联网查配额')
  await act(async () => { await checkQuotas().props.onClick() })
  expect(renderedText(renderer)).toContain('asia-east1')
  await act(async () => { await checkQuotas().props.onClick() })
  expect(checkQuotas().props.disabled).toBe(false)
  expect(read).toHaveBeenCalledTimes(2)
  const result = renderedText(renderer)
  for (const value of ['asia-east1', '2026-11-29 11:57:00 UTC', '配额上次成功读取', '刷新失败，仍显示上次成功的数据', 'fixture refresh failed']) expect(result).toContain(value)
})

it('keeps the last AI Studio model catalog if a manual refresh fails', async () => {
  const service = transport(document({ aistudioEnabled: true }))
  const control = async (method: string, args?: { force?: boolean }) => method !== 'models' ? { status: 'ok', configured: true, writable: true } : args?.force
    ? { status: 'error', message: 'fixture model refresh failed', models: [] }
    : { status: 'ok', models: [{ id: 'aistudio-gemini-4-neon', name: 'Gemini 4 Neon Long Upstream Label' }] }
  const { renderer } = await mount(service.remote, undefined, control)
  await act(async () => { renderer.root.findByProps({ 'aria-label': '刷新 AI Studio 模型目录' }).props.onClick() })
  const result = renderedText(renderer)
  expect(result).toContain('fixture model refresh failed')
  expect(result).toContain('4 Neon')
  expect(result).toContain('gemini-4-neon')
  expect(renderer.root.findByProps({ className: 'agy-model-id' }).children).toEqual(['gemini-4-neon'])
})

it('AUDIT: changing the saved Vertex project during a quota refresh must ignore the old result', async () => {
  const service = transport(document({ vertexEnabled: true, vertexProject: 'old-project', vertexLocation: 'global' }))
  const old = deferred<unknown>()
  const quota = (label: string) => ({ status: 'ok', fetchedAt: '2026-11-29T12:00:00.000Z',
    metrics: [{metric: label, displayName: label, unit: 'rpm', limits: [{value: 2}]}], usage: [] })
  const read = vi.fn(async (scope: { project: string }) => scope.project === 'old-project' ? old.promise : quota('NEW-PROJECT'))
  const { renderer } = await mount(service.remote, undefined, undefined, undefined, undefined, read)
  await act(async () => { button(renderer, 'Vertex AI').props.onClick() })
  await act(async () => { void button(renderer, '联网查配额').props.onClick() })
  expect(read).toHaveBeenCalledTimes(1)
  await act(async () => { service.change(document({ vertexEnabled: true, vertexProject: 'new-project', vertexLocation: 'global' }, 2)) })
  expect(fieldInput(renderer, 'vertexProject').props.value).toBe('new-project')
  expect(read).toHaveBeenCalledTimes(1) // 换项目不等于同意为新项目联网。
  expect(renderedText(renderer)).toContain('尚未联网查询配额')
  await act(async () => { await button(renderer, '联网查配额').props.onClick() })
  expect(read.mock.calls).toEqual([[{ project: 'old-project', location: 'global' }, undefined], [{ project: 'new-project', location: 'global' }, undefined]])
  expect(renderedText(renderer)).toContain('NEW-PROJECT')
  await act(async () => { old.resolve(quota('OLD-PROJECT')) })
  expect(renderedText(renderer)).not.toContain('OLD-PROJECT')
  expect(renderedText(renderer)).toContain('NEW-PROJECT')
})

describe('本地每日用量与按需价格目录', () => {
  const project = { vertexEnabled: true, vertexProject: 'fixture-project', vertexLocation: 'global' }
  const model = 'gemini-fixture'
  const fetchedAt = '2026-11-29T12:00:00Z'
  const counts = { requests: 2, inputTokens: 37, outputTokens: 4, reasoningTokens: 3, cacheReadTokens: 7, totalTokens: 51, reportedRequests: 1 }
  const empty = { requests: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadTokens: 0, totalTokens: 0, reportedRequests: 0 }
  const sample = { status: 'ok', storage: 'persistent', pacificDay: '2026-11-29', since: fetchedAt, minute: counts, today: counts,
    models: [{ model, minute: counts, today: counts }] }
  const cost = { currency: 'USD', total: 0.125, models: [{ model, cost: 0.125 }], missing: [model], unreportedRequests: 1, unpricedCacheTokens: 7 }
  const prices = { status: 'ok', source: 'cache', currency: 'USD', fetchedAt, models: { [`${model}|global`]: { inputPerMillion: 1 } } }
  const buttonName = (node: ReactTestInstance) => node.props['aria-label'] ?? node.children.join('')
  const namedButton = (r: ReactTestRenderer, label: string) => r.root.find(node => node.type === 'button' && buttonName(node) === label)
  const click = async (r: ReactTestRenderer, label: string) => { await act(async () => { await namedButton(r, label).props.onClick() }) }
  const openVertex = (r: ReactTestRenderer) => click(r, 'Vertex AI')
  const vertexPage = (r: ReactTestRenderer) => r.root.findByProps({ role: 'tabpanel', id: namedButton(r, 'Vertex AI').props['aria-controls'] })
  const usageTimers = (timers: ReturnType<typeof loadCard>['intervals']) => [...timers.values()].filter(timer => timer.delay === 30_000)

  it('首次未启用只显示连接优先的设置；启用草稿不会触发读取，显式历史入口只读本地', async () => {
    const service = transport(document())
    const readModels = vi.fn(), readQuotas = vi.fn()
    const readPrices = vi.fn(async (_force: boolean) => prices)
    const readUsage = vi.fn(async () => ({ ...sample, cost }))
    const { renderer, intervals } = await mount(service.remote, undefined, undefined, readModels, readUsage, readQuotas, readPrices)
    await openVertex(renderer)
    const page = vertexPage(renderer)
    const headings = () => page.findAllByType('h3').map(node => node.children.join(''))
    const actions = () => page.findAllByType('button').map(buttonName)
    expect(headings()).not.toContain('本机今日用量')
    expect(page.findAllByType('section')[0]!.findByProps({ name: 'vertexProject' })).toBeDefined()
    expect(subtreeText(page)).toContain('仅显示本机今天已记录的用量')
    expect(fieldInput(renderer, 'vertexEnabled').props.checked).toBe(false)
    expect(namedButton(renderer, '查看本机历史用量').props['aria-expanded']).toBe(false)
    await act(async () => { fieldInput(renderer, 'vertexEnabled').props.onChange({ target: { checked: true } }) })
    expect(headings()).not.toContain('本机今日用量')
    expect(usageTimers(intervals)).toHaveLength(0)
    expect(readPrices).not.toHaveBeenCalled()
    expect(readUsage).not.toHaveBeenCalled()
    await act(async () => { fieldInput(renderer, 'vertexEnabled').props.onChange({ target: { checked: false } }) })

    await click(renderer, '查看本机历史用量')
    expect(readPrices.mock.calls).toEqual([[false]])
    expect(readUsage).toHaveBeenCalledTimes(1)
    expect(subtreeText(page)).toContain('$0.13')
    for (const label of ['联网查配额', '联网更新价格']) expect(actions()).not.toContain(label)
    await click(renderer, 'AI Studio')
    expect(usageTimers(intervals)).toHaveLength(0)
    await act(async () => { service.change(document(project, 2)) })
    expect(readUsage).toHaveBeenCalledTimes(1)
    await openVertex(renderer)
    expect(headings()).toContain('本机今日用量')
    expect(readPrices.mock.calls).toEqual([[false], [false]])
    expect(readUsage).toHaveBeenCalledTimes(2)
    expect(readQuotas).not.toHaveBeenCalled()
    expect(readModels).not.toHaveBeenCalled()
    expect(service.mutate).not.toHaveBeenCalled()
  })

  it('只读且项目来自宿主时仍能查看：首读、30 秒、手刷与开合明细均不联网或写入', async () => {
    const service = transport(document({ vertexEnabled: true }, 1, false))
    const unexpectedLlm = vi.fn()
    const remote = { ...service.remote, llm: new Proxy(service.remote.llm, { get(target, key) {
      return key === 'listProviders' ? target.listProviders : unexpectedLlm
    } }) }
    const readModels = vi.fn(), readQuotas = vi.fn()
    const readPrices = vi.fn(async (_force: boolean) => prices)
    const full = { ...counts, reportedRequests: counts.requests }
    const readUsage = vi.fn(async () => ({ ...sample, today: full, models: [{ model, minute: full, today: full }],
      cost: { currency: 'USD', total: 0.125, models: [{ model, cost: 0.125 }], missing: [], unpricedCacheTokens: 0 } }))
    const { renderer, intervals } = await mount(remote, undefined, undefined, readModels, readUsage, readQuotas, readPrices)
    expect(readUsage).not.toHaveBeenCalled()
    await openVertex(renderer)
    expect(fieldInput(renderer, 'vertexProject').props.disabled).toBe(true)
    expect(fieldInput(renderer, 'vertexProject').props.value).toBe('')
    const summary = subtreeText(vertexPage(renderer))
    expect(summary).toContain('项目：继承宿主 · 区域：继承宿主')
    expect(summary).toContain('今日费用估算：$0.13')
    expect(namedButton(renderer, '刷新本地用量').props.disabled).toBe(false)
    const expectLocal = (calls: number) => {
      expect(readPrices.mock.calls).toEqual(Array.from({ length: calls }, () => [false]))
      expect(readUsage).toHaveBeenCalledTimes(calls)
      expect(readQuotas).not.toHaveBeenCalled()
      expect(readModels).not.toHaveBeenCalled()
      expect(unexpectedLlm).not.toHaveBeenCalled() // 除了只读的 provider 注册状态，不得调用任何模型方法。
      expect(service.mutate).not.toHaveBeenCalled()
    }
    expectLocal(1)
    const timers = usageTimers(intervals)
    expect(timers).toHaveLength(1)
    await act(async () => { timers[0]!.callback() })
    expectLocal(2)
    await click(renderer, '刷新本地用量')
    expectLocal(3)
    await click(renderer, '查看本地明细')
    expect(renderer.root.findByProps({ 'aria-label': 'Vertex AI 本地用量' }).type).toBe('table')
    await click(renderer, '收起本地明细')
    expect(renderer.root.findAllByProps({ 'aria-label': 'Vertex AI 本地用量' })).toHaveLength(0)
    expectLocal(3)
    await click(renderer, 'AI Studio')
    expect(usageTimers(intervals)).toHaveLength(0)
    await openVertex(renderer)
    expectLocal(4)
  })

  it('联网按钮必须完成激活；焦点、指针经过或按下不会预取，连点也只发一次', async () => {
    const service = transport(document(project))
    const quota = deferred<unknown>(), network = deferred<unknown>()
    const readQuotas = vi.fn(() => quota.promise)
    const readPrices = vi.fn(async (force: boolean) => force ? network.promise : prices)
    const readUsage = vi.fn(async () => sample)
    const { renderer, intervals } = await mount(service.remote, undefined, undefined, undefined, readUsage, readQuotas, readPrices)
    await openVertex(renderer)
    for (const label of ['联网查配额', '联网更新价格']) {
      const props = namedButton(renderer, label).props
      expect(props.disabled).toBe(false)
      const event = { button: 0, pointerType: 'mouse', preventDefault: vi.fn(), stopPropagation: vi.fn() }
      await act(async () => { for (const handler of ['onFocus', 'onMouseEnter', 'onPointerEnter', 'onPointerOver', 'onPointerDown', 'onMouseDown']) props[handler]?.(event) })
    }
    expect(readQuotas).not.toHaveBeenCalled()
    expect(readPrices.mock.calls).toEqual([[false]])
    const check = namedButton(renderer, '联网查配额').props.onClick
    await act(async () => { void check(); void check() })
    expect(readQuotas).toHaveBeenCalledTimes(1)
    expect(readPrices.mock.calls).toEqual([[false]])
    expect(readUsage).toHaveBeenCalledTimes(1)
    expect(namedButton(renderer, '联网更新价格').props.disabled).toBe(false)
    const update = namedButton(renderer, '联网更新价格').props.onClick
    await act(async () => { void update(); void update() })
    expect(readPrices.mock.calls).toEqual([[false], [true]])
    expect(readQuotas).toHaveBeenCalledTimes(1)
    await act(async () => { quota.resolve({ status: 'ok', fetchedAt, metrics: [], usage: [] }); network.resolve(prices) })
    expect(readUsage).toHaveBeenCalledTimes(2) // 新单价只重算本地费用。
    // 点过联网操作不等于授权以后的定时、手动及展开刷新重新联网。
    await act(async () => { usageTimers(intervals)[0]!.callback() })
    await click(renderer, '刷新本地用量')
    await click(renderer, '查看本地明细')
    await click(renderer, '收起本地明细')
    expect(readPrices.mock.calls).toEqual([[false], [true], [false], [false]])
    expect(readUsage).toHaveBeenCalledTimes(4)
    expect(readQuotas).toHaveBeenCalledTimes(1)
    expect(service.mutate).not.toHaveBeenCalled()
  })

  it('切出再回到同一保存范围也重读本地，不复活离页前的用量或查配额回包', async () => {
    const oldUsage = deferred<unknown>(), oldQuota = deferred<unknown>()
    const readUsage = vi.fn().mockReturnValueOnce(oldUsage.promise).mockResolvedValue({ ...sample, cost })
    const okQuota = (label: string) => ({ status: 'ok', fetchedAt, usage: [],
      metrics: [{ metric: label, displayName: label, unit: 'rpm', limits: [{ value: 10 }] }] })
    const readQuotas = vi.fn().mockReturnValueOnce(oldQuota.promise).mockResolvedValue(okQuota('FRESH-SAMPLE'))
    const readPrices = vi.fn(async (_force: boolean) => prices)
    const { renderer, intervals } = await mount(transport(document(project)).remote, undefined, undefined, undefined, readUsage, readQuotas, readPrices)
    await openVertex(renderer)
    await act(async () => { void namedButton(renderer, '联网查配额').props.onClick() })
    await click(renderer, 'AI Studio')
    expect(usageTimers(intervals)).toHaveLength(0)
    await openVertex(renderer)
    expect(readQuotas).toHaveBeenCalledTimes(1)
    await click(renderer, '联网查配额')
    expect(subtreeText(vertexPage(renderer))).toContain('FRESH-SAMPLE')
    await act(async () => { oldUsage.resolve({ ...sample, cost: { ...cost, total: 8.76 } }); oldQuota.resolve(okQuota('STALE-SAMPLE')) })
    const text = subtreeText(vertexPage(renderer))
    expect(text).toContain('$0.13')
    expect(text).toContain('FRESH-SAMPLE')
    for (const stale of ['$8.76', 'STALE-SAMPLE']) expect(text).not.toContain(stale)
    expect(readPrices.mock.calls).toEqual([[false], [false]])
    expect(readUsage).toHaveBeenCalledTimes(2)
    expect(readQuotas).toHaveBeenCalledTimes(2)
  })

  it('范围变脏即撤下旧读数；脏草稿回切不读取，保存后的范围不会被旧用量、价格或配额回包覆盖', async () => {
    const service = transport(document(project))
    const oldUsage = deferred<unknown>(), oldQuota = deferred<unknown>(), oldPrice = deferred<unknown>()
    const readUsage = vi.fn().mockResolvedValueOnce({ ...sample, cost }).mockReturnValueOnce(oldUsage.promise)
      .mockResolvedValue({ ...sample, cost: { ...cost, total: 1.23 } })
    const readPrices = vi.fn(async (force: boolean) => force ? oldPrice.promise : prices)
    const readQuotas = vi.fn(() => oldQuota.promise)
    const { renderer, intervals } = await mount(service.remote, undefined, undefined, undefined, readUsage, readQuotas, readPrices)
    const text = () => subtreeText(vertexPage(renderer))
    await openVertex(renderer)
    expect(text()).toContain('$0.13')
    await act(async () => { void namedButton(renderer, '刷新本地用量').props.onClick() })
    await act(async () => { void namedButton(renderer, '联网更新价格').props.onClick(); void namedButton(renderer, '联网查配额').props.onClick() })
    expect(readUsage).toHaveBeenCalledTimes(2)
    expect(readPrices.mock.calls).toEqual([[false], [false], [true]])
    expect(readQuotas).toHaveBeenCalledTimes(1)
    await act(async () => { fieldInput(renderer, 'vertexLocation').props.onChange({ target: { value: 'us-central1' } }) })
    expect(text()).not.toContain('$0.13')
    expect(text()).toContain('应用连接更改后可读取用量')
    expect(usageTimers(intervals)).toHaveLength(0)
    await click(renderer, 'AI Studio')
    await openVertex(renderer)
    expect(fieldInput(renderer, 'vertexLocation').props.value).toBe('us-central1')
    expect(usageTimers(intervals)).toHaveLength(0)
    const page = vertexPage(renderer)
    for (const action of ['刷新本地用量', '联网查配额', '联网更新价格']) expect(page.findAllByType('button').map(buttonName)).not.toContain(action)
    expect(readUsage).toHaveBeenCalledTimes(2)
    expect(readPrices.mock.calls).toEqual([[false], [false], [true]])
    // 模拟服务端发布相同草稿的新修订；本流程不调用保存或隐式写设置。
    await act(async () => { service.change(document({ ...project, vertexLocation: 'us-central1' }, 2)) })
    expect(text()).toContain('$1.23')
    expect(text()).toContain('尚未联网查询配额')
    await act(async () => {
      oldQuota.resolve({ status: 'error', message: 'STALE-QUOTA' })
      oldPrice.resolve({ ...prices, fetchedAt: '2026-01-07T00:00:00Z' })
      oldUsage.resolve({ ...sample, cost: { ...cost, total: 99.99 } })
    })
    expect(text()).toContain('$1.23')
    for (const stale of ['STALE-QUOTA', '2026-01-07', '$99.99', '$0.13']) expect(text()).not.toContain(stale)
    expect(readPrices.mock.calls).toEqual([[false], [false], [true], [false]])
    expect(readUsage).toHaveBeenCalledTimes(3)
    expect(readQuotas).toHaveBeenCalledTimes(1)
    expect(service.mutate).not.toHaveBeenCalled()
  })

  it('英文读屏提示区分内存退化、部分估算、过期与价格缓存写盘失败，并保留明确的价格操作', async () => {
    const en = { active: 'en' }
    const { Card } = loadCard(375, { getSnapshot: () => en, subscribe: () => () => {} })
    const ai = (method: string) => method === 'usage' ? { status: 'ok', storage: 'memory-only', pacificDay: sample.pacificDay,
      minute: { requests: 0, inputTokens: null, reportedRequests: 0 }, today: { requests: 1, inputTokens: 0, reportedRequests: 1 },
      models: [], minuteTruncated: false } : { status: 'ok', configured: true, writable: true }
    const vertex = () => ({ ...sample, storage: 'memory-only', cost: { ...cost, currency: 'EUR', total: 0.00001,
      models: [{ model, cost: 0.00001 }], catalogStale: true, pricingFetchedAt: fetchedAt } })
    const readQuotas = vi.fn()
    const readPrices = vi.fn(async () => ({ ...prices, currency: 'EUR', stale: true, scopeLimited: true, cacheWriteFailed: true,
      refreshError: '价格目录读取超时，请重试。' }))
    let renderer!: ReactTestRenderer
    await act(async () => { renderer = create(React.createElement(Card, { remote: transport(document(project)).remote,
      aistudioControl: ai, readVertexUsage: vertex, readVertexPricing: readPrices, readVertexQuotas: readQuotas })) })
    renderers.push(renderer)
    await click(renderer, 'View AI Studio usage')
    const text = () => renderedText(renderer)
    for (const message of ['These are not charges or a bill', '0 input tokens', 'Earlier records for today may be missing', '429 rate-limit records are kept only in memory']) expect(text()).toContain(message)
    expect(text()).not.toContain('Input tokens not reported') // no attempts in the minute window
    await openVertex(renderer)
    expect(readPrices.mock.calls).toEqual([[false]])
    const vertexText = () => subtreeText(vertexPage(renderer))
    for (const expected of ['Local usage today', 'Recorded requests: 2', 'Currency: EUR', 'Known subtotal: < EUR 0.0001',
      'Earlier records for today may be missing', 'Quotas have not been checked online']) expect(vertexText()).toContain(expected)
    expect(namedButton(renderer, 'View local details').props['aria-expanded']).toBe(false)
    expect(namedButton(renderer, 'Refresh local usage')).toBeDefined()
    expect(namedButton(renderer, 'Check quotas online')).toBeDefined()
    const action = namedButton(renderer, 'Update prices online')
    expect(action.props.disabled).toBe(false)
    expect(renderer.root.findByProps({ id: action.props['aria-describedby'] }).children.join('')).toContain('fetches Google Cloud list prices online without checking quotas')
    const catalog = renderer.root.findByProps({ 'aria-label': 'Price catalog' })
    const status = subtreeText(catalog.findByProps({ role: 'status' }))
    for (const message of ['2026-11-29 12:00:00 UTC', 'Cached prices have expired', 'last successful prices are still in use',
      'pricing catalog request timed out', 'could not be written to disk', 'applicable region']) expect(status).toContain(message)
    await click(renderer, 'View local details')
    expect(namedButton(renderer, 'Hide local details').props['aria-expanded']).toBe(true)
    for (const message of ['Cost estimate (EUR)', 'Known subtotal: < EUR 0.0001', 'Unpriced cache-read tokens: 7',
      'Requests without a complete token report: 1', 'This estimate uses expired prices', model]) expect(vertexText()).toContain(message)
    expect(vertexText()).not.toContain('$0.0000')
    expect(vertexText()).not.toContain('价格目录读取超时')
    const scrollArea = renderer.root.findByProps({ role: 'region', 'aria-label': 'Usage details by model' })
    expect(scrollArea.props.tabIndex).toBe(0)
    const usageTable = scrollArea.findByProps({ 'aria-label': 'Local Vertex AI usage' })
    expect(usageTable.findByType('thead').findAllByType('th').map(th => th.children.join('')).slice(0, 2)).toEqual(['Models', 'Cost estimate (EUR)'])
    const row = usageTable.findAllByType('tr').find(item => item.findAllByType('th')[0]?.children[0] === model)!
    expect(row.findAllByType('td').map(cell => cell.children.join(''))).toEqual(['Known subtotal: < EUR 0.0001', '2', '37', '7'])
    expect(readPrices.mock.calls).toEqual([[false]])
    expect(readQuotas).not.toHaveBeenCalled()
  })

  it('不混淆整日未知、真实零用量、旧宿主的零合计和读不到历史的零请求', async () => {
    const partial = { ...empty, requests: 1, outputTokens: 9, cacheReadTokens: 5, totalTokens: 14 }
    const attempt = { ...sample, today: partial, models: [{ model, minute: partial, today: partial }] }
    const unknown = { currency: 'USD', total: null, models: [], missing: [model] }
    const noActivity = { ...sample, today: empty, models: [{ model: 'previous-day-only', minute: counts, today: empty }],
      cost: { currency: 'USD', total: 0, models: [], missing: [] } }
    const usage = vi.fn().mockResolvedValueOnce(attempt).mockResolvedValueOnce({ ...attempt, cost: { ...unknown, unpricedCacheTokens: 5 } })
      .mockResolvedValueOnce({ ...attempt, cost: { ...unknown, total: 0 } }).mockResolvedValueOnce({ ...noActivity, storage: 'memory-only' }).mockResolvedValue(noActivity)
    const { renderer } = await mount(transport(document(project)).remote, undefined, undefined, undefined, usage)
    await openVertex(renderer)
    const text = () => subtreeText(vertexPage(renderer))
    expect(text()).toContain('今日费用未知，不能据此认定没有消费')
    expect(text()).toContain('币种未报告')
    expect(text()).not.toContain('$0.00')
    await click(renderer, '查看本地明细')
    const refresh = async () => click(renderer, '刷新本地用量')
    const table = () => renderer.root.findByProps({ 'aria-label': 'Vertex AI 本地用量' })
    // An output-only report has a known 9, not a fabricated 0 input or an empty day.
    expect(table().findAllByType('tr')[1]!.findAllByType('td').map(cell => cell.children.join(''))).toEqual(['费用未知', '1', '未报告', '9'])
    expect(text()).toContain('未计价的缓存读取：5 token')
    await click(renderer, '收起本地明细')
    for (let i = 0; i < 3; i++) {
      expect(text()).toContain('今日费用未知，不能据此认定没有消费')
      expect(text()).toContain('1 次请求缺少完整的上游 token 回执')
      expect(text()).not.toContain('$0.00')
      await refresh()
    }
    expect(text()).toContain('当前可读取的统计中没有请求，今日总费用未知')
    expect(text()).not.toContain('$0.00')
    await refresh()
    const headline = vertexPage(renderer).findAllByType('strong').find(node => node.props.className === 'agy-usage-number')
    expect(headline?.children.join('')).toBe('本机今日未记录到生成请求。这不是项目账单。')
    expect(text()).toContain('本机已记录的费用估算：$0.00（USD）')
    await click(renderer, '查看本地明细')
    expect(text()).not.toContain('previous-day-only')
    expect(text()).not.toContain('费用未知')
  })

  it('长开、手动刷新用量只检查缓存；已过期或获取失败保留上次价格，显式重试才更新价格', async () => {
    vi.useFakeTimers()
    const initial = Date.parse(fetchedAt)
    vi.setSystemTime(initial)
    let saved = prices
    let fail = true
    let diskFailed = false
    const readPrices = vi.fn(async (force: boolean) => {
      if (force && fail) throw new Error('private transport details')
      if (force) { saved = { ...prices, fetchedAt: new Date().toISOString() }; diskFailed = true }
      return { ...saved, stale: Date.now() - Date.parse(saved.fetchedAt) >= 86_400_000, cacheWriteFailed: diskFailed }
    })
    const readUsage = vi.fn(async () => ({ ...sample, cost }))
    const readQuotas = vi.fn()
    const { renderer, intervals } = await mount(transport(document(project)).remote, undefined, undefined, undefined, readUsage, readQuotas, readPrices)
    expect(readPrices).not.toHaveBeenCalled()
    await openVertex(renderer)
    const tick = () => act(async () => { expect(usageTimers(intervals)).toHaveLength(1); usageTimers(intervals)[0]!.callback() })
    const text = () => subtreeText(vertexPage(renderer))
    expect(readPrices.mock.calls).toEqual([[false]])
    expect(text()).not.toContain('价格缓存已过期')
    vi.setSystemTime(initial + 86_400_000)
    await tick()
    expect(text()).toContain('价格缓存已过期')
    await click(renderer, '刷新本地用量')
    expect(readPrices.mock.calls).toEqual([[false], [false], [false]])
    await click(renderer, '联网更新价格')
    expect(text()).toContain('价格刷新失败，仍使用上次成功获取的价格')
    expect(text()).toContain('2026-11-29 12:00:00 UTC')
    expect(text()).not.toContain('private transport details')
    await tick()
    expect(text()).toContain('价格刷新失败，仍使用上次成功获取的价格')
    expect(namedButton(renderer, '联网更新价格').props.disabled).toBe(false)
    fail = false
    await click(renderer, '联网更新价格')
    expect(text()).toContain('2026-11-30 12:00:00.000 UTC')
    expect(text()).toContain('价格缓存未能写入磁盘')
    expect(text()).not.toContain('价格刷新失败')
    expect(text()).not.toContain('价格缓存已过期')
    expect(readPrices.mock.calls.map(([force]) => force)).toEqual([false, false, false, true, false, true])
    expect(readUsage).toHaveBeenCalledTimes(6)
    expect(readQuotas).not.toHaveBeenCalled()
  })

  it('手动联网优先于尚未完成的缓存检查，不冻结用量，也不让迟来的旧价格或旧估算回写', async () => {
    const oldCache = deferred<unknown>()
    const network = deferred<unknown>()
    const oldUsage = deferred<unknown>()
    const readPrices = vi.fn().mockReturnValueOnce(oldCache.promise).mockReturnValueOnce(network.promise)
    const readUsage = vi.fn().mockReturnValueOnce(oldUsage.promise).mockResolvedValue({ ...sample, cost })
    const { renderer } = await mount(transport(document(project)).remote, undefined, undefined, undefined, readUsage, undefined, readPrices)
    await openVertex(renderer)
    expect(readUsage).not.toHaveBeenCalled() // 首次估算须等本机价格缓存读完。
    const fetch = namedButton(renderer, '联网更新价格').props.onClick
    expect(namedButton(renderer, '联网更新价格').props.disabled).toBe(false)
    await act(async () => { void fetch(); void fetch() })
    expect(namedButton(renderer, '联网更新价格').props['aria-busy']).toBe(true)
    await act(async () => { void namedButton(renderer, '刷新本地用量').props.onClick() })
    expect(readUsage).toHaveBeenCalledTimes(1)
    await act(async () => { oldCache.resolve({ ...prices, fetchedAt: '2026-01-01T00:00:00Z', stale: true }) })
    expect(renderedText(renderer)).not.toContain('2026-01-01')
    await act(async () => { network.resolve(prices) })
    expect(readUsage).toHaveBeenCalledTimes(2)
    expect(namedButton(renderer, '联网更新价格').props.disabled).toBe(false)
    expect(renderedText(renderer)).toContain('已知小计：$0.13')
    await act(async () => { oldUsage.resolve({ ...sample, cost: { ...cost, total: 12.34 } }) })
    expect(renderedText(renderer)).not.toContain('$12.34')
    expect(readPrices.mock.calls).toEqual([[false], [true]])
  })

  it('挂载的客户端 codec 接受可选字段、部分单价及旧宿主，拒绝错误的存储、金额和缓存标记', () => {
    const { codecs } = loadCard()
    const ai = codecs.get('agyAistudio.usage')!
    const usage = codecs.get('agyVertex.usage')!
    const pricing = codecs.get('agyVertex.pricing')!
    const aiUsage = { status: 'ok', pacificDay: sample.pacificDay, minute: counts, today: counts, minuteTruncated: false, models: [] }
    expect(ai(aiUsage)).toEqual(aiUsage)
    expect(() => ai({ ...aiUsage, storage: 'on-disk?' })).toThrow()
    expect(usage({ status: 'unconfigured' })).toEqual({ status: 'unconfigured' })
    expect(usage({ ...sample, storage: undefined })).toEqual({ ...sample, storage: undefined })
    expect(usage({ ...sample, cost })).toMatchObject({ cost })
    expect(usage({ ...sample, cost: { ...cost, total: null, models: [] } })).toMatchObject({ cost: { total: null } })
    for (const invalid of [{ storage: true }, { cost: { ...cost, total: NaN } }, { cost: { ...cost, unreportedRequests: -1 } },
      { cost: { ...cost, unpricedCacheTokens: 0.5 } }, { cost: { ...cost, catalogStale: 'yes' } }, { cost: { ...cost, pricingFetchedAt: 'unknown' } }]) expect(() => usage({ ...sample, ...invalid })).toThrow()
    const warn = { ...prices, stale: true, refreshError: 'offline', cacheWriteFailed: true, scopeLimited: true }
    expect(pricing(warn)).toEqual(warn)
    expect(pricing({ ...prices, models: { fixture: { inputPerMillion: 0, outputPerMillion: 0.5 } } })).toMatchObject({ status: 'ok' })
    for (const invalid of [{ cacheWriteFailed: 1 }, { stale: 'old' }, { scopeLimited: 0 }, { refreshError: {} },
      { models: { fixture: {} } }, { models: { fixture: { outputPerMillion: -1 } } }]) expect(() => pricing({ ...prices, ...invalid })).toThrow()
  })
})
