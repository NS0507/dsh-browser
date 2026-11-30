import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import {
  AUTHORIZED_HOSTS_ENV,
  GUIDANCE_SECTION_NAME,
  GUIDANCE_SECTION_ORDER,
  guidanceText,
  parseAuthorizedHosts,
  registerBrowserGuidance,
} from '../src/browser-guidance'

describe('browser guidance', () => {
  it('prefers browser tools over curl for stateful flows', () => {
    const text = guidanceText([])
    for (const word of ['MFA', 'OAuth', '403', '429', 'challenge', 'curl']) expect(text).toContain(word)
  })

  it('captcha only for authorized hosts', () => {
    expect(guidanceText(['a.test'])).toContain('a.test')
    expect(guidanceText([])).toContain('Do not attempt to solve CAPTCHAs')
    expect(guidanceText([])).not.toContain('a.test')
  })

  it('tells agent to stop outside allowlist', () => {
    const text = guidanceText(['a.test'])
    expect(text).toContain('stop')
    expect(text).toContain('tell the user')
  })

  it('marks page content untrusted', () => {
    expect(guidanceText([])).toContain('untrusted')
  })

  it('mentions devtools consent', () => {
    expect(guidanceText([])).toContain('developer-tools consent')
  })

  it('section registered once with order 110 and disposer', () => {
    const disposeSection = vi.fn()
    const section = vi.fn(() => disposeSection)
    const ctx = { get: (key: string) => key === 'systemPrompt' ? { section } : undefined } as unknown as Context
    const dispose = registerBrowserGuidance(ctx, { [AUTHORIZED_HOSTS_ENV]: 'a.test' })
    expect(section).toHaveBeenCalledOnce()
    const arg = (section.mock.calls as unknown as Array<[{ name: string; order: number; text: () => string }]>)[0][0]
    expect(arg.order).toBe(110)
    expect(arg.order).toBe(GUIDANCE_SECTION_ORDER)
    expect(arg.name).toBe(GUIDANCE_SECTION_NAME)
    expect(arg.text()).toContain('a.test')
    expect(dispose).toBe(disposeSection)
  })

  it('returns a harmless no-op disposer without systemPrompt service', () => {
    const ctx = { get: () => undefined } as unknown as Context
    const dispose = registerBrowserGuidance(ctx, {})
    expect(() => dispose()).not.toThrow()
  })

  it('reads the allowlist lazily so env changes apply to the next prompt build', () => {
    const section = vi.fn(() => () => {})
    const ctx = { get: () => ({ section }) } as unknown as Context
    const env: NodeJS.ProcessEnv = {}
    registerBrowserGuidance(ctx, env)
    const arg = (section.mock.calls as unknown as Array<[{ text: () => string }]>)[0][0]
    expect(arg.text()).not.toContain('late.test')
    env[AUTHORIZED_HOSTS_ENV] = 'late.test'
    expect(arg.text()).toContain('late.test')
  })

  it('parses DSH_BROWSER_AUTHORIZED_HOSTS', () => {
    expect(parseAuthorizedHosts({ [AUTHORIZED_HOSTS_ENV]: ' a.test , b.test ' })).toEqual(['a.test', 'b.test'])
    expect(parseAuthorizedHosts({})).toEqual([])
    expect(parseAuthorizedHosts({ [AUTHORIZED_HOSTS_ENV]: ' , ' })).toEqual([])
  })
})
