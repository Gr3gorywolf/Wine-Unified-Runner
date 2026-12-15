import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { importsD3d12, resolveGraphicsBackend } from '../src/services/graphics.js'
import { buildLaunchEnvironment } from '../src/services/launch.js'
import { loadDefaults, newContainer } from '../src/services/config.js'
import { getPaths } from '../src/services/paths.js'
import type { InstalledRuntime } from '../src/types/index.js'

test('WineCX preserves bundled DXMT by default and selects complete D3DMetal stack for DX12', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wur-graphics-'))
  try {
    const paths = { ...getPaths(), defaults: join(root, 'defaults.json'), bundledDefaults: join(root, 'absent.json') }
    const container = newContainer('graphics', await loadDefaults(paths), paths)
    container.runtime.source = 'winecx-gptk'
    const runtime: InstalledRuntime = {
      id: 'winecx-gptk--test',
      source: 'winecx-gptk',
      version: 'test',
      kind: 'toolkit',
      path: root,
      bin: join(root, 'Wine/bin/wine64'),
      installedAt: 'test',
      release: { date: '', download: 'https://example.invalid', notesUrl: 'https://example.invalid' }
    }
    assert.equal(resolveGraphicsBackend(container, runtime), 'dxmt')
    const defaultEnv = buildLaunchEnvironment(container, runtime)
    assert.match(defaultEnv.WINEDLLOVERRIDES!, /d3d10core,d3d11,dxgi,winemetal=n,b/)
    assert.equal(defaultEnv.CX_APPLEGPTK_LIBD3DSHARED_PATH, undefined)
    container.launch.graphicsBackend = 'auto'
    assert.throws(() => resolveGraphicsBackend(container, runtime), /requires an imported GPTK payload/)
    container.launch.graphicsBackend = 'dxmt'
    assert.equal(resolveGraphicsBackend(container, runtime), 'dxmt')
    const dxmt = buildLaunchEnvironment(container, runtime)
    assert.match(dxmt.WINEDLLOVERRIDES!, /d3d10core,d3d11,dxgi,winemetal=n,b/)
    assert.equal(dxmt.CX_APPLEGPTK_LIBD3DSHARED_PATH, undefined)

    const external = join(root, 'Wine/lib/external')
    await mkdir(join(external, 'D3DMetal.framework'), { recursive: true })
    await writeFile(join(external, 'D3DMetal.framework/D3DMetal'), '')
    await writeFile(join(external, 'libd3dshared.dylib'), '')
    await mkdir(join(external, 'wur-forwarders'), { recursive: true })
    for (const name of ['d3d10.dll', 'd3d11.dll', 'd3d12.dll', 'dxgi.dll']) {
      await writeFile(join(external, 'wur-forwarders', name), '')
    }
    for (const selection of ['auto', 'd3dmetal'] as const) {
      container.launch.graphicsBackend = selection
      assert.equal(resolveGraphicsBackend(container, runtime), 'd3dmetal')
      const metal = buildLaunchEnvironment(container, runtime)
      assert.match(metal.WINEDLLOVERRIDES!, /d3d12,d3d12core,dxgi=b/)
      assert.equal(metal.CX_APPLEGPTK_LIBD3DSHARED_PATH, join(external, 'libd3dshared.dylib'))
    }
    container.launch.graphicsBackend = undefined
    assert.equal(resolveGraphicsBackend(container, runtime), 'dxmt')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('DX12 detection reads PE imports rather than SDK names or embedded strings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wur-pe-imports-'))
  try {
    const image = Buffer.alloc(0x600)
    image.write('MZ')
    image.writeUInt32LE(0x80, 0x3c)
    image.write('PE\0\0', 0x80)
    image.writeUInt16LE(1, 0x86) // one section
    image.writeUInt16LE(0xf0, 0x94) // optional header size
    image.writeUInt16LE(0x20b, 0x98) // PE32+
    image.writeUInt32LE(0x1000, 0x98 + 120) // import directory RVA
    const section = 0x98 + 0xf0
    image.writeUInt32LE(0x400, section + 16) // raw size
    image.writeUInt32LE(0x1000, section + 12) // virtual address
    image.writeUInt32LE(0x200, section + 20) // raw offset
    image.write('D3D12SDKPath', 0x380)

    const legacy = join(root, 'legacy.exe')
    image.writeUInt32LE(0x1040, 0x200 + 12)
    image.write('d3d11.dll\0', 0x240)
    await writeFile(legacy, image)
    assert.equal(importsD3d12(legacy), false)

    const dx12 = join(root, 'dx12.exe')
    image.write('D3D12.DLL\0', 0x240)
    await writeFile(dx12, image)
    assert.equal(importsD3d12(dx12), true)
    assert.equal(importsD3d12(join(root, 'missing.exe')), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
