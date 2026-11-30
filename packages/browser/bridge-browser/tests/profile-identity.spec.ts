import { describe, expect, it, vi } from 'vitest'
import { ProfileError } from '../src/profile-catalog.ts'
import { applyNewProfileIdentity, identityFor, patchIdentityBeforeLaunch } from '../src/profile-identity.ts'
import type { IdentityFs } from '../src/profile-identity.ts'

interface Obj { [key: string]: Obj }

const DIR = '/h/browserprofile/bob'
const PREFS = `${DIR}/Default/Preferences`
const STATE = `${DIR}/Local State`

function makeFs(seed: Record<string, string>): { fs: IdentityFs; files: Map<string, string> } {
  const files = new Map(Object.entries(seed))
  return {
    files,
    fs: {
      readFile: (path) => files.get(path),
      writeFile: (path, body) => { files.set(path, body) },
    },
  }
}

function json(files: Map<string, string>, path: string): Obj {
  return JSON.parse(files.get(path) ?? 'null') as Obj
}

function localState(entry: Record<string, unknown>): string {
  return JSON.stringify({ other: { keep: 1 }, profile: { info_cache: { Default: entry }, last_used: 'Default' } })
}

const DEFAULT_ENTRY = {
  name: 'Your Chromium',
  avatar_icon: 'chrome://theme/IDR_PROFILE_AVATAR_26',
  is_using_default_name: true,
  is_using_default_avatar: true,
  gaia_name: 'x',
}

describe('profile-identity', () => {
  it('new profile gets its name and non-default avatar', () => {
    const { fs, files } = makeFs({ [PREFS]: JSON.stringify({ browser: { a: 1 }, profile: { exit_type: 'Normal' } }) })
    applyNewProfileIdentity(DIR, 'Bob', fs, () => {})
    const prefs = json(files, PREFS)
    expect(prefs.profile.name).toBe('Bob')
    expect(prefs.profile.avatar_index).not.toBe(26)
    expect(prefs.profile.avatar_index).toBeGreaterThanOrEqual(0)
    expect(prefs.profile.using_default_name).toBe(false)
    expect(prefs.profile.using_default_avatar).toBe(false)
    expect(prefs.profile.exit_type).toBe('Normal')
    expect(prefs.browser).toEqual({ a: 1 })
  })

  it('avatar choice is deterministic per name and differs for bob vs alice', () => {
    expect(identityFor('bob')).toEqual(identityFor('bob'))
    expect(identityFor('bob').avatarIndex).not.toBe(identityFor('alice').avatarIndex)
    for (const name of ['bob', 'alice', 'default', 'x-1', 'Zed_9']) {
      expect(identityFor(name).avatarIndex).toBeGreaterThanOrEqual(0)
      expect(identityFor(name).avatarIndex).toBeLessThan(26)
    }
  })

  it('existing profile with default identity is patched preserving other prefs', () => {
    const { fs, files } = makeFs({
      [STATE]: localState(DEFAULT_ENTRY),
      [PREFS]: JSON.stringify({ browser: { a: 1 }, profile: { exit_type: 'Normal', name: 'Your Chromium' } }),
    })
    patchIdentityBeforeLaunch(DIR, 'bob', undefined, fs, () => {})
    const entry = json(files, STATE).profile.info_cache.Default
    expect(entry.name).toBe('bob')
    expect(entry.avatar_icon).toBe(`chrome://theme/IDR_PROFILE_AVATAR_${identityFor('bob').avatarIndex}`)
    expect(entry.is_using_default_name).toBe(false)
    expect(entry.is_using_default_avatar).toBe(false)
    expect(entry.gaia_name).toBe('x')
    expect(json(files, STATE).other).toEqual({ keep: 1 })
    const prefs = json(files, PREFS)
    expect(prefs.profile).toMatchObject({ name: 'bob', avatar_index: identityFor('bob').avatarIndex, exit_type: 'Normal' })
    expect(prefs.browser).toEqual({ a: 1 })
  })

  it('user-customized name is not overwritten', () => {
    const custom = { ...DEFAULT_ENTRY, name: 'Mine', is_using_default_name: false, avatar_icon: 'chrome://theme/IDR_PROFILE_AVATAR_3', is_using_default_avatar: false }
    const { fs, files } = makeFs({ [STATE]: localState(custom), [PREFS]: '{}' })
    const before = files.get(STATE)
    patchIdentityBeforeLaunch(DIR, 'bob', undefined, fs, () => {})
    expect(files.get(STATE)).toBe(before)
    expect(files.get(PREFS)).toBe('{}')
    const nameOnly = { ...DEFAULT_ENTRY, name: 'Mine', is_using_default_name: false }
    files.set(STATE, localState(nameOnly))
    patchIdentityBeforeLaunch(DIR, 'bob', undefined, fs, () => {})
    const entry = json(files, STATE).profile.info_cache.Default
    expect(entry.name).toBe('Mine')
    expect(entry.avatar_icon).toBe(`chrome://theme/IDR_PROFILE_AVATAR_${identityFor('bob').avatarIndex}`)
  })

  it('user-chosen avatar flagged default-less is not overwritten', () => {
    const picked = { ...DEFAULT_ENTRY, avatar_icon: 'chrome://theme/IDR_PROFILE_AVATAR_3' }
    const { fs, files } = makeFs({ [STATE]: localState(picked), [PREFS]: '{}' })
    patchIdentityBeforeLaunch(DIR, 'bob', undefined, fs, () => {})
    expect(json(files, STATE).profile.info_cache.Default.avatar_icon).toBe('chrome://theme/IDR_PROFILE_AVATAR_3')
  })

  it('unreadable prefs are skipped with a log', () => {
    const log = vi.fn()
    const { fs, files } = makeFs({ [STATE]: '{not json', [PREFS]: '{}' })
    patchIdentityBeforeLaunch(DIR, 'bob', undefined, fs, log)
    expect(files.get(STATE)).toBe('{not json')
    expect(log).toHaveBeenCalledTimes(1)
    expect(String(log.mock.calls[0]?.[0])).toContain('identity skipped')
    const broken = makeFs({ [PREFS]: '][' })
    applyNewProfileIdentity(DIR, 'bob', broken.fs, log)
    expect(broken.files.get(PREFS)).toBe('][')
    expect(log).toHaveBeenCalledTimes(2)
  })

  it('a write failure is logged and never thrown', () => {
    const log = vi.fn()
    const { files } = makeFs({ [STATE]: localState(DEFAULT_ENTRY) })
    const fs: IdentityFs = { readFile: (path) => files.get(path), writeFile: () => { throw new ProfileError('launch-failed', 'disk full') } }
    expect(() => { patchIdentityBeforeLaunch(DIR, 'bob', undefined, fs, log) }).not.toThrow()
    expect(String(log.mock.calls[0]?.[0])).toContain('disk full')
  })

  it('directory without Local State falls back to Preferences', () => {
    const { fs, files } = makeFs({ [PREFS]: JSON.stringify({ x: 1 }) })
    patchIdentityBeforeLaunch(DIR, 'alice', undefined, fs, () => {})
    expect(json(files, PREFS)).toMatchObject({ x: 1, profile: { name: 'alice', using_default_name: false } })
    expect(files.has(STATE)).toBe(false)
    const none = makeFs({})
    patchIdentityBeforeLaunch(DIR, 'alice', undefined, none.fs, () => {})
    expect(none.files.size).toBe(0)
  })
})
