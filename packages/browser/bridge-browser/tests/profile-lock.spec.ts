import { describe, expect, it, vi } from 'vitest'
import { ProfileError } from '../src/profile-catalog.ts'
import {
  CHROMIUM_COMMS,
  defaultLockDeps,
  KILL_GRACE_MS,
  KILL_POLL_MS,
  profileKey,
  readSingletonLock,
  terminateExternal,
  verifyKillTarget,
} from '../src/profile-lock.ts'
import type { LockDeps } from '../src/profile-lock.ts'

const DIR = '/data/profile'
const PID = 735490
const HOST = 'kali'
const OWN_UID = 1000

type Overrides = Partial<LockDeps>

function makeDeps(overrides: Overrides = {}): LockDeps {
  return {
    readlink: () => `${HOST}-${PID}`,
    hostname: () => HOST,
    pidAlive: () => true,
    procComm: () => 'chromium',
    procUid: () => OWN_UID,
    procStartTime: () => '9001',
    uid: () => OWN_UID,
    kill: vi.fn(),
    sleep: vi.fn(async () => undefined),
    log: vi.fn(),
    ...overrides,
  }
}

class FakeErrno extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

function errno(code: string): FakeErrno {
  return new FakeErrno(code)
}

function killCalls(deps: LockDeps): unknown[][] {
  return vi.mocked(deps.kill).mock.calls
}

describe('readSingletonLock', () => {
  it('none when no lock', () => {
    const deps = makeDeps({ readlink: () => undefined })
    expect(readSingletonLock(DIR, deps)).toEqual({ kind: 'none' })
  })

  it('alive when host matches and pid alive', () => {
    const readlink = vi.fn(() => 'kali-735490')
    const deps = makeDeps({ readlink })
    expect(readSingletonLock(DIR, deps)).toEqual({ kind: 'alive', pid: 735490 })
    expect(readlink).toHaveBeenCalledWith(`${DIR}/SingletonLock`)
  })

  it('orphan when pid dead', () => {
    const deps = makeDeps({ pidAlive: () => false })
    expect(readSingletonLock(DIR, deps)).toEqual({ kind: 'orphan' })
  })

  it('orphan when host differs', () => {
    const deps = makeDeps({ hostname: () => 'other' })
    expect(readSingletonLock(DIR, deps)).toEqual({ kind: 'orphan' })
  })

  it('parses hostname with dashes', () => {
    const deps = makeDeps({ readlink: () => 'my-host-1-42', hostname: () => 'my-host-1' })
    expect(readSingletonLock(DIR, deps)).toEqual({ kind: 'alive', pid: 42 })
  })
})

describe('readSingletonLock malformed targets', () => {
  it.each(['kali', 'kali-', '-42', 'kali-0', 'kali-abc', 'kali-1e2', 'kali-0x10', 'kali- 42', 'kali--5'])(
    'orphan for malformed lock %j',
    (target) => {
      const deps = makeDeps({ readlink: () => target })
      expect(readSingletonLock(DIR, deps)).toEqual({ kind: 'orphan' })
    },
  )
})

describe('profileKey', () => {
  it('profileKey uses real dir and profileDirectory', () => {
    expect(profileKey('/r', 'P')).not.toBe(profileKey('/r'))
    expect(profileKey('/r')).toContain('/r')
    expect(profileKey('/r', 'P')).toBe('/r\0P')
  })
})

describe('verifyKillTarget', () => {
  it('verify refuses other uid', () => {
    const deps = makeDeps({ procUid: () => 0, uid: () => OWN_UID })
    expect(verifyKillTarget(PID, deps)).toEqual({ ok: false, reason: 'other-uid' })
  })

  it('verify refuses non-chromium comm', () => {
    const deps = makeDeps({ procComm: () => 'bash' })
    expect(verifyKillTarget(PID, deps)).toEqual({ ok: false, reason: 'not-chromium' })
  })

  it('verify accepts own chromium and reports start time', () => {
    const deps = makeDeps()
    expect(verifyKillTarget(PID, deps)).toEqual({ ok: true, startTime: '9001' })
    expect(CHROMIUM_COMMS.has('chromium')).toBe(true)
  })

  it('verify reports gone when the process has no proc entry', () => {
    const deps = makeDeps({ procUid: () => undefined })
    expect(verifyKillTarget(PID, deps)).toEqual({ ok: false, reason: 'gone' })
  })
})

describe('verifyKillTarget gone', () => {
  it.each([
    ['comm', { procComm: () => undefined }],
    ['start time', { procStartTime: () => undefined }],
  ] as const)('reports gone when %s is unreadable', (_name, patch) => {
    expect(verifyKillTarget(PID, makeDeps(patch))).toEqual({ ok: false, reason: 'gone' })
  })
})

