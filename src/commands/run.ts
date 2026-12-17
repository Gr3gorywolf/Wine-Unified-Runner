import { dirname, resolve } from 'node:path'
import {
  applyGameOverrideExpressions,
  applyGameOverrides,
  loadContainer,
  loadGameOverrides
} from '../services/config.js'
import { ensureDefaultContainer, prepareContainer } from '../services/containers.js'
import { containerPrepareProgressReporter } from './containers.js'
import { runRuntime, stopWineServer } from '../services/launch.js'
import { getPaths } from '../services/paths.js'
import type { RunOptions } from '../types/index.js'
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
    : await ensureDefaultContainer(paths, false)
  const reportPreparation = containerPrepareProgressReporter(json)
  const reportLaunch = (state: string, progress: number, message: string) => {
    const event = { name: container.name, state, progress, message }
    if (json) console.log(JSON.stringify(event))
    else console.error(`[${progress}%] ${message}`)
  }
  reportLaunch('selecting-container', 0, `Preparing container "${container.name}" for launch…`)
  const launchContainer = applyGameOverrides(container, effectiveOverrides)
  const detectedDx12 =
    launchContainer.runtime.source === 'winecx-gptk' &&
    launchContainer.launch.graphicsBackend === undefined &&
    importsD3d12(executablePath)
  if (detectedDx12) launchContainer.launch.graphicsBackend = 'd3dmetal'
  // The prefix may still contain DLLs and registry overrides from an earlier
  // launch. Always synchronize it with container.json before applying this
  // game's temporary component selection.
  const base = await prepareContainer(container, paths, {
    persist: false,
    quiet: true,
    onProgress: (event) => reportPreparation({ ...event, progress: Math.floor(event.progress * 0.8) })
  })
  const changesComponents = JSON.stringify(container.components) !== JSON.stringify(launchContainer.components)
  const needsD3dMetal =
    base.runtime.source === 'winecx-gptk' &&
    (launchContainer.launch.graphicsBackend === 'auto' || launchContainer.launch.graphicsBackend === 'd3dmetal')
  let restoreComponents = false
  let execution!: Awaited<ReturnType<typeof runRuntime>>
  try {
    if (changesComponents || needsD3dMetal) {
      restoreComponents = changesComponents
      await prepareContainer(launchContainer, paths, {
        persist: false,
        quiet: true,
        onProgress: (event) => reportPreparation({ ...event, progress: 80 + Math.floor(event.progress * 0.1) })
      })
    }
    reportLaunch('launching', 93, `Launching ${executablePath}…`)
    try {
      const backend = resolveGraphicsBackend(launchContainer, base.runtime)
      // Resolve the default without changing the container configuration.
      const executionContainer = structuredClone(launchContainer)
      if (backend) {
        executionContainer.launch.graphicsBackend = backend
        if (!json) console.error(`Graphics backend: ${backend}`)
      }
      execution = await runRuntime(executionContainer, base.runtime, [executablePath, ...gameArgs], {
        protonVerb: base.runtime.kind === 'proton' ? 'waitforexitandrun' : 'run',
        cwd: options.cwd ? resolve(options.cwd) : dirname(executablePath),
        installPath: dirname(executablePath),
        inheritStdio: !json,
        onStart: () => reportLaunch('running', 95, `Running ${executablePath}…`),
        extraEnv: await componentRuntimeEnvironment(launchContainer, base.runtime)
      })
    } finally {
      await stopWineServer(launchContainer, base.runtime, json)
    }
  } finally {
    // A failed preparation can already have copied DLLs or changed the
    // registry, so restore even when the executable never started.
    if (restoreComponents) {
      reportLaunch('restoring-container', 97, 'Restoring container components…')
      await prepareContainer(container, paths, { persist: false, quiet: true })
    }
  }
  if (json) console.log(JSON.stringify({ ...execution, name: container.name, state: 'completed', progress: 100 }))
  else reportLaunch('completed', 100, `Launch finished with status ${execution.code ?? execution.signal}.`)
  if (execution.code !== 0) process.exitCode = execution.code || 1
}
