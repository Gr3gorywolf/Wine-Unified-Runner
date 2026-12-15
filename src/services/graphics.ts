import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { ContainerConfig, InstalledRuntime } from '../types/index.js'

/** Detect a direct Direct3D 12 import without mistaking bundled SDK files for the game's renderer. */
export function importsD3d12(executable: string): boolean {
  try {
    if (statSync(executable).size > 128 * 1024 * 1024) return false
    const image = readFileSync(executable)
    if (image.toString('ascii', 0, 2) !== 'MZ') return false
    const pe = image.readUInt32LE(0x3c)
    if (image.toString('ascii', pe, pe + 4) !== 'PE\0\0') return false
    const sections = image.readUInt16LE(pe + 6)
    const optionalSize = image.readUInt16LE(pe + 20)
    const optional = pe + 24
    // Apple's D3DMetal payload only supports 64-bit Windows executables.
    if (image.readUInt16LE(optional) !== 0x20b || optionalSize < 128) return false
    const importRva = image.readUInt32LE(optional + 120)
    if (!importRva) return false
    const sectionTable = optional + optionalSize
    const fileOffset = (rva: number): number | undefined => {
      for (let i = 0; i < sections; i++) {
        const section = sectionTable + i * 40
        const size = image.readUInt32LE(section + 16)
        const address = image.readUInt32LE(section + 12)
        if (rva >= address && rva - address < size) return image.readUInt32LE(section + 20) + rva - address
      }
      return undefined
    }
    const imports = fileOffset(importRva)
    if (imports === undefined) return false
    for (let i = 0; i < 256; i++) {
      const entry = imports + i * 20
      const nameRva = image.readUInt32LE(entry + 12)
      if (!nameRva) break
      const nameOffset = fileOffset(nameRva)
      if (nameOffset === undefined) continue
      const end = image.indexOf(0, nameOffset)
      if (
        end > nameOffset &&
        end - nameOffset < 256 &&
        image.toString('ascii', nameOffset, end).toLowerCase() === 'd3d12.dll'
      ) {
        return true
      }
    }
  } catch {
    // Unknown, missing, or malformed executables keep the bundled DXMT default.
  }
  return false
}

/** Preserve bundled DXMT by default; legacy `auto` explicitly selects D3DMetal. */
export function resolveGraphicsBackend(
  container: ContainerConfig,
  runtime: InstalledRuntime
): 'dxmt' | 'd3dmetal' | undefined {
  if (runtime.source !== 'winecx-gptk') return undefined
  const selected =
    container.launch.graphicsBackend === 'auto' || container.launch.graphicsBackend === 'd3dmetal' ? 'd3dmetal' : 'dxmt'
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
