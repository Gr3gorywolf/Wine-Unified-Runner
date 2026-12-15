import { release as osRelease } from 'node:os'
import type { ComponentName, ComponentRecommendation, RuntimeSource, RuntimeSourceInfo } from '../types/index.js'

const runtimeSourceNames = new Set<RuntimeSource>([
  'ge-proton',
  'proton',
  'proton-archive',
  'proton-cachyos',
  'wine-lutris',
  'wine-crossover',
  'wine-staging-macos',
  'game-porting-toolkit',
  'winecx-gptk'
])

export const runtimeSources: Record<RuntimeSource, RuntimeSourceInfo> = {
  'ge-proton': {
    id: 'ge-proton',
    label: 'GE-Proton',
    apiUrl: 'https://api.github.com/repos/GloriousEggroll/proton-ge-custom/releases',
    kind: 'proton',
    platforms: ['linux'],
    ignoredComponents: ['dxvk', 'dxvk-nvapi', 'vkd3d', 'dxvk-macos', 'dxmt']
  },
  proton: {
    id: 'proton',
    label: 'Valve Proton',
    apiUrl: 'https://api.github.com/repos/ValveSoftware/Proton/releases',
    kind: 'proton',
    platforms: ['linux'],
    ignoredComponents: ['dxvk', 'dxvk-nvapi', 'vkd3d', 'dxvk-macos', 'dxmt']
  },
  'proton-archive': {
    id: 'proton-archive',
    label: 'Proton Archive (Kron4ek)',
    apiUrl: 'https://api.github.com/repos/Kron4ek/proton-archive/releases',
    kind: 'proton',
    platforms: ['linux'],
    ignoredComponents: ['dxvk', 'dxvk-nvapi', 'vkd3d', 'dxvk-macos', 'dxmt']
  },
  'proton-cachyos': {
    id: 'proton-cachyos',
    label: 'Proton-CachyOS',
    apiUrl: 'https://api.github.com/repos/CachyOS/proton-cachyos/releases',
    kind: 'proton',
    platforms: ['linux'],
    ignoredComponents: ['dxvk', 'dxvk-nvapi', 'vkd3d', 'dxvk-macos', 'dxmt']
  },
  'wine-lutris': {
    id: 'wine-lutris',
    label: 'Wine-Lutris',
    apiUrl: 'https://api.github.com/repos/lutris/wine/releases',
    kind: 'wine',
    platforms: ['linux'],
    ignoredComponents: ['dxvk-macos', 'dxmt']
  },
  'wine-crossover': {
    id: 'wine-crossover',
    label: 'Wine-CrossOver',
    apiUrl: 'https://api.github.com/repos/Heroic-Games-Launcher/wine-crossover/releases',
    kind: 'crossover',
    platforms: ['darwin'],
    ignoredComponents: ['dxvk', 'dxvk-nvapi', 'vkd3d', 'dxmt']
  },
  'wine-staging-macos': {
    id: 'wine-staging-macos',
    label: 'Wine-Staging macOS (Gcenx)',
    apiUrl: 'https://api.github.com/repos/Gcenx/macOS_Wine_builds/releases',
    kind: 'wine',
    platforms: ['darwin'],
    ignoredComponents: ['dxvk', 'dxvk-nvapi', 'vkd3d', 'dxmt'],
    stagingOnly: true
  },
  'game-porting-toolkit': {
    id: 'game-porting-toolkit',
    label: 'Game Porting Toolkit',
    apiUrl: 'https://api.github.com/repos/Gcenx/game-porting-toolkit/releases',
    kind: 'toolkit',
    platforms: ['darwin'],
    architectures: ['arm64'],
    ignoredComponents: ['dxvk', 'dxvk-nvapi', 'vkd3d', 'dxvk-macos', 'dxmt']
  },
  'winecx-gptk': {
    id: 'winecx-gptk',
    label: 'WineCX GPTK (dappermint)',
    apiUrl: 'https://api.github.com/repos/dappermint/winecx-gptk/releases',
    kind: 'toolkit',
    platforms: ['darwin'],
    architectures: ['arm64'],
    ignoredComponents: ['dxvk', 'dxvk-nvapi', 'vkd3d', 'dxvk-macos', 'dxmt']
  }
}

export const componentNames: ComponentName[] = [
  'dxvk',
  'dxvk-nvapi',
  'vkd3d',
  'dxvk-macos',
  'dxmt',
  'eac-runtime',
  'battleye-runtime',
  'umu'
]

export function isRuntimeSource(value: string): value is RuntimeSource {
  return runtimeSourceNames.has(value as RuntimeSource)
}

/** Whether a runtime owns this component itself or cannot accept its override. */
export function ignoresComponent(source: RuntimeSource, component: ComponentName): boolean {
  return runtimeSources[source].ignoredComponents.includes(component)
}

export function sourcesForPlatform(includeAll = false): RuntimeSourceInfo[] {
  return Object.values(runtimeSources).filter((source) => includeAll || canRunRuntimeOnThisSystem(source.id))
}

export function canRunRuntimeOnThisSystem(source: RuntimeSource): boolean {
  const runtime = runtimeSources[source]
  if (!runtime.platforms.includes(process.platform)) return false
  if (runtime.architectures && !runtime.architectures.includes(process.arch)) return false
  if (source === 'winecx-gptk' && Number.parseInt(osRelease(), 10) < 25) return false
  return true
}

export function compatibleComponentRecommendations(includeAll = false): ComponentRecommendation[] {
  const linux: ComponentRecommendation[] = [
    { name: 'dxvk', recommended: true, note: 'Direct3D 9/10/11 for Wine prefixes' },
    { name: 'vkd3d', recommended: true, note: 'Direct3D 12 for Wine prefixes' },
    { name: 'dxvk-nvapi', recommended: false, note: 'Enable when using a supported NVIDIA driver' },
    { name: 'eac-runtime', recommended: true, note: 'Easy Anti-Cheat runtime' },
    { name: 'battleye-runtime', recommended: true, note: 'BattlEye runtime' },
    { name: 'umu', recommended: false, note: 'Optional Steam Runtime launcher integration' }
  ]
  const mac: ComponentRecommendation[] = [
    {
      name: 'dxvk-macos',
      recommended: true,
      note: 'DXVK for Wine Staging prefixes; CrossOver and GPTK are left untouched'
    },
    { name: 'dxmt', recommended: false, note: 'Downloadable for manual experimentation; not injected into containers' }
  ]
  const current = process.platform === 'linux' ? linux : process.platform === 'darwin' ? mac : []
  if (!includeAll) return current
  return [...linux, ...mac.filter((candidate) => !linux.some((existing) => existing.name === candidate.name))]
}

export function isArchiveAsset(name: string): boolean {
  return /\.tar\.(gz|xz|zst)$/i.test(name)
}

export function assetMatchesArchitecture(source: RuntimeSource, assetName: string): boolean {
  if (!isArchiveAsset(assetName)) return false
  if (source === 'winecx-gptk') return assetName === 'Libraries.tar.gz'
  if (source === 'ge-proton') {
    const armAsset = /-(aarch64|arm64)\.tar\.(gz|xz|zst)$/i.test(assetName)
    return process.arch === 'arm64' ? armAsset : !armAsset
  }
  if (source === 'proton-cachyos') {
    const desired = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x86_64' : ''
    return Boolean(desired) && assetName.endsWith(`-${desired}.tar.xz`)
  }
  return true
}
