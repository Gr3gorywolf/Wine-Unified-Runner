import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { release as osRelease } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { ensurePaths, getPaths } from './paths.js'
import { ignoresComponent, isRuntimeSource } from './sources.js'
import {
  appConfigSchema,
  containerConfigSchema,
  containerManifestSchema,
  containerRuntimeRefSchema,
  defaultsFileSchema,
  storedContainerConfigSchema
} from '../schemas/index.js'
import {
  applyGameOverrideAssignments,
  GAME_OVERRIDE_FILE,
  parseGameOverrideAssignment,
  parseGameOverrides
} from '../utils/configOverrides.js'
import {
  assertContainerName,
  containerDirectory,
  containerFile,
  containerManifestFile,
  gameOverrideFile
} from '../utils/filesystem.js'
import { readValidatedJson } from '../utils/json.js'
import { readJson, writeJson } from '../utils/json.js'
import { onlyKeys } from '../utils/objects.js'
import { parseWithSchema } from '../utils/validation.js'
export { parseJsonValue, parseSetExpression, setAtPath } from '../utils/settings.js'
export { applyGameOverrideExpressions, GAME_OVERRIDE_FILE, parseGameOverrides } from '../utils/configOverrides.js'
import type {
  AppConfig,
  ComponentSelection,
  ComponentName,
  ContainerConfig,
  ContainerComponents,
  ContainerRuntimeRef,
  GameOverrides,
  DefaultsFile,
  Paths,
  RuntimeSource
} from '../types/index.js'

const componentRuntimeNames: Record<keyof ContainerComponents, ComponentName> = {
  dxvk: process.platform === 'darwin' ? 'dxvk-macos' : 'dxvk',
  dxvkNvapi: 'dxvk-nvapi',
  vkd3d: 'vkd3d',
  eacRuntime: 'eac-runtime',
  battleyeRuntime: 'battleye-runtime'
}

function disabledComponent(): ComponentSelection {
  return { enabled: false, version: 'latest' }
}

/**
 * Runtime-owned components cannot be configured by a container. Keeping an
 * explicit disabled value in memory lets all launch code use one complete
 * shape, while serialization omits the selection altogether.
 */
export function ignoreRuntimeOwnedComponents(container: ContainerConfig): void {
  for (const [key, name] of Object.entries(componentRuntimeNames) as Array<
    [keyof ContainerComponents, ComponentName]
  >) {
    if (ignoresComponent(container.runtime.source, name)) container.components[key] = disabledComponent()
  }
}

function storedContainer(container: ContainerConfig): Record<string, unknown> {
  const stored = structuredClone(container) as ContainerConfig & { components: Partial<ContainerComponents> }
  for (const [key, name] of Object.entries(componentRuntimeNames) as Array<
    [keyof ContainerComponents, ComponentName]
  >) {
    if (ignoresComponent(stored.runtime.source, name)) delete stored.components[key]
  }
  return stored as unknown as Record<string, unknown>
}

function loadedContainerComponents(
  components: Partial<ContainerComponents>,
  runtime: ContainerRuntimeRef,
  origin: string
): ContainerComponents {
  const result = {} as ContainerComponents
  for (const [key, name] of Object.entries(componentRuntimeNames) as Array<
    [keyof ContainerComponents, ComponentName]
  >) {
    if (ignoresComponent(runtime.source, name)) {
      result[key] = disabledComponent()
      continue
    }
    const selection = components[key]
    if (!selection) throw new Error(`Container component "${key}" is missing in ${origin}.`)
    result[key] = selection
  }
  return result
}

export function defaultSourceForPlatform(
  platform = process.platform,
  architecture = process.arch,
  darwinMajor = Number.parseInt(osRelease(), 10)
): RuntimeSource {
  if (platform !== 'darwin') return 'ge-proton'
  return architecture === 'arm64' && darwinMajor >= 25 ? 'winecx-gptk' : 'wine-crossover'
}

