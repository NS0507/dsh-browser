/**
 * The single blank-but-usable browser profile template and the only way new
 * profile directories come into existence.
 *
 * Why: every new profile (including `default`) must start from the same clean
 * state, with developer mode on and the first-run UI suppressed so the
 * dsh-extension loads via `--load-extension` without any manual step. Copying
 * from a live profile would leak cookies and history, and launching the
 * template itself would create them, so the template is only ever built from
 * the real files checked into `profile-template/` in the repo (never
 * generated in code, never launched), and `materializeProfile` is the one
 * function that copies files into a profile, from the template and nowhere
 * else. A template that carries anything beyond the expected file set, or
 * whose recorded source hash no longer matches the repo files, is rebuilt.
 *
 * @module
 */

import { constants, copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PROFILE_ROOT_DIR, ProfileError, TEMPLATE_DIR_NAME } from './profile-catalog.ts'

export const TEMPLATE_META_FILE = '.template-meta.json'
export const TEMPLATE_FILES: readonly string[] = ['Default/Preferences', 'First Run']
export const SESSION_DATA_PATTERN =
  /(^|\/)(Cookies|History|Login Data|Web Data|Sessions|Current Session|Current Tabs|Last Session|Last Tabs|Local Storage|IndexedDB|Session Storage|Network)(\/|-journal$|$)/

export interface TemplateMeta {
  extensionVersion: string
  extensionDir: string
  sourceHash: string
}

export interface TemplateFs {
  readFile(path: string): string | undefined
  writeFile(path: string, body: string): void
  mkdirp(path: string): void
  removeTree(path: string): void
  exists(path: string): boolean
  listDir(path: string): string[]
  isDirectory(path: string): boolean
  copyFile(from: string, to: string): void
}

const MANIFEST_FILE = 'manifest.json'
const HASH_ALGORITHM = 'sha256'
const HASH_SEPARATOR = '\0'

/** Repo directory holding the template files; resolves from both src/ and the bundled lib/index.js. */
export const REPO_TEMPLATE_DIR = fileURLToPath(new URL('../profile-template/', import.meta.url)).replace(/[\\/]$/, '')

export function templateDirFor(dshHome: string): string {
  return join(dshHome, PROFILE_ROOT_DIR, TEMPLATE_DIR_NAME)
}

export function listTemplateFiles(templateDir: string, fs: TemplateFs): string[] {
  const out: string[] = []
  const walk = (rel: string): void => {
    const dir = rel === '' ? templateDir : join(templateDir, rel)
    for (const name of fs.listDir(dir)) {
      const childRel = rel === '' ? name : `${rel}/${name}`
      if (fs.isDirectory(join(templateDir, childRel))) walk(childRel)
      else out.push(childRel)
    }
  }
  walk('')
  return out.sort()
}

