import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { ContainerConfig, InstalledRuntime } from '../types/index.js'

/** Select the configured WineCX backend; legacy `auto` uses the default. */
export function resolveGraphicsBackend(
  container: ContainerConfig,
  runtime: InstalledRuntime
): 'dxmt' | 'd3dmetal' | undefined {
  if (runtime.source !== 'winecx-gptk') return undefined
  const selected = container.launch.graphicsBackend === 'dxmt' ? 'dxmt' : 'd3dmetal'
  if (selected === 'd3dmetal') {
    const external = join(runtime.path, 'Wine', 'lib', 'external')
    if (
      !existsSync(join(external, 'D3DMetal.framework', 'D3DMetal')) ||
      !existsSync(join(external, 'libd3dshared.dylib')) ||
      !['d3d10.dll', 'd3d11.dll', 'd3d12.dll', 'dxgi.dll'].every((name) =>
        existsSync(join(external, 'wur-forwarders', name))
      )
    ) {
      throw new Error(
        'D3DMetal requires an imported GPTK payload in this WineCX runtime (Wine/lib/external). To use DXMT instead, set launch.graphicsBackend=dxmt.'
      )
    }
  }
  return selected
}