function nativeDefaults(): DefaultsFile {
  const isMac = process.platform === 'darwin'
  const source = defaultSourceForPlatform()
  return {
    schemaVersion: 1,
    container: {
      runtime: { source, version: 'latest' },
      architecture: 'win64',
      components: {
        dxvk: { enabled: source !== 'winecx-gptk', version: 'latest' },
        dxvkNvapi: { enabled: false, version: 'latest' },
        vkd3d: { enabled: !isMac, version: 'latest' },
        eacRuntime: { enabled: !isMac, version: 'latest' },
        battleyeRuntime: { enabled: !isMac, version: 'latest' }
      },
      launch: {
        enableEsync: true,
        enableFsync: !isMac,
        enableMsync: isMac,
        enableWayland: false,
        enableHdr: false,
        enableWow64: false,
        showFps: false,
        dxvkFrameRate: null,
        fsr: false,
        fsrSharpness: 2,
        verboseLogs: false,
        environment: {}
      }
    }
  }
}

function platformizeDefaults(defaults: DefaultsFile): DefaultsFile {
  const copy = structuredClone(defaults)
  if (process.platform === 'darwin' && copy.container.runtime.source === 'ge-proton') {
    copy.container.runtime.source = defaultSourceForPlatform()
    copy.container.runtime.version = 'latest'
    if (copy.container.runtime.source === 'winecx-gptk') copy.container.components.dxvk.enabled = false
    copy.container.components.vkd3d.enabled = false
    copy.container.components.eacRuntime.enabled = false
    copy.container.components.battleyeRuntime.enabled = false
    copy.container.launch.enableFsync = false
    copy.container.launch.enableMsync = true
  }
  return copy
}

export async function loadDefaults(paths = getPaths()): Promise<DefaultsFile> {
  await ensurePaths(paths)
  if (!existsSync(paths.defaults)) {
    await mkdir(dirname(paths.defaults), { recursive: true })
    if (existsSync(paths.bundledDefaults)) {
      await copyFile(paths.bundledDefaults, paths.defaults)
    } else {
      await writeJson(paths.defaults, nativeDefaults())
    }
    const bundled = await readValidatedJson(paths.defaults, defaultsFileSchema)
    await writeJson(paths.defaults, platformizeDefaults(bundled))
  }
  const defaults = await readValidatedJson(paths.defaults, defaultsFileSchema)
  return defaults
}

export async function saveDefaults(defaults: DefaultsFile, paths = getPaths()): Promise<void> {
  validateDefaults(defaults, paths.defaults)
  await writeJson(paths.defaults, defaults)
}

export async function loadAppConfig(paths = getPaths()): Promise<AppConfig> {
  await ensurePaths(paths)
  if (!existsSync(paths.appConfig)) {
    const config: AppConfig = { schemaVersion: 1 }
    await writeJson(paths.appConfig, config)
    return config
  }
  const config = await readValidatedJson(paths.appConfig, appConfigSchema)
  return config
}

export async function saveAppConfig(config: AppConfig, paths = getPaths()): Promise<void> {
  await writeJson(paths.appConfig, config)
}

export {
  assertContainerName,
  containerDirectory,
  containerFile,
  containerManifestFile,
  gameOverrideFile
} from '../utils/filesystem.js'

/** Creates the editable sidecar when absent, then parses the game's settings. */
export async function loadGameOverrides(
  executable: string,
  paths = getPaths()
): Promise<{ file: string; overrides: GameOverrides }> {
  const file = gameOverrideFile(executable)
  if (!existsSync(file)) {
    if (!existsSync(paths.overrideTemplate)) {
      throw new Error(`WUR override template is missing: ${paths.overrideTemplate}`)
    }
    await mkdir(dirname(file), { recursive: true })
    await copyFile(paths.overrideTemplate, file)
  }
  return { file, overrides: parseGameOverrides(await readFile(file, 'utf8')) }
}

/** Reads an existing editable sidecar without creating one for the executable. */
export async function showGameOverrides(executable: string): Promise<GameOverrides> {
  const file = gameOverrideFile(executable)
  if (!existsSync(file)) return {}
  return parseGameOverrides(await readFile(file, 'utf8'))
}

/** Deletes only the editable sidecar for an executable, never its directory or executable. */
export async function removeGameOverrides(executable: string): Promise<{ removed: boolean }> {
  const file = gameOverrideFile(executable)
  if (!existsSync(file)) return { removed: false }
  await rm(file, { force: false })
  return { removed: true }
}

