import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { type ChildProcess, spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { ContainerConfig, InstalledRuntime, SpawnResult } from '../types/index.js'

export const SHARED_WINE_USERNAME = 'user'

interface ManagedWineLaunch {
  pid: number
  runtime: InstalledRuntime
  env: NodeJS.ProcessEnv
}

const managedWineLaunches = new Map<number, ManagedWineLaunch>()
let pruningManagedLaunches = false

/**
 * A Wine program can outlive its command-line loader. On POSIX, starting the
 * loader detached creates a new process group whose id is the loader's PID;
 * killing the negative PID then reaches Wine and every descendant in that
 * launch without touching the caller's terminal process group.
 */
function terminateLaunchGroup(pid: number): void {
  try {
    if (process.platform === 'win32') process.kill(pid, 'SIGKILL')
    else process.kill(-pid, 'SIGKILL')
  } catch {
    // The loader may already have reaped every process in its group.
  }
}

function requestWineServerShutdown(launch: ManagedWineLaunch): void {
  if (!launch.runtime.wineserver || !existsSync(launch.runtime.wineserver)) return
  try {
    const wineserver = spawn(launch.runtime.wineserver, ['-k'], {
      env: launch.env,
      stdio: 'ignore',
      detached: process.platform !== 'win32'
    })
    wineserver.once('error', () => undefined)
    wineserver.unref()
  } catch {
    // The process group termination remains the reliable fallback.
  }
}

function pruneManagedWineLaunches(): void {
  if (pruningManagedLaunches) return
  pruningManagedLaunches = true
  for (const launch of managedWineLaunches.values()) {
    requestWineServerShutdown(launch)
    terminateLaunchGroup(launch.pid)
  }
  managedWineLaunches.clear()
}

// `exit` only permits synchronous cleanup, which is exactly what process
// group termination needs. Signal handlers cover closing a terminal as well
// as Ctrl+C, where Node would otherwise terminate before this handler runs.
process.once('exit', pruneManagedWineLaunches)
const terminationSignals: NodeJS.Signals[] = ['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGTERM']
const signalExitCode: Partial<Record<NodeJS.Signals, number>> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGTERM: 15
}
for (const signal of terminationSignals) {
  process.once(signal, () => {
    pruneManagedWineLaunches()
    process.exit(128 + (signalExitCode[signal] || 1))
  })
}

/**
 * `close` waits for every inherited pipe to close. Wine helper processes can
 * retain those descriptors after the game process exits, leaving a CLI stuck
 * at its final line. `exit` is the lifecycle event of the command we started.
 */
function waitForProcessExit(child: ChildProcess, errorPrefix: string, closePipes: boolean): Promise<SpawnResult> {
  return new Promise<SpawnResult>((resolve, reject) => {
    child.once('error', (error) => reject(new Error(`${errorPrefix}: ${error.message}`)))
    child.once('exit', (code, signal) => {
      if (closePipes) {
        child.stdout?.destroy()
        child.stderr?.destroy()
      }
      resolve({ code, signal })
    })
  })
}

function steamClientPath(): string {
  const configured = process.env.WUR_STEAM_ROOT || process.env.PROTON_CLI_STEAM_ROOT
  if (configured) return configured
  const choices = [join(homedir(), '.steam', 'steam'), join(homedir(), '.local', 'share', 'Steam')]
  return choices.find(existsSync) || choices[0]
}

const DXMT_DLL_OVERRIDES = 'd3d10core,d3d11,dxgi,winemetal=n,b;d3d12,d3d12core=b'
const D3DMETAL_DLL_OVERRIDES = 'd3d10,d3d10_1,d3d10core,d3d11,d3d12,d3d12core,dxgi=b;nvapi,nvapi64,nvngx,winemetal=b'

function enabledEnvironment(entries: Array<[boolean, string, string]>): NodeJS.ProcessEnv {
  return Object.fromEntries(entries.filter(([enabled]) => enabled).map(([, key, value]) => [key, value]))
}

function appendEnvironmentValue(previous: string | undefined, value: string, separator: string): string {
  return previous ? `${previous}${separator}${value}` : value
}

