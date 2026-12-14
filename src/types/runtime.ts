import type { ChecksumAlgorithm } from './network.js'

export type RuntimeSource =
  | 'ge-proton'
  | 'proton'
  | 'proton-archive'
  | 'proton-cachyos'
  | 'wine-lutris'
  | 'wine-crossover'
  | 'wine-staging-macos'
  | 'game-porting-toolkit'
  | 'winecx-gptk'

export type RuntimeKind = 'proton' | 'wine' | 'toolkit' | 'crossover'

export interface RuntimeRelease {
  source: RuntimeSource
  version: string
  date: string
  download: string
  size: number
  checksum?: string
  checksumAlgorithm?: ChecksumAlgorithm
  notesUrl: string
  latest?: boolean
}

export interface InstalledRuntime {
  id: string
  source: RuntimeSource
  version: string
  kind: RuntimeKind
  path: string
  bin: string
  wineserver?: string
  installedAt: string
  release: Pick<RuntimeRelease, 'date' | 'download' | 'notesUrl'>
}

export interface ContainerRuntimeRef {
  source: RuntimeSource
  version: string
}
