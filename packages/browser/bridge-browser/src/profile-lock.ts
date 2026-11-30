/**
 * Chromium SingletonLock reading and safe termination of a foreign browser.
 *
 * Why a separate module: opening a profile whose user-data-dir is held by a
 * browser that dsh did not start needs two answers, "who holds it" and, only
 * when policy allows, "close it without hurting anything else". The lock is a
 * symlink `<host>-<pid>` inside the user-data-dir, so it is read with
 * `readlink` and split at the last dash (hostnames may contain dashes). A kill
 * targets one pid only, never a process group, and only after the target is
 * checked to be our own Chromium: same uid, a Chromium `comm`, and (before
 * SIGKILL) the same lock pid and the same `/proc` start time, which guards
 * against the pid being reused during the grace period. Every side effect sits
 * behind `LockDeps`.
 *
 * @module
 */

import { readFileSync, readlinkSync, statSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { ProfileError } from './profile-catalog.ts'

export type LockState =
  | { kind: 'none' }
  | { kind: 'orphan' }
  | { kind: 'alive'; pid: number }

export interface LockDeps {
  readlink(path: string): string | undefined
  hostname(): string
  pidAlive(pid: number): boolean
  procComm(pid: number): string | undefined
  procUid(pid: number): number | undefined
  procStartTime(pid: number): string | undefined
  uid(): number
  kill(pid: number, signal: NodeJS.Signals): void
  sleep(ms: number): Promise<void>
  log(message: string): void
}

export type KillCheck =
  | { ok: true; startTime: string }
  | { ok: false; reason: 'other-uid' | 'not-chromium' | 'gone' }

export const CHROMIUM_COMMS: ReadonlySet<string> = new Set(['chromium', 'chrome', 'chromium-browse'])
export const KILL_GRACE_MS = 5_000
export const KILL_POLL_MS = 200

const LOCK_FILE_NAME = 'SingletonLock'
const STAT_FIELDS_BEFORE_START_TIME = 19
const NO_UID = -1
const DECIMAL_PID = /^[1-9]\d*$/

/** Reads `<userDataDir>/SingletonLock`; a lock of another host or a dead pid is an orphan. */
export function readSingletonLock(userDataDir: string, deps: LockDeps): LockState {
  const target = deps.readlink(join(userDataDir, LOCK_FILE_NAME))
  if (target === undefined) return { kind: 'none' }
  const split = target.lastIndexOf('-')
  if (split <= 0) return { kind: 'orphan' }
  const pidText = target.slice(split + 1)
  if (!DECIMAL_PID.test(pidText)) return { kind: 'orphan' }
  const pid = Number(pidText)
  if (!Number.isSafeInteger(pid)) return { kind: 'orphan' }
  if (target.slice(0, split) !== deps.hostname()) return { kind: 'orphan' }
  return deps.pidAlive(pid) ? { kind: 'alive', pid } : { kind: 'orphan' }
}

/** State key of one profile: the real user-data-dir plus the optional profile sub-directory. */
export function profileKey(realUserDataDir: string, profileDirectory?: string): string {
  return `${realUserDataDir}\0${profileDirectory ?? ''}`
}

/** Checks that `pid` is a Chromium process owned by the current user. */
export function verifyKillTarget(pid: number, deps: LockDeps): KillCheck {
  const owner = deps.procUid(pid)
  const comm = deps.procComm(pid)
  const startTime = deps.procStartTime(pid)
  if (owner === undefined || comm === undefined || startTime === undefined) {
    return { ok: false, reason: 'gone' }
  }
  if (owner !== deps.uid()) return { ok: false, reason: 'other-uid' }
  if (!CHROMIUM_COMMS.has(comm)) return { ok: false, reason: 'not-chromium' }
  return { ok: true, startTime }
}

function refuse(pid: number, why: string): ProfileError {
  return new ProfileError('kill-refused', `Refusing to kill pid ${pid}: ${why}.`)
}

async function waitForExit(pid: number, deps: LockDeps): Promise<boolean> {
  for (let waited = 0; waited < KILL_GRACE_MS; waited += KILL_POLL_MS) {
    if (!deps.pidAlive(pid)) return true
    await deps.sleep(KILL_POLL_MS)
  }
  return !deps.pidAlive(pid)
}

/** Sends a signal; false when the process is already gone (ESRCH race), rethrows otherwise. */
function signalOrGone(pid: number, signal: NodeJS.Signals, deps: LockDeps): boolean {
  try {
    deps.kill(pid, signal)
    return true
  } catch (error) {
    if (deps.pidAlive(pid)) throw error
    return false
  }
}

function stillSameTarget(userDataDir: string, pid: number, startTime: string, deps: LockDeps): boolean {
  const lock = readSingletonLock(userDataDir, deps)
  if (lock.kind !== 'alive' || lock.pid !== pid) return false
  const check = verifyKillTarget(pid, deps)
  return check.ok && check.startTime === startTime
}

/**
 * SIGTERM, wait `KILL_GRACE_MS`, then SIGKILL only if the same Chromium still
 * holds the lock. Throws `kill-refused` when the target is not safe to kill.
 */
export async function terminateExternal(
  userDataDir: string,
  pid: number,
  deps: LockDeps,
): Promise<'terminated' | 'killed'> {
  const check = verifyKillTarget(pid, deps)
  if (!check.ok) throw refuse(pid, check.reason)
  deps.log(`terminating external browser pid ${pid} holding ${userDataDir} (SIGTERM)`)
  if (!signalOrGone(pid, 'SIGTERM', deps)) return 'terminated'
  if (await waitForExit(pid, deps)) return 'terminated'
  if (!stillSameTarget(userDataDir, pid, check.startTime, deps)) {
    if (!deps.pidAlive(pid)) return 'terminated'
    throw refuse(pid, 'the lock or the process changed during the grace period')
  }
  deps.log(`external browser pid ${pid} ignored SIGTERM, sending SIGKILL`)
  return signalOrGone(pid, 'SIGKILL', deps) ? 'killed' : 'terminated'
}

function safely<T>(read: () => T): T | undefined {
  try {
    return read()
  } catch {
    return undefined
  }
}

function startTimeOf(statLine: string): string | undefined {
  const rest = statLine.slice(statLine.lastIndexOf(')') + 1).trim().split(/\s+/)
  return rest[STAT_FIELDS_BEFORE_START_TIME]
}

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

export function defaultLockDeps(): LockDeps {
  return {
    readlink: (path) => safely(() => readlinkSync(path)),
    hostname: () => hostname(),
    pidAlive: pidExists,
    procComm: (pid) => safely(() => readFileSync(`/proc/${pid}/comm`, 'utf8').trim()),
    procUid: (pid) => safely(() => statSync(`/proc/${pid}`).uid),
    procStartTime: (pid) => safely(() => startTimeOf(readFileSync(`/proc/${pid}/stat`, 'utf8'))),
    uid: () => process.getuid?.() ?? NO_UID,
    kill: (pid, signal) => process.kill(pid, signal),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    log: (message) => process.stderr.write(`[dsh-browser] ${message}\n`),
  }
}
