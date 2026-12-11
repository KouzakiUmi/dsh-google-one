import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Script } from 'node:vm'
import { expect, it } from 'vitest'
import { portableVertexPreview, writePreviewRuntime } from '../scripts/preview-kit.mjs'

it('ships the production settings client in an offline demo without allowing network connections', () => {
  const parent = realpathSync(tmpdir())
  const dir = mkdtempSync(join(parent, 'google-one-settings-preview-'))
  try {
    writePreviewRuntime(dir)
    const html = portableVertexPreview(dir)
    expect(html).toContain('data-scenario="partial" data-tab="vertex"')
    expect(html).toContain('请勿输入真实密钥')
    const policy = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1]
    expect(policy).toContain("connect-src 'none'")
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(match => match[1])
    expect(scripts).toHaveLength(4)
    expect(scripts.at(-1)).toBe(readFileSync(join(dir, 'plugin.js'), 'utf8').replace(/\r\n?/g, '\n').replace(/<\/script/gi, '<\\/script'))
    expect(html).not.toMatch(/<script\s+src=/i)
    const hashes = scripts.map(code => {
      expect(() => new Script(code)).not.toThrow()
      return `'sha256-${createHash('sha256').update(code).digest('base64')}'`
    })
    expect(policy?.split(';').map(rule => rule.trim())).toContain(`script-src ${hashes.join(' ')}`)
  } finally {
    if (dirname(realpathSync(dir)) === parent && dir.startsWith(join(parent, 'google-one-settings-preview-'))) rmSync(dir, { recursive: true, force: true })
  }
})