export function buildLaunchEnvironment(
  container: ContainerConfig,
  runtime: InstalledRuntime,
  gameId = container.name,
  installPath?: string
): NodeJS.ProcessEnv {
  const launch = container.launch
  const isProton = runtime.kind === 'proton'
  const isLinux = process.platform === 'linux'
  const isMac = process.platform === 'darwin'
  const isWineCx = runtime.source === 'winecx-gptk'
  const hasNvapi = container.components.dxvkNvapi.enabled
  const usesD3dMetal = launch.graphicsBackend === 'auto' || launch.graphicsBackend === 'd3dmetal'
  const customEnvironment = Object.fromEntries(
    Object.entries(launch.environment).map(([key, value]) => [key, String(value)])
  )
  const environment: NodeJS.ProcessEnv = {
    ...process.env,
    ...customEnvironment,
    ...enabledEnvironment([
      [launch.fsr, 'WINE_FULLSCREEN_FSR_STRENGTH', String(launch.fsrSharpness)],
      [launch.showFps && isMac, 'MTL_HUD_ENABLED', '1'],
      [launch.showFps && !isMac, 'DXVK_HUD', 'fps'],
      [launch.dxvkFrameRate !== null, 'DXVK_FRAME_RATE', String(launch.dxvkFrameRate)],
      [Boolean(installPath) && isLinux, 'STEAM_COMPAT_INSTALL_PATH', installPath || '']
    ]),
    // Keep the Windows identity stable across Wine, CrossOver, GPTK and
    // Proton. HOME intentionally remains the real host home; the portable
    // Windows profile is provided by drive_c/users/user in each prefix.
    USER: SHARED_WINE_USERNAME,
    USERNAME: SHARED_WINE_USERNAME,
    LOGNAME: SHARED_WINE_USERNAME,
    WINEPREFIX: container.prefix,
    WINE_FULLSCREEN_FSR: launch.fsr ? '1' : '0'
  }
  if (isWineCx)
    environment.DYLD_FALLBACK_LIBRARY_PATH = [join(runtime.path, 'Wine', 'lib'), environment.DYLD_FALLBACK_LIBRARY_PATH]
      .filter(Boolean)
      .join(':')
  if (launch.verboseLogs) {
    environment.WINEDEBUG ||= '+fixme'
    environment.DXVK_LOG_LEVEL ||= 'info'
    environment.VKD3D_DEBUG ||= 'fixme'
  }
  if (isProton) {
    Object.assign(environment, {
      STEAM_COMPAT_CLIENT_INSTALL_PATH: steamClientPath(),
      STEAM_COMPAT_DATA_PATH: container.prefix,
      PROTONPATH: runtime.path,
      ...enabledEnvironment([
        [!launch.enableEsync, 'PROTON_NO_ESYNC', '1'],
        [!launch.enableFsync, 'PROTON_NO_FSYNC', '1'],
        [launch.enableWayland, 'PROTON_ENABLE_WAYLAND', '1'],
        [launch.enableWayland && launch.enableHdr, 'PROTON_ENABLE_HDR', '1'],
        [launch.enableWow64, 'PROTON_USE_WOW64', '1'],
        [hasNvapi, 'PROTON_ENABLE_NVAPI', '1'],
        [hasNvapi, 'DXVK_NVAPI_ALLOW_OTHER_DRIVERS', '1'],
        [!hasNvapi, 'PROTON_DISABLE_NVAPI', '1']
      ])
    })
    environment.STEAM_COMPAT_APP_ID ||= '0'
    environment.SteamAppId ||= environment.STEAM_COMPAT_APP_ID
    environment.SteamGameId ||= `wur-${gameId}`
    environment.PROTON_LOG_DIR ||= container.prefix
  } else {
    environment.WINEDLLOVERRIDES = appendEnvironmentValue(environment.WINEDLLOVERRIDES, 'winemenubuilder.exe=d', ';')
    Object.assign(
      environment,
      enabledEnvironment([
        [launch.enableEsync, 'WINEESYNC', '1'],
        [launch.enableFsync && isLinux, 'WINEFSYNC', '1'],
        [launch.enableMsync && isMac, 'WINEMSYNC', '1'],
        [launch.enableWow64 && isLinux, 'WINEARCH', 'wow64'],
        [hasNvapi && isLinux, 'DXVK_ENABLE_NVAPI', '1'],
        [hasNvapi && isLinux, 'DXVK_NVAPI_ALLOW_OTHER_DRIVERS', '1']
      ])
    )
    if (launch.enableWayland && isLinux) {
      environment.DISPLAY = ''
      if (launch.enableHdr) environment.DXVK_HDR = '1'
    }
  }
  if (isWineCx) {
    if (usesD3dMetal)
      environment.CX_APPLEGPTK_LIBD3DSHARED_PATH = join(runtime.path, 'Wine', 'lib', 'external', 'libd3dshared.dylib')
    else delete environment.CX_APPLEGPTK_LIBD3DSHARED_PATH
    environment.WINEDLLOVERRIDES = appendEnvironmentValue(
      environment.WINEDLLOVERRIDES,
      usesD3dMetal ? D3DMETAL_DLL_OVERRIDES : DXMT_DLL_OVERRIDES,
      ';'
    )
  }
  return environment
}

