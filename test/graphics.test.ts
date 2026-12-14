import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { resolveGraphicsBackend } from '../src/services/graphics.js'
import { buildLaunchEnvironment } from '../src/services/launch.js'
import { loadDefaults, newContainer } from '../src/services/config.js'
import { getPaths } from '../src/services/paths.js'
import type { InstalledRuntime } from '../src/types/index.js'

test('WineCX defaults to D3DMetal, requires its payload and permits explicit DXMT', async () => {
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
    for (const selection of [undefined, 'auto', 'd3dmetal'] as const) {
      container.launch.graphicsBackend = selection
      assert.equal(resolveGraphicsBackend(container, runtime), 'd3dmetal')
      const metal = buildLaunchEnvironment(container, runtime)
      assert.match(metal.WINEDLLOVERRIDES!, /d3d12,d3d12core,dxgi=b/)
      assert.equal(metal.CX_APPLEGPTK_LIBD3DSHARED_PATH, join(external, 'libd3dshared.dylib'))
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