function parseJson(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined
  try {
    const value: unknown = JSON.parse(text)
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

function manifestVersion(extensionDir: string, fs: TemplateFs): string | undefined {
  const version = parseJson(fs.readFile(join(extensionDir, MANIFEST_FILE)))?.version
  return typeof version === 'string' && version !== '' ? version : undefined
}

/** sha256 over names and contents of the repo template files; undefined when any is missing. */
function hashSources(sourceDir: string, fs: TemplateFs): string | undefined {
  const hash = createHash(HASH_ALGORITHM)
  for (const file of TEMPLATE_FILES) {
    const body = fs.readFile(join(sourceDir, file))
    if (body === undefined) return undefined
    hash.update(file + HASH_SEPARATOR + body + HASH_SEPARATOR)
  }
  return hash.digest('hex')
}

export function templateNeedsRebuild(templateDir: string, extensionDir: string, fs: TemplateFs, sourceDir: string = REPO_TEMPLATE_DIR): boolean {
  const meta = parseJson(fs.readFile(join(templateDir, TEMPLATE_META_FILE)))
  if (meta === undefined) return true
  const version = manifestVersion(extensionDir, fs)
  if (version === undefined || meta.extensionVersion !== version || meta.extensionDir !== extensionDir) return true
  if (meta.sourceHash !== hashSources(sourceDir, fs)) return true
  const expected = [TEMPLATE_META_FILE, ...TEMPLATE_FILES].sort()
  const actual = listTemplateFiles(templateDir, fs)
  return actual.length !== expected.length || actual.some((name, i) => name !== expected[i])
}

function copySources(templateDir: string, sourceDir: string, fs: TemplateFs): void {
  for (const file of TEMPLATE_FILES) {
    const to = join(templateDir, file)
    fs.mkdirp(dirname(to))
    fs.copyFile(join(sourceDir, file), to)
  }
}

export function buildTemplate(templateDir: string, extensionDir: string, fs: TemplateFs, sourceDir: string = REPO_TEMPLATE_DIR): void {
  if (!isAbsolute(extensionDir)) {
    throw new ProfileError('template-invalid', `extension dir must be absolute: ${extensionDir}`)
  }
  const version = manifestVersion(extensionDir, fs)
  if (version === undefined) {
    throw new ProfileError('template-invalid', `extension manifest missing or invalid: ${join(extensionDir, MANIFEST_FILE)}`)
  }
  const sourceHash = hashSources(sourceDir, fs)
  if (sourceHash === undefined) {
    fs.removeTree(templateDir)
    throw new ProfileError('template-invalid', `profile template source file missing or unreadable under: ${sourceDir}`)
  }
  fs.removeTree(templateDir)
  try {
    copySources(templateDir, sourceDir, fs)
    const meta: TemplateMeta = { extensionVersion: version, extensionDir, sourceHash }
    fs.writeFile(join(templateDir, TEMPLATE_META_FILE), JSON.stringify(meta))
  } catch (error) {
    // a half-built template must never be mistaken for a usable one
    fs.removeTree(templateDir)
    throw error instanceof ProfileError ? error : new ProfileError('template-invalid', `cannot build profile template: ${String(error)}`)
  }
}

export function ensureTemplate(templateDir: string, extensionDir: string, fs: TemplateFs, sourceDir: string = REPO_TEMPLATE_DIR): void {
  if (templateNeedsRebuild(templateDir, extensionDir, fs, sourceDir)) buildTemplate(templateDir, extensionDir, fs, sourceDir)
}

function isInside(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}

export function materializeProfile(
  dshHome: string,
  userDataDir: string,
  extensionDir: string,
  fs: TemplateFs,
  sourceDir: string = REPO_TEMPLATE_DIR,
): void {
  const templateDir = templateDirFor(dshHome)
  ensureTemplate(templateDir, extensionDir, fs, sourceDir)
  const target = resolve(userDataDir)
  if (isInside(resolve(templateDir), target)) {
    throw new ProfileError('template-invalid', `refusing to materialize into the template: ${userDataDir}`)
  }
  if (fs.exists(target)) throw new ProfileError('exists', `profile directory already exists: ${userDataDir}`)
  try {
    for (const file of TEMPLATE_FILES) {
      const to = join(target, file)
      fs.mkdirp(dirname(to))
      fs.copyFile(join(templateDir, file), to)
    }
  } catch (error) {
    // target did not exist before this call, so a partial copy must not be mistaken for a usable profile
    fs.removeTree(target)
    throw error
  }
}

function readFileOrUndefined(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

/** Write through a sibling staging file so a failed write never leaves a half-written target. */
function writeFileAtomic(path: string, body: string): void {
  const stagingPath = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(stagingPath, body)
    renameSync(stagingPath, path)
  } catch (error) {
    rmSync(stagingPath, { force: true })
    throw error
  }
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch {
    return false
  }
}

function listDirOrEmpty(path: string): string[] {
  try {
    return readdirSync(path)
  } catch {
    return []
  }
}

function isRealDirectory(path: string): boolean {
  try {
    return lstatSync(path).isDirectory()
  } catch {
    return false
  }
}

export function defaultTemplateFs(): TemplateFs {
  return {
    readFile: readFileOrUndefined,
    writeFile: writeFileAtomic,
    mkdirp: (path) => {
      mkdirSync(path, { recursive: true })
    },
    removeTree: (path) => {
      rmSync(path, { recursive: true, force: true })
    },
    exists: pathExists,
    listDir: listDirOrEmpty,
    isDirectory: isRealDirectory,
    copyFile: (from, to) => {
      copyFileSync(from, to, constants.COPYFILE_EXCL)
    },
  }
}