/**
 * Creates an executable's editable JSONC sidecar when needed, then applies each
 * validated --val assignment without discarding the template's comments.
 */
export async function setGameOverrides(
  executable: string,
  expressions: string[],
  paths = getPaths()
): Promise<GameOverrides> {
  const assignments = expressions.map(parseGameOverrideAssignment)
  const { file } = await loadGameOverrides(executable, paths)
  if (assignments.length) {
    const contents = await readFile(file, 'utf8')
    await writeFile(file, applyGameOverrideAssignments(contents, assignments))
  }
  return await showGameOverrides(executable)
}

/** Applies non-selection overrides to an in-memory container for one launch. */
export function applyGameOverrides(container: ContainerConfig, overrides: GameOverrides): ContainerConfig {
  const result = structuredClone(container)
  for (const [key, selection] of Object.entries(overrides.components || {}) as Array<
    [keyof ContainerComponents, Partial<ComponentSelection>]
  >) {
    if (selection.enabled !== undefined) result.components[key].enabled = selection.enabled
    if (selection.version !== undefined) result.components[key].version = selection.version
  }
  if (overrides.launch) {
    const { environment, ...launch } = overrides.launch
    Object.assign(result.launch, launch)
    if (environment) result.launch.environment = { ...result.launch.environment, ...environment }
  }
  ignoreRuntimeOwnedComponents(result)
  validateContainer(result, GAME_OVERRIDE_FILE)
  return result
}

export function hasGameLaunchOverrides(overrides: GameOverrides): boolean {
  return Boolean(overrides.components || overrides.launch)
}

export async function loadContainer(name: string, paths = getPaths()): Promise<ContainerConfig> {
  const file = containerFile(paths, name)
  if (!existsSync(file))
    throw new Error(`Container "${name}" does not exist. Create it with: wur container create --name ${name}`)
  const unvalidated = await readJson<Record<string, unknown>>(file)
  const runtime = declaredRuntime(unvalidated.runtime, file)
  const raw = parseWithSchema(storedContainerConfigSchema, { ...unvalidated, runtime }, file)
  // Older container files cached installed-runtime implementation details.
  // A container is declarative: only source/version belong in its JSON. Keep
  // reading old files, but discard those derived fields before using them.
  const container: ContainerConfig = {
    ...raw,
    runtime,
    components: loadedContainerComponents(raw.components, runtime, file)
  }
  return parseWithSchema(containerConfigSchema, container, file)
}

export async function saveContainer(container: ContainerConfig, paths = getPaths()): Promise<void> {
  container.runtime = declaredRuntime(container.runtime, `container ${container.name}`)
  ignoreRuntimeOwnedComponents(container)
  parseWithSchema(containerConfigSchema, container, `container ${container.name}`)
  container.updatedAt = new Date().toISOString()
  await writeJson(containerFile(paths, container.name), storedContainer(container))
}

/**
 * Runtime installation data (paths, IDs and kind) is discovered locally every
 * time a container is prepared. It must never become part of container.json.
 */
