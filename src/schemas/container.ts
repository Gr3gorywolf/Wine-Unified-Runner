import { z } from 'zod'
import {
  containerComponentsSchema,
  optionalContainerComponentsSchema,
  partialContainerComponentsSchema
} from './components.js'
import { containerRuntimeRefSchema } from './runtime.js'

export const launchOptionsSchema = z
  .object({
    graphicsBackend: z.enum(['auto', 'dxmt', 'd3dmetal']).optional(),
    enableEsync: z.boolean(),
    enableFsync: z.boolean(),
    enableMsync: z.boolean(),
    enableWayland: z.boolean(),
    enableHdr: z.boolean(),
    enableWow64: z.boolean(),
    showFps: z.boolean(),
    dxvkFrameRate: z.number().finite().nullable(),
    fsr: z.boolean(),
    fsrSharpness: z.number().finite(),
    verboseLogs: z.boolean(),
    environment: z.record(z.string(), z.string())
  })
  .strict()

export const containerConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    name: z.string().min(1).max(64),
    createdAt: z.string(),
    updatedAt: z.string(),
    prefix: z.string().min(1),
    architecture: z.enum(['win32', 'win64', 'wow64']),
    runtime: containerRuntimeRefSchema,
    components: containerComponentsSchema,
    launch: launchOptionsSchema
  })
  .strict()

/** The on-disk form may omit components the selected runtime ignores. */
export const storedContainerConfigSchema = containerConfigSchema.extend({
  components: optionalContainerComponentsSchema
})

export const defaultsFileSchema = z
  .object({
    schemaVersion: z.literal(1),
    container: z
      .object({
        architecture: z.enum(['win32', 'win64', 'wow64']),
        runtime: containerRuntimeRefSchema,
        components: containerComponentsSchema,
        launch: launchOptionsSchema
      })
      .strict()
  })
  .strict()

export const appConfigSchema = z
  .object({ schemaVersion: z.literal(1), defaultContainer: z.string().optional(), home: z.string().min(1).optional() })
  .strict()

const partialLaunch = launchOptionsSchema.partial()

export const gameOverridesSchema = z
  .object({
    containerName: z.string().min(1).max(64).optional(),
    components: partialContainerComponentsSchema.optional(),
    launch: partialLaunch.optional()
  })
  .strict()

export const containerManifestSchema = z
  .object({
    schemaVersion: z.literal(1).optional(),
    runtime: z
      .object({ source: containerRuntimeRefSchema.shape.source.optional(), version: z.string().min(1).optional() })
      .strict()
      .optional(),
    architecture: z.enum(['win32', 'win64', 'wow64']).optional(),
    components: partialContainerComponentsSchema.optional(),
    launch: partialLaunch.optional()
  })
  .strict()
