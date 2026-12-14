import { existsSync } from 'node:fs'
import { mkdir, readdir, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { downloadFile, extractArchive, fetchJson } from './network.js'
import { ensurePaths, getPaths } from './paths.js'
import { compatibleComponentRecommendations, componentNames, isArchiveAsset } from './sources.js'
import { componentReleaseSchema, installedComponentSchema } from '../schemas/index.js'
import type {
  ComponentName,
  ComponentRelease,
  GithubAsset,
  GithubRelease,
  InstallOptions,
  InstalledComponent,
  LutrisRuntime
} from '../types/index.js'
import { componentMetadataFile, componentPath, copyDllDirectory, findDirectory } from '../utils/filesystem.js'
import { readJson, writeJson } from '../utils/json.js'
import { parseWithSchema } from '../utils/validation.js'

const githubComponents: Partial<
  Record<ComponentName, { apiUrl: string; asset: (asset: GithubAsset) => boolean; strip: number }>
> = {
  dxvk: {
    apiUrl: 'https://api.github.com/repos/doitsujin/dxvk/releases',
    asset: (asset) => /^dxvk-.*\.tar\.(gz|xz|zst)$/i.test(asset.name),
    strip: 1
  },
  'dxvk-nvapi': {
    apiUrl: 'https://api.github.com/repos/jp7677/dxvk-nvapi/releases',
    asset: (asset) => /^dxvk-nvapi-.*\.tar\.(gz|xz|zst)$/i.test(asset.name),
    // The upstream archive has x64/x32 at its root; this matches Heroic's handling.
    strip: 0
  },
  vkd3d: {
    apiUrl: 'https://api.github.com/repos/HansKristian-Work/vkd3d-proton/releases',
    asset: (asset) => /^vkd3d-proton-.*\.tar\.(gz|xz|zst)$/i.test(asset.name),
    strip: 1
  },
  'dxvk-macos': {
    apiUrl: 'https://api.github.com/repos/Gcenx/DXVK-macOS/releases',
    // Heroic deliberately avoids the -builtin variant until WINEDLLPATH_PREPEND is used.
    asset: (asset) => isArchiveAsset(asset.name) && !asset.name.includes('-builtin'),
    strip: 1
  },
  dxmt: {
    apiUrl: 'https://api.github.com/repos/3Shain/dxmt/releases',
    asset: (asset) => isArchiveAsset(asset.name),
    strip: 1
  }
}

const lutrisComponentMap: Partial<Record<ComponentName, string>> = {
  'eac-runtime': 'eac_runtime',
  'battleye-runtime': 'battleye_runtime',
  umu: 'umu'
}

export async function listComponentReleases(
  name?: ComponentName,
  limit = 30,
  includeAll = false
): Promise<ComponentRelease[]> {
  const requested = name ? [name] : compatibleComponentRecommendations(includeAll).map((component) => component.name)
  const releases: ComponentRelease[] = []
  for (const component of requested) {
    const github = githubComponents[component]
    if (github) {
      const data = await fetchJson<GithubRelease[]>(`${github.apiUrl}?per_page=${Math.min(Math.max(limit, 1), 100)}`)
      for (const release of data) {
        const asset = release.assets.find(github.asset)
        if (!asset) continue
        releases.push({
          name: component,
          version: release.tag_name,
          date: release.published_at.slice(0, 10),
          download: asset.browser_download_url,
          size: asset.size,
          notesUrl: release.html_url,
          stripComponents: github.strip
        })
      }
      continue
    }
    const runtimeName = lutrisComponentMap[component]
    if (!runtimeName) continue
    const allRuntimes = await fetchJson<LutrisRuntime[]>('https://lutris.net/api/runtimes')
    const runtime = allRuntimes.find((entry) => entry.name === runtimeName)
    if (!runtime) throw new Error(`Lutris did not publish a runtime named ${runtimeName}`)
    releases.push({
      name: component,
      version: runtime.created_at || 'latest',
      date: (runtime.created_at || new Date().toISOString()).slice(0, 10),
      download: runtime.url,
      size: 0,
      notesUrl: 'https://lutris.net/api/runtimes',
      stripComponents: 1
    })
  }
  return releases.map((release) =>
    parseWithSchema(componentReleaseSchema, release, `component ${release.name}/${release.version}`)
  )
}

export async function listInstalledComponents(paths = getPaths()): Promise<InstalledComponent[]> {
  await ensurePaths(paths)
  const listed: InstalledComponent[] = []
  for (const name of componentNames) {
    const parent = join(paths.components, name)
    if (!existsSync(parent)) continue
    for (const entry of await readdir(parent, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const file = componentMetadataFile(join(parent, entry.name))
      if (!existsSync(file)) continue
      try {
        listed.push(parseWithSchema(installedComponentSchema, await readJson<unknown>(file), file))
      } catch {
        /* omit incomplete install */
      }
    }
  }
  return listed.sort((a, b) => b.installedAt.localeCompare(a.installedAt))
}

export async function findInstalledComponent(
  name: ComponentName,
  version: string,
  paths = getPaths()
): Promise<InstalledComponent | undefined> {
  const installed = await listInstalledComponents(paths)
  return version === 'latest'
    ? installed.find((component) => component.name === name)
    : installed.find((component) => component.name === name && component.version === version)
}

export async function installComponent(
  name: ComponentName,
  requestedVersion = 'latest',
  force = false,
  paths = getPaths(),
  options: InstallOptions = {}
): Promise<InstalledComponent> {
  if (!componentNames.includes(name)) throw new Error(`Unknown component "${name}".`)
  options.onProgress?.(0)
  await ensurePaths(paths)
  const existing = await findInstalledComponent(name, requestedVersion, paths)
  if (existing && !force) {
    options.onProgress?.(100)
    return existing
  }
  const release = (await listComponentReleases(name, 100)).find(
    (candidate) => requestedVersion === 'latest' || candidate.version === requestedVersion
  )
  if (!release) throw new Error(`Version "${requestedVersion}" was not found for component ${name}.`)
  const exact = await findInstalledComponent(name, release.version, paths)
  if (exact && !force) {
    options.onProgress?.(100)
    return exact
  }

  const destination = componentPath(paths, name, release.version)
  const archive = join(
    paths.downloads,
    `${name}-${release.version.replace(/[^A-Za-z0-9._-]+/g, '_')}-${release.download.split('/').at(-1)}`
  )
  const staging = `${destination}.extracting-${process.pid}-${Date.now()}`
  if (!options.quiet) console.error(`Installing ${name} ${release.version}…`)
  await downloadFile(release.download, archive, `${name} ${release.version}`, {
    quiet: options.quiet,
    onProgress: (progress) => options.onProgress?.(progress * 0.9)
  })
  try {
    await rm(staging, { recursive: true, force: true })
    await extractArchive(archive, staging, release.stripComponents, options.quiet)
    options.onProgress?.(97)
    const installed: InstalledComponent = {
      name,
      version: release.version,
      path: destination,
      installedAt: new Date().toISOString(),
      release: { date: release.date, download: release.download, notesUrl: release.notesUrl }
    }
    await writeJson(componentMetadataFile(staging), installed)
    await mkdir(join(paths.components, name), { recursive: true })
    if (existsSync(destination)) {
      if (!force) {
        options.onProgress?.(100)
        return parseWithSchema(
          installedComponentSchema,
          await readJson<unknown>(componentMetadataFile(destination)),
          componentMetadataFile(destination)
        )
      }
      await rm(destination, { recursive: true, force: true })
    }
    await rename(staging, destination)
    options.onProgress?.(100)
    if (!options.quiet) console.error(`Installed ${name} ${release.version}`)
    return installed
  } catch (error) {
    await rm(staging, { recursive: true, force: true })
    throw error
  } finally {
    await rm(archive, { force: true })
  }
}

/** Permanently removes one component managed by this portable CLI installation. */
export async function removeComponent(
  name: ComponentName,
  version = 'latest',
  paths = getPaths()
): Promise<Pick<InstalledComponent, 'name' | 'version' | 'path'>> {
  if (!componentNames.includes(name)) throw new Error(`Unknown component "${name}".`)
  const installed = await findInstalledComponent(name, version, paths)
  if (!installed) throw new Error(`Component ${name}/${version} is not installed.`)
  // Keep deletion constrained to components/<name>/<sanitized-version>, not
  // to the path recorded in an externally editable metadata file.
  const target = componentPath(paths, installed.name, installed.version)
  if (!existsSync(target)) throw new Error(`Component metadata exists, but its managed files are missing: ${target}`)
  await rm(target, { recursive: true, force: false })
  return { name: installed.name, version: installed.version, path: target }
}

function safeDllName(name: unknown): name is string {
  return typeof name === 'string' && /^[A-Za-z0-9._+-]+\.dll$/iu.test(name)
}

async function dllFiles(directory: string | undefined): Promise<string[]> {
  if (!directory) return []
  return (await readdir(directory, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && safeDllName(entry.name))
    .map((entry) => entry.name)
    .sort((left, right) => left.localeCompare(right))
}

async function componentDllDirectories(component: Pick<InstalledComponent, 'name' | 'path' | 'version'>): Promise<{
  x64?: string
  x32?: string
  files: string[]
}> {
  const x64 = await findDirectory(component.path, ['x64'])
  const x32 = await findDirectory(component.path, component.name === 'vkd3d' ? ['x86', 'x32'] : ['x32', 'x86'])
  if (!x64 && !x32)
    throw new Error(`${component.name} ${component.version} does not contain x64, x32, or x86 DLL directories.`)
  return { x64, x32, files: [...new Set([...(await dllFiles(x64)), ...(await dllFiles(x32))])] }
}

/** Lists every registry override owned by one downloaded DLL component. */
export async function dllComponentFiles(
  component: Pick<InstalledComponent, 'name' | 'path' | 'version'>
): Promise<string[]> {
  return (await componentDllDirectories(component)).files
}

/** Copies a downloaded DXVK-family component into a Wine prefix. Registry overrides are applied by the caller. */
export async function applyDllComponent(
  component: Pick<InstalledComponent, 'name' | 'path' | 'version'>,
  prefix: string
): Promise<string[]> {
  const { x64, x32, files } = await componentDllDirectories(component)
  const windows = join(prefix, 'drive_c', 'windows')
  await Promise.all([
    copyDllDirectory(x64, join(windows, 'system32')),
    copyDllDirectory(x32, join(windows, 'syswow64'))
  ])
  return files
}
