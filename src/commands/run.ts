import { dirname, resolve } from 'node:path'
import {
  applyGameOverrideExpressions,
  applyGameOverrides,
  hasGameLaunchOverrides,
  loadContainer,
  loadGameOverrides
} from '../services/config.js'
import { ensureDefaultContainer, prepareContainer } from '../services/containers.js'
import { runRuntime, stopWineServer } from '../services/launch.js'
import { getPaths } from '../services/paths.js'
import type { RunOptions } from '../types/index.js'
import { output } from '../utils/output.js'
import { componentRuntimeEnvironment } from '../utils/runtimeEnvironment.js'
import { importsD3d12, resolveGraphicsBackend } from '../services/graphics.js'

export async function runExecutable(
  executable: string,
  gameArgs: string[],
  options: RunOptions,
  json: boolean
): Promise<void> {
  const paths = getPaths()
  const executablePath = resolve(executable)
  const gameOverrides = await loadGameOverrides(executablePath, paths)
  const effectiveOverrides = applyGameOverrideExpressions(gameOverrides.overrides, options.set)
  const selectedContainer = options.container || effectiveOverrides.containerName
  const container = selectedContainer
    ? await loadContainer(selectedContainer, paths)
    : await ensureDefaultContainer(paths)
  const launchContainer = applyGameOverrides(container, effectiveOverrides)
  const detectedDx12 =
    launchContainer.runtime.source === 'winecx-gptk' &&
    launchContainer.launch.graphicsBackend === undefined &&
    importsD3d12(executablePath)
  if (detectedDx12) launchContainer.launch.graphicsBackend = 'd3dmetal'
  const prepared = await prepareContainer(launchContainer, paths, {
    persist: !hasGameLaunchOverrides(effectiveOverrides) && !detectedDx12
  })
  const execution = await (async () => {
    try {
      const backend = resolveGraphicsBackend(prepared.container, prepared.runtime)
      // Resolve the default without changing the container configuration.
      const executionContainer = structuredClone(prepared.container)
      if (backend) {
        executionContainer.launch.graphicsBackend = backend
        if (!json) console.error(`Graphics backend: ${backend}`)
      }
      return await runRuntime(executionContainer, prepared.runtime, [executablePath, ...gameArgs], {
        protonVerb: prepared.runtime.kind === 'proton' ? 'waitforexitandrun' : 'run',
        cwd: options.cwd ? resolve(options.cwd) : dirname(executablePath),
        installPath: dirname(executablePath),
        extraEnv: await componentRuntimeEnvironment(prepared.container, prepared.runtime)
      })
    } finally {
      await stopWineServer(prepared.container, prepared.runtime)
    }
  })()
  if (json) output(execution, true)
  if (execution.code !== 0) process.exitCode = execution.code || 1
}