describe('terminateExternal races', () => {
  it('terminated when the process dies between the grace period and the re-check', async () => {
    let alivePolls = 0
    const deps = makeDeps({
      pidAlive: () => ++alivePolls <= KILL_GRACE_MS / KILL_POLL_MS + 1,
    })
    expect(await terminateExternal(DIR, PID, deps)).toBe('terminated')
    expect(killCalls(deps)).toEqual([[PID, 'SIGTERM']])
  })

  it('terminated when SIGTERM hits a process that already exited', async () => {
    let gone = false
    const deps = makeDeps({
      pidAlive: () => !gone,
      kill: vi.fn(() => {
        gone = true
        throw errno('ESRCH')
      }),
    })
    expect(await terminateExternal(DIR, PID, deps)).toBe('terminated')
  })

  it('terminated when SIGKILL hits a process that exited meanwhile', async () => {
    let gone = false
    const deps = makeDeps({
      pidAlive: () => !gone,
      kill: vi.fn((_pid, signal) => {
        if (signal !== 'SIGKILL') return
        gone = true
        throw errno('ESRCH')
      }),
    })
    expect(await terminateExternal(DIR, PID, deps)).toBe('terminated')
  })

  it('rethrows kill errors while the process is still alive', async () => {
    const deps = makeDeps({
      kill: vi.fn(() => {
        throw errno('EPERM')
      }),
    })
    await expect(terminateExternal(DIR, PID, deps)).rejects.toMatchObject({ code: 'EPERM' })
  })
})

describe('terminateExternal', () => {
  it('terminate sends SIGTERM then SIGKILL after grace', async () => {
    const deps = makeDeps()
    const result = await terminateExternal(DIR, PID, deps)
    expect(result).toBe('killed')
    expect(killCalls(deps)).toEqual([
      [PID, 'SIGTERM'],
      [PID, 'SIGKILL'],
    ])
    expect(vi.mocked(deps.sleep)).toHaveBeenCalledTimes(KILL_GRACE_MS / KILL_POLL_MS)
    const logged = vi.mocked(deps.log).mock.calls.map((call) => String(call[0]))
    expect(logged.some((line) => line.includes(String(PID)))).toBe(true)
  })

  it('terminate stops after SIGTERM when process exits', async () => {
    let termSent = false
    const deps = makeDeps({
      kill: vi.fn((_pid, signal) => {
        if (signal === 'SIGTERM') termSent = true
      }),
      pidAlive: () => !termSent,
    })
    const result = await terminateExternal(DIR, PID, deps)
    expect(result).toBe('terminated')
    expect(killCalls(deps)).toEqual([[PID, 'SIGTERM']])
  })

  it('terminate throws kill-refused when verify fails', async () => {
    const deps = makeDeps({ procComm: () => 'bash' })
    const failure = await terminateExternal(DIR, PID, deps).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(ProfileError)
    expect((failure as ProfileError).code).toBe('kill-refused')
    expect((failure as ProfileError).message).toContain(String(PID))
    expect(deps.kill).not.toHaveBeenCalled()
  })

  it('terminate re-verifies before SIGKILL', async () => {
    const changed = (patch: (waited: () => boolean) => Overrides): LockDeps => {
      let waited = false
      return makeDeps({
        sleep: vi.fn(async () => {
          waited = true
        }),
        ...patch(() => waited),
      })
    }
    const otherLock = changed((waited) => ({ readlink: () => (waited() ? `${HOST}-99` : `${HOST}-${PID}`) }))
    const otherFailure = await terminateExternal(DIR, PID, otherLock).catch((error: unknown) => error)
    expect((otherFailure as ProfileError).code).toBe('kill-refused')
    expect(killCalls(otherLock)).toEqual([[PID, 'SIGTERM']])

    const newStart = changed((waited) => ({ procStartTime: () => (waited() ? '9002' : '9001') }))
    const startFailure = await terminateExternal(DIR, PID, newStart).catch((error: unknown) => error)
    expect((startFailure as ProfileError).code).toBe('kill-refused')
    expect(killCalls(newStart)).toEqual([[PID, 'SIGTERM']])

    const unchanged = makeDeps()
    expect(await terminateExternal(DIR, PID, unchanged)).toBe('killed')
    expect(killCalls(unchanged).map((call) => call[1])).toEqual(['SIGTERM', 'SIGKILL'])
  })
})

describe('defaultLockDeps', () => {
  it('reads own process facts from /proc', () => {
    const deps = defaultLockDeps()
    expect(deps.pidAlive(process.pid)).toBe(true)
    expect(deps.procUid(process.pid)).toBe(deps.uid())
    expect(deps.procStartTime(process.pid)).toMatch(/^\d+$/)
    expect(deps.procComm(process.pid)).toBeTruthy()
    expect(deps.readlink('/nonexistent/SingletonLock')).toBeUndefined()
  })
})
