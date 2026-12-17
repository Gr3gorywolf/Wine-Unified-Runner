import { existsSync } from 'node:fs'
import { copyFile, mkdir, readdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import {
  loadAppConfig,
  loadContainer,
  loadDefaults,
  loadContainerManifest,
  newContainer,
  saveAppConfig,
  saveContainer
} from './config.js'
import { applyDllComponent, dllComponentFiles, findInstalledComponent, installComponent } from './components.js'
import { initializePrefix, runRuntime, stopWineServer } from './launch.js'
import { ensurePaths, getPaths } from './paths.js'
import { ensureSharedUserProfile } from './profile.js'
import { findInstalledRuntime, installRuntime } from './runtime.js'
import { canRunRuntimeOnThisSystem, ignoresComponent, runtimeSources, sourcesForPlatform } from './sources.js'
import type {
  ContainerConfig,
  ContainerPrepareProgress,
  ContainerWineComponentRequest,
  DefaultsFile,
  InstallOptions,
  InstalledRuntime,
  Paths,
  PrepareContainerOptions
} from '../types/index.js'
import { assertContainerName, containerDirectory, containerFile, containerManifestFile } from '../utils/filesystem.js'

export async function listContainers(paths = getPaths()): Promise<ContainerConfig[]> {
  await ensurePaths(paths)
  const containers: ContainerConfig[] = []
  for (const entry of await readdir(paths.containers, { withFileTypes: true })) {
    if (!entry.isDirectory() || !existsSync(containerFile(paths, entry.name))) continue
    try {
      containers.push(await loadContainer(entry.name, paths))
    } catch {
      /* omit malformed external folders */
    }
  }
  return containers.sort((a, b) => a.name.localeCompare(b.name))
}

function dependencyInstallOptions(
  type: 'runtime' | 'component',
  name: string,
  version: string,
  options: PrepareContainerOptions
): InstallOptions {
  const message = `Installing ${type} ${name}/${version}…`
  const report = options.onProgress
  return {
    quiet: options.quiet,
    onProgress: report
      ? (progress) => {
          const event: ContainerPrepareProgress = {
            name,
            state: type === 'runtime' ? 'resolving-runtime' : 'preparing-wine-components',
            progress: Math.min(100, Math.max(0, Math.floor(progress))),
            message
          }
          report(event)
        }
      : undefined
  }
}

async function resolvedRuntime(
  container: ContainerConfig,
  paths: Paths,
  options: PrepareContainerOptions
): Promise<InstalledRuntime> {
  const { source, version } = container.runtime
  const installed = await findInstalledRuntime(source, version, paths)
  if (installed) return installed
  try {
    return await installRuntime(
      source,
      version,
      false,
      paths,
      dependencyInstallOptions('runtime', source, version, options)
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`Runtime ${source}/${version} is not installed and automatic installation failed: ${message}`)
  }
}

async function registerNativeDlls(
  container: ContainerConfig,
  runtime: InstalledRuntime,
  dlls: string[],
  quiet = false
): Promise<void> {
  for (const dll of dlls) {
    const result = await runRuntime(
      container,
      runtime,
      [
        'reg',
        'add',
        'HKEY_CURRENT_USER\\Software\\Wine\\DllOverrides',
        '/v',
        dll.replace(/\.dll$/i, ''),
        '/d',
        'native,builtin',
        '/f'
      ],
      { protonVerb: 'run', inheritStdio: !quiet }
    )
    if (result.code !== 0) throw new Error(`Could not register ${dll} in ${container.name} (status ${result.code})`)
  }
}

async function unregisterNativeDlls(
  container: ContainerConfig,
  runtime: InstalledRuntime,
  dlls: string[]
): Promise<void> {
  for (const dll of dlls) {
    await runRuntime(
      container,
      runtime,
      ['reg', 'delete', 'HKEY_CURRENT_USER\\Software\\Wine\\DllOverrides', '/v', dll.replace(/\.dll$/i, ''), '/f'],
      { protonVerb: 'run', inheritStdio: false }
    ).catch(() => undefined)
  }
}

const fallbackComponentDlls: Record<ContainerWineComponentRequest['name'], string[]> = {
  dxvk: ['d3d8.dll', 'd3d9.dll', 'd3d10core.dll', 'd3d11.dll', 'dxgi.dll'],
  'dxvk-macos': ['d3d9.dll', 'd3d10core.dll', 'd3d11.dll', 'dxgi.dll'],
  'dxvk-nvapi': ['nvapi.dll', 'nvapi64.dll'],
  vkd3d: ['d3d12.dll', 'd3d12core.dll']
}

export async function prepareBundledWineCxDxmt(
  container: ContainerConfig,
  runtime: InstalledRuntime,
  quiet = false
): Promise<void> {
  const path = join(runtime.path, 'DXMT')
  if (!existsSync(path)) throw new Error(`WineCX GPTK does not contain its bundled DXMT payload: ${path}`)

  // Clear overrides left by a previously selected external graphics
  // component, then register the DXMT build shipped and tested with this
  // runtime. The DLL files themselves are intentionally left in place.
  await unregisterNativeDlls(container, runtime, [...new Set(Object.values(fallbackComponentDlls).flat())])

  const component = { name: 'dxmt' as const, path, version: runtime.version }
  const marker = join(container.prefix, 'current_winecx-gptk-dxmt')
  const revision = `${runtime.version}:${runtime.installedAt}`
  const current = existsSync(marker) && (await readFile(marker, 'utf8')).trim() === revision
  const dlls = current ? await dllComponentFiles(component) : await applyDllComponent(component, container.prefix)
  await registerNativeDlls(container, runtime, dlls, quiet)
  if (!current) await writeFile(marker, `${revision}\n`, 'utf8')
}

export async function prepareBundledWineCxD3dMetal(
  container: ContainerConfig,
  runtime: InstalledRuntime
): Promise<boolean> {
  const external = join(runtime.path, 'Wine', 'lib', 'external')
  if (!existsSync(join(external, 'D3DMetal.framework')) || !existsSync(join(external, 'libd3dshared.dylib'))) {
    return false
  }

  // Prepare the Unix bridges without changing the prefix's DXMT overrides.
  // Each launch selects its complete DXGI stack through WINEDLLOVERRIDES.
  const forwarders = join(external, 'wur-forwarders')
  const names = ['d3d10.dll', 'd3d11.dll', 'd3d12.dll', 'dxgi.dll']
  if (!names.every((name) => existsSync(join(forwarders, name)))) return false
  const builtins = join(runtime.path, 'Wine', 'lib', 'wine', 'x86_64-windows')
  const backup = join(runtime.path, 'wur-original-graphics')
  await mkdir(backup, { recursive: true })
  await mkdir(builtins, { recursive: true })
  for (const name of names) {
    const target = join(builtins, name)
    if (existsSync(target) && !existsSync(join(backup, name))) await copyFile(target, join(backup, name))
    await copyFile(join(forwarders, name), target)
  }

  const unix = join(runtime.path, 'Wine', 'lib', 'wine', 'x86_64-unix')
  const bridgeTarget = '../../external/libd3dshared.dylib'
  await mkdir(unix, { recursive: true })
  for (const name of ['d3d10.so', 'd3d11.so', 'd3d12.so', 'dxgi.so']) {
    const bridge = join(unix, name)
    const currentTarget = await readlink(bridge).catch(() => undefined)
    if (currentTarget === bridgeTarget) continue
    await rm(bridge, { force: true })
    await symlink(bridgeTarget, bridge)
  }
  await mkdir(container.prefix, { recursive: true })
  await writeFile(
    join(container.prefix, 'current_winecx-gptk-d3dmetal'),
    `${runtime.version}:${runtime.installedAt}\n`,
    'utf8'
  )
  return true
}

async function componentRegistryDlls(
  item: ContainerWineComponentRequest,
  container: ContainerConfig,
  paths: Paths
): Promise<string[]> {
  const marker = join(container.prefix, `current_${item.name}`)
  if (existsSync(marker)) {
    const version = (await readFile(marker, 'utf8')).trim()
    const installed = version ? await findInstalledComponent(item.name, version, paths) : undefined
    if (installed) {
      return [...new Set([...fallbackComponentDlls[item.name], ...(await dllComponentFiles(installed))])]
    }
  }
  return fallbackComponentDlls[item.name]
}

async function prepareWineComponents(
  container: ContainerConfig,
  runtime: InstalledRuntime,
  paths: Paths,
  options: PrepareContainerOptions
): Promise<void> {
  if (runtime.source === 'winecx-gptk') {
    // Keep the vanilla runtime untouched for the bundled DXMT path.
    // Prepare Apple's forwarders only for launches that request D3DMetal.
    if (container.launch.graphicsBackend === 'auto' || container.launch.graphicsBackend === 'd3dmetal') {
      await prepareBundledWineCxD3dMetal(container, runtime)
    }
    await prepareBundledWineCxDxmt(container, runtime, options.quiet)
    return
  }
  const requested: ContainerWineComponentRequest[] = [
    { selection: 'dxvk', name: process.platform === 'darwin' ? 'dxvk-macos' : 'dxvk' },
    { selection: 'dxvkNvapi', name: 'dxvk-nvapi' },
    { selection: 'vkd3d', name: 'vkd3d' }
  ]
  for (const item of requested) {
    const selected = container.components[item.selection]
    if (!selected.enabled || ignoresComponent(runtime.source, item.name)) {
      await unregisterNativeDlls(container, runtime, await componentRegistryDlls(item, container, paths))
      continue
    }
    const installed = await findInstalledComponent(item.name, selected.version, paths)
    const component =
      installed ||
      (await installComponent(
        item.name,
        selected.version,
        false,
        paths,
        dependencyInstallOptions('component', item.name, selected.version, options)
      ))
    const marker = join(container.prefix, `current_${item.name}`)
    const current = existsSync(marker) && (await readFile(marker, 'utf8')).trim() === component.version
    if (!current && existsSync(marker)) {
      // A different release can ship a different DLL set. Remove the old
      // registry entries before registering the new release's files.
      await unregisterNativeDlls(container, runtime, await componentRegistryDlls(item, container, paths))
    }
    const dlls = current ? await dllComponentFiles(component) : await applyDllComponent(component, container.prefix)
    await registerNativeDlls(container, runtime, dlls, options.quiet)
    if (!current) await writeFile(marker, `${component.version}\n`, 'utf8')
  }
}

async function prepareRuntimeComponents(
  container: ContainerConfig,
  runtime: InstalledRuntime,
  paths: Paths,
  options: PrepareContainerOptions
): Promise<void> {
  const requested: Array<{ enabled: boolean; version: string; name: 'eac-runtime' | 'battleye-runtime' }> = [
    { ...container.components.eacRuntime, name: 'eac-runtime' },
    { ...container.components.battleyeRuntime, name: 'battleye-runtime' }
  ]
  if (process.platform !== 'linux') return
  for (const component of requested) {
    if (component.enabled && !ignoresComponent(runtime.source, component.name)) {
      const installed = await findInstalledComponent(component.name, component.version, paths)
      if (!installed)
        await installComponent(
          component.name,
          component.version,
          false,
          paths,
          dependencyInstallOptions('component', component.name, component.version, options)
        )
    }
  }
}

export async function prepareContainer(
  container: ContainerConfig,
  paths = getPaths(),
  options: PrepareContainerOptions = {}
): Promise<{ container: ContainerConfig; runtime: InstalledRuntime }> {
  let progress = 0
  let state: ContainerPrepareProgress['state'] = 'resolving-runtime'
  const report = (
    nextState: ContainerPrepareProgress['state'],
    nextProgress: number,
    message: string,
    details: Partial<Pick<ContainerPrepareProgress, 'indeterminate' | 'elapsedMs' | 'dependency'>> = {}
  ) => {
    state = nextState
    progress = Math.max(progress, Math.min(100, Math.floor(nextProgress)))
    options.onProgress?.({ name: container.name, state, progress, message, ...details })
  }
  const dependencyOptions: PrepareContainerOptions = {
    ...options,
    onProgress: (event) =>
      report(state, state === 'resolving-runtime' ? (event.progress * 19) / 100 : progress, event.message, {
        dependency: { name: event.name, progress: event.progress }
      })
  }
  report('resolving-runtime', 0, 'Resolving Wine runtime…')
  try {
    if (!canRunRuntimeOnThisSystem(container.runtime.source)) {
      const alternatives = sourcesForPlatform()
        .filter((source) => canRunRuntimeOnThisSystem(source.id))
        .map((source) => source.id)
        .join(', ')
      throw new Error(
        `${runtimeSources[container.runtime.source].label} cannot run on ${process.platform}/${process.arch}. Use one of: ${alternatives || 'no supported runtime detected'}. Run "wur suggest" for guidance.`
      )
    }
    const runtime = await resolvedRuntime(container, paths, dependencyOptions)
    report('resolving-runtime', 20, 'Wine runtime ready.')
    if (options.persist !== false) await saveContainer(container, paths)
    const initialized = await initializePrefix(container, runtime, {
      quiet: options.quiet,
      onProgress: options.onProgress
        ? (elapsedMs) => report('creating-prefix', 20, 'Creating wine container…', { indeterminate: true, elapsedMs })
        : undefined
    })
    report('preparing-profile', 60, initialized ? 'Wine container created. Preparing profile…' : 'Preparing profile…')
    await ensureSharedUserProfile(container, runtime, paths)
    report('preparing-wine-components', 70, 'Preparing Wine components…')
    await prepareWineComponents(container, runtime, paths, dependencyOptions)
    report('preparing-runtime-components', 90, 'Preparing runtime components…')
    await prepareRuntimeComponents(container, runtime, paths, dependencyOptions)
    report('stopping-wineserver', 95, 'Finishing Wine container preparation…')
    await stopWineServer(container, runtime, options.quiet)
    report('prepared', 100, `Container "${container.name}" is prepared.`)
    return { container, runtime }
  } catch (error) {
    report('failed', progress, error instanceof Error ? error.message : String(error))
    throw error
  }
}

export async function createContainer(
  name: string,
  options: {
    defaults?: DefaultsFile
    initialize?: boolean
    mutate?: (container: ContainerConfig) => void
    quiet?: boolean
    onProgress?: (event: ContainerPrepareProgress) => void
  } = {},
  paths = getPaths()
): Promise<ContainerConfig> {
  await ensurePaths(paths)
  if (existsSync(containerFile(paths, name))) throw new Error(`Container "${name}" already exists.`)
  const defaults = options.defaults || (await loadDefaults(paths))
  const container = newContainer(name, defaults, paths)
  options.mutate?.(container)
  await mkdir(dirname(containerFile(paths, name)), { recursive: true })
  await saveContainer(container, paths)
  if (options.initialize !== false) await prepareContainer(container, paths, options)
  else
    options.onProgress?.({
      name: container.name,
      state: 'created',
      progress: 100,
      message: `Container "${container.name}" configuration created.`
    })
  const config = await loadAppConfig(paths)
  if (!config.defaultContainer) {
    config.defaultContainer = name
    await saveAppConfig(config, paths)
  }
  return container
}

export async function defaultContainer(paths = getPaths()): Promise<string | undefined> {
  return (await loadAppConfig(paths)).defaultContainer
}

export async function setDefaultContainer(name: string, paths = getPaths()): Promise<void> {
  await loadContainer(name, paths)
  const config = await loadAppConfig(paths)
  config.defaultContainer = name
  await saveAppConfig(config, paths)
}

/** Permanently removes a container and its self-contained Wine prefix. */
export async function removeContainer(
  name: string,
  paths = getPaths()
): Promise<{ name: string; path: string; clearedDefault: boolean }> {
  // Loading first validates the name and ensures we only remove a managed
  // container that actually exists.
  await loadContainer(name, paths)
  const directory = containerDirectory(paths, name)
  await rm(directory, { recursive: true, force: false })
  const config = await loadAppConfig(paths)
  const clearedDefault = config.defaultContainer === name
  if (clearedDefault) {
    delete config.defaultContainer
    await saveAppConfig(config, paths)
  }
  return { name, path: directory, clearedDefault }
}

/** Lists folders that contain a declarative config.json manifest. */
export async function listBuildableContainers(paths = getPaths()): Promise<string[]> {
  await ensurePaths(paths)
  const names: string[] = []
  for (const entry of await readdir(paths.containers, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    try {
      assertContainerName(entry.name)
      if (existsSync(containerManifestFile(paths, entry.name))) names.push(entry.name)
    } catch {
      // Ignore unrelated folders rather than broadening the scope of build.
    }
  }
  return names.sort((left, right) => left.localeCompare(right))
}

/**
 * Builds a full container.json from containers/<name>/config.json and, by
 * default, initializes the Wine prefix and its selected components.
 */
export async function buildContainer(
  name: string,
  options: { initialize?: boolean } = {},
  paths = getPaths()
): Promise<ContainerConfig> {
  assertContainerName(name)
  await ensurePaths(paths)
  const defaults = await loadDefaults(paths)
  const definition = await loadContainerManifest(name, defaults, paths)
  const existing = existsSync(containerFile(paths, name)) ? await loadContainer(name, paths) : undefined
  const now = new Date().toISOString()
  const container: ContainerConfig = {
    ...definition,
    schemaVersion: 1,
    name,
    prefix: join(containerDirectory(paths, name), 'prefix'),
    createdAt: existing?.createdAt || now,
    updatedAt: now
  }
  await mkdir(containerDirectory(paths, name), { recursive: true })
  await saveContainer(container, paths)
  const built = options.initialize === false ? container : (await prepareContainer(container, paths)).container
  const appConfig = await loadAppConfig(paths)
  if (!appConfig.defaultContainer) {
    appConfig.defaultContainer = name
    await saveAppConfig(appConfig, paths)
  }
  return built
}

export async function ensureDefaultContainer(paths = getPaths(), initialize = true): Promise<ContainerConfig> {
  const configured = await defaultContainer(paths)
  if (configured) return await loadContainer(configured, paths)
  return await createContainer('default', { initialize }, paths)
}
