/**
 * Migrates the legacy browser profile catalog to the dsh browserprofile layout.
 *
 * Why it only rewrites the catalog: the old `default` entry pointed at the
 * user's everyday Chromium (`~/.config/chromium`). The new `default` lives in
 * `<dshHome>/browserprofile/default` and is built from `_template` on first
 * launch, so this script never reads, lists, copies or removes anything in
 * `~/.config/chromium`, never creates the profile directory and never touches
 * the template. The match against `~/.config/chromium` is a pure string
 * comparison of resolved paths. Dry-run is the default; `--apply` writes a
 * `.bak` copy and then replaces the catalog through tmp + rename.
 *
 * @module
 */

import * as realFs from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const CATALOG_FILE = 'browser-profiles.json'
const DEFAULT_NAME = 'default'
const DEFAULT_PORT_MIN = 61000
const DEFAULT_PORT_MAX = 64999
const JSON_INDENT = 2
const EXIT_OK = 0
const EXIT_FAILED = 1
const EXIT_USAGE = 2
const PORT_RANGE_PATTERN = /^(\d+)-(\d+)$/

const isRecord = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

function expandHome(path, home) {
  return path === '~' || path.startsWith('~/') ? join(home, path.slice(1)) : path
}

function parsePorts(env) {
  const match = PORT_RANGE_PATTERN.exec(env.DSH_BROWSER_PROFILE_PORTS?.trim() ?? '')
  if (match === null) return { min: DEFAULT_PORT_MIN, max: DEFAULT_PORT_MAX }
  return { min: Number(match[1]), max: Number(match[2]) }
}

function pickTarget(entries, chromium, home) {
  const named = entries.findIndex((entry) => isRecord(entry) && entry.name === DEFAULT_NAME)
  if (named !== -1) return named
  return entries.findIndex((entry) => {
    return isRecord(entry) && typeof entry.userDataDir === 'string' && resolve(expandHome(entry.userDataDir, home)) === chromium
  })
}

function moveDefault(entry, target, changes) {
  if (entry.userDataDir === target && entry.profileDirectory === undefined) return entry
  const next = { ...entry, userDataDir: target }
  delete next.profileDirectory
  changes.push(`${entry.name}: userDataDir ${String(entry.userDataDir)} -> ${target}`)
  if (entry.profileDirectory !== undefined) changes.push(`${entry.name}: profileDirectory ${String(entry.profileDirectory)} removed`)
  return next
}

function dropPort(entry, ports, changes) {
  const { port } = entry
  if (port === undefined || (Number.isInteger(port) && port >= ports.min && port <= ports.max)) return entry
  const next = { ...entry }
  delete next.port
  changes.push(`${String(entry.name)}: port ${String(port)} outside ${ports.min}-${ports.max} dropped`)
  return next
}

/** Pure: returns the rewritten catalog text and a human readable change list. */
export function planMigration(catalogText, { dshHome, home, ports }) {
  const json = JSON.parse(catalogText)
  const entries = Array.isArray(json) ? json : isRecord(json) ? json.profiles : undefined
  if (!Array.isArray(entries)) throw new Error('catalog must be an array or {profiles: []}')
  const changes = []
  const chromium = resolve(home, '.config', 'chromium')
  const targetIndex = pickTarget(entries, chromium, home)
  const target = join(dshHome, 'browserprofile', DEFAULT_NAME)
  const next = entries.map((entry, index) => {
    if (!isRecord(entry)) return entry
    const moved = index === targetIndex ? moveDefault(entry, target, changes) : entry
    return dropPort(moved, ports, changes)
  })
  if (changes.length === 0) return { nextText: catalogText, changes }
  const result = Array.isArray(json) ? next : { ...json, profiles: next }
  return { nextText: `${JSON.stringify(result, null, JSON_INDENT)}\n`, changes }
}

function applyChange(catalogPath, nextText, fs, pid) {
  const tmpPath = `${catalogPath}.${pid}.tmp`
  fs.copyFile(catalogPath, `${catalogPath}.bak`)
  fs.writeFile(tmpPath, nextText)
  fs.rename(tmpPath, catalogPath)
}

/** Returns the exit code. `fs` is injected: only readFile, writeFile, rename and copyFile (for `.bak`) are used. */
export function runMigration(argv, fs, { env = process.env, pid = process.pid, log = console.log } = {}) {
  const unknown = argv.filter((arg) => arg !== '--apply')
  if (unknown.length > 0) {
    log(`usage: migrate-profile-catalog.mjs [--apply] (unknown: ${unknown.join(' ')})`)
    return EXIT_USAGE
  }
  const home = env.HOME ?? homedir()
  const dshHome = env.DSH_HOME ?? join(home, '.dsh')
  const catalogPath = join(dshHome, CATALOG_FILE)
  let plan
  try {
    plan = planMigration(fs.readFile(catalogPath), { dshHome, home, ports: parsePorts(env) })
  } catch (error) {
    log(`cannot migrate ${catalogPath}: ${error.message}`)
    return EXIT_FAILED
  }
  if (plan.changes.length === 0) {
    log(`nothing to migrate in ${catalogPath}`)
    return EXIT_OK
  }
  for (const change of plan.changes) log(`  ${change}`)
  if (!argv.includes('--apply')) {
    log(`dry-run: nothing written to ${catalogPath}; pass --apply to write`)
    return EXIT_OK
  }
  applyChange(catalogPath, plan.nextText, fs, pid)
  log(`applied: ${catalogPath} (backup ${catalogPath}.bak)`)
  return EXIT_OK
}

function main() {
  const fs = {
    readFile: (path) => realFs.readFileSync(path, 'utf8'),
    writeFile: (path, body) => realFs.writeFileSync(path, body),
    rename: realFs.renameSync,
    copyFile: realFs.copyFileSync,
  }
  process.exitCode = runMigration(process.argv.slice(2), fs)
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) main()