function declaredRuntime(value: unknown, origin: string): ContainerRuntimeRef {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Container runtime in ${origin} must be an object.`)
  }
  const legacy = value as Record<string, unknown>
  // Runtime metadata (path, id, kind) from older container files is derived
  // locally and deliberately discarded from the declarative reference.
  return parseWithSchema(
    containerRuntimeRefSchema,
    { source: legacy.source, version: legacy.version },
    `Container runtime in ${origin}`
  )
}

/**
 * Resolves a partial config.json into a complete container definition. Identity
 * fields (name, prefix and timestamps) intentionally come from the folder and
 * are never accepted from the manifest, keeping the installation portable.
 */
export function resolveContainerManifest(
  raw: unknown,
  defaults: DefaultsFile
): Omit<ContainerConfig, 'schemaVersion' | 'name' | 'createdAt' | 'updatedAt' | 'prefix'> {
  const manifest = parseWithSchema(containerManifestSchema, raw, 'config.json')
  if (manifest.schemaVersion !== undefined && manifest.schemaVersion !== 1)
    throw new Error('config.json schemaVersion must be 1.')
  const resolved = structuredClone(defaults.container)

  if (manifest.runtime !== undefined) {
    const runtime = manifest.runtime
    const source = runtime.source
    const version = runtime.version
    if (source !== undefined) {
      if (!isRuntimeSource(source)) throw new Error(`config.json.runtime.source is not a known runtime: ${source}`)
      resolved.runtime.source = source
    }
    if (version !== undefined) resolved.runtime.version = version
  }

  if (manifest.architecture !== undefined) {
    const architecture = manifest.architecture
    if (typeof architecture !== 'string' || !['win32', 'win64', 'wow64'].includes(architecture)) {
      throw new Error('config.json.architecture must be win32, win64, or wow64.')
    }
    resolved.architecture = architecture as ContainerConfig['architecture']
  }

  if (manifest.components !== undefined) {
    const components = manifest.components
    const componentNames = Object.keys(resolved.components)
    onlyKeys(components, componentNames, 'config.json.components')
    for (const [name, rawSelection] of Object.entries(components)) {
      const selection = rawSelection
      const enabled = selection.enabled
      const version = selection.version
      const target = resolved.components[name as keyof ContainerComponents]
      if (enabled !== undefined) target.enabled = enabled
      if (version !== undefined) target.version = version
    }
  }

  if (manifest.launch !== undefined) {
    const launch = manifest.launch
    const booleanKeys = [
      'enableEsync',
      'enableFsync',
      'enableMsync',
      'enableWayland',
      'enableHdr',
      'enableWow64',
      'showFps',
      'fsr',
      'verboseLogs'
    ] as const
    onlyKeys(
      launch,
      [...booleanKeys, 'graphicsBackend', 'dxvkFrameRate', 'fsrSharpness', 'environment'],
      'config.json.launch'
    )
    if (launch.graphicsBackend !== undefined) resolved.launch.graphicsBackend = launch.graphicsBackend
    for (const key of booleanKeys) {
      const value = launch[key]
      if (value !== undefined) resolved.launch[key] = value
    }
    if (launch.dxvkFrameRate !== undefined) {
      resolved.launch.dxvkFrameRate = launch.dxvkFrameRate
    }
    if (launch.fsrSharpness !== undefined) {
      resolved.launch.fsrSharpness = launch.fsrSharpness
    }
    if (launch.environment !== undefined) {
      resolved.launch.environment = { ...resolved.launch.environment, ...launch.environment }
    }
  }
  ignoreRuntimeOwnedComponents(resolved as ContainerConfig)
  return resolved
}

export async function loadContainerManifest(
  name: string,
  defaults: DefaultsFile,
  paths = getPaths()
): Promise<Omit<ContainerConfig, 'schemaVersion' | 'name' | 'createdAt' | 'updatedAt' | 'prefix'>> {
  const file = containerManifestFile(paths, name)
  if (!existsSync(file)) throw new Error(`Container "${name}" has no config.json. Expected: ${file}`)
  return resolveContainerManifest(await readJson<unknown>(file), defaults)
}

export function newContainer(name: string, defaults: DefaultsFile, paths: Paths): ContainerConfig {
  assertContainerName(name)
  const base = structuredClone(defaults.container)
  const now = new Date().toISOString()
  const container: ContainerConfig = {
    ...base,
    schemaVersion: 1,
    name,
    createdAt: now,
    updatedAt: now,
    prefix: join(containerDirectory(paths, name), 'prefix')
  }
  ignoreRuntimeOwnedComponents(container)
  return container
}

export function parseRuntimeReference(input: string): { source: RuntimeSource; version: string } {
  const slash = input.indexOf('/')
  if (slash < 1 || slash === input.length - 1) {
    throw new Error('Runtime must use source/version, for example ge-proton/latest.')
  }
  const source = input.slice(0, slash)
  const version = input.slice(slash + 1)
  if (!isRuntimeSource(source)) throw new Error(`Unknown runtime source "${source}".`)
  return { source, version }
}

function validateDefaults(defaults: DefaultsFile, origin: string): void {
  parseWithSchema(defaultsFileSchema, defaults, origin)
}

function validateContainer(container: ContainerConfig, origin: string): void {
  parseWithSchema(containerConfigSchema, container, origin)
  if (!isAbsolute(container.prefix)) throw new Error(`Container prefix must be an absolute path in ${origin}`)
  assertContainerName(container.name)
}