export async function runRuntime(
  container: ContainerConfig,
  runtime: InstalledRuntime,
  command: string[],
  options: {
    protonVerb?: 'run' | 'waitforexitandrun' | 'runinprefix'
    cwd?: string
    inheritStdio?: boolean
    installPath?: string
    extraEnv?: NodeJS.ProcessEnv
    onStart?: () => void
  } = {}
): Promise<SpawnResult> {
  if (!existsSync(runtime.bin)) throw new Error(`Runtime executable is missing: ${runtime.bin}`)
  const protonVerb = options.protonVerb || 'run'
  const args = runtime.kind === 'proton' ? [protonVerb, ...command] : command
  const env = {
    ...buildLaunchEnvironment(container, runtime, container.name, options.installPath),
    ...options.extraEnv
  }
  env.PROTON_VERB = protonVerb
  const inheritsStdio = options.inheritStdio !== false
  const child = spawn(runtime.bin, args, {
    cwd: options.cwd,
    env,
    stdio: inheritsStdio ? 'inherit' : 'pipe',
    detached: process.platform !== 'win32'
  })
  if (!inheritsStdio) {
    child.stdout?.resume()
    child.stderr?.resume()
  }
  if (child.pid) options.onStart?.()
  if (child.pid) managedWineLaunches.set(child.pid, { pid: child.pid, runtime, env })
  try {
    return await waitForProcessExit(child, `Could not run ${runtime.bin}`, !inheritsStdio)
  } finally {
    if (child.pid) {
      // `exit` can be emitted while Wine descendants still run. Prune that
      // launch before WUR itself returns control to the shell.
      terminateLaunchGroup(child.pid)
      managedWineLaunches.delete(child.pid)
    }
  }
}

/** Stops background Wine services for this self-contained prefix. */
export async function stopWineServer(
  container: ContainerConfig,
  runtime: InstalledRuntime,
  quiet = false
): Promise<void> {
  if (!runtime.wineserver || !existsSync(runtime.wineserver)) return
  const child = spawn(runtime.wineserver, ['-k'], {
    env: buildLaunchEnvironment(container, runtime),
    stdio: quiet ? 'ignore' : 'inherit'
  })
  // wineserver returns 1 when there is no active server, which is already the
  // desired state. A cleanup failure must not mask the game's exit status.
  await waitForProcessExit(child, `Could not stop wineserver for ${container.name}`, false).catch(() => undefined)
}

export async function initializePrefix(
  container: ContainerConfig,
  runtime: InstalledRuntime,
  options: { quiet?: boolean; onProgress?: (elapsedMs: number) => void } = {}
): Promise<boolean> {
  const marker =
    runtime.kind === 'proton' ? join(container.prefix, 'pfx', 'system.reg') : join(container.prefix, 'system.reg')
  if (existsSync(marker)) return false
  await mkdir(container.prefix, { recursive: true })
  const env = buildLaunchEnvironment(container, runtime)
  if (container.architecture === 'win32') env.WINEARCH = 'win32'
  if (container.architecture === 'wow64' && runtime.kind !== 'proton') env.WINEARCH = 'wow64'

  const args = runtime.kind === 'proton' ? ['run', 'wineboot', '--init'] : ['wineboot', '--init']
  if (!options.quiet) console.error(`Creating wine container ${container.name} (${container.architecture})…`)
  const startedAt = Date.now()
  options.onProgress?.(0)
  const child = spawn(runtime.bin, args, { env, stdio: options.quiet ? 'ignore' : 'inherit' })
  const heartbeat = options.onProgress
    ? setInterval(() => options.onProgress?.(Date.now() - startedAt), 1000)
    : undefined
  let result: SpawnResult
  try {
    result = await waitForProcessExit(child, 'Could not initialize prefix', false)
  } finally {
    if (heartbeat) clearInterval(heartbeat)
  }
  if (result.code !== 0) throw new Error(`Prefix initialization failed with status ${result.code ?? result.signal}`)
  await stopWineServer(container, runtime, options.quiet)
  return true
}
