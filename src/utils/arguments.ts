import { InvalidArgumentError } from 'commander'

/** Commander parser for options which may be specified more than once. */
export function collectOption(value: string, previous: string[] = []): string[] {
  return [...previous, value]
}

/** Commander parser for positive integer option values such as --limit. */
export function positiveInteger(value: string): number {
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed < 1) throw new InvalidArgumentError('Expected a positive integer.')
  return parsed
}

function firstCommandTokenIndex(argv: string[]): number | undefined {
  for (const [index, token] of argv.entries()) {
    if (token === '--') break
    if (token === '--json') continue
    if (token.startsWith('-')) continue
    return index
  }
  return undefined
}

/** Inserts the native `run` command for the documented `wur GAME.exe` form. */
export function normalizeExecutableFallback(argv: string[], isExecutable: (value: string) => boolean): string[] {
  const index = firstCommandTokenIndex(argv)
  if (index === undefined || !isExecutable(argv[index])) return argv
  return [...argv.slice(0, index), 'run', ...argv.slice(index)]
}

export interface RunPassthroughArguments {
  cliArguments: string[]
  executableArguments: string[]
}

/** Removes the run-command `--` boundary before Commander parses WUR options. */
export function splitRunPassthroughArguments(argv: string[]): RunPassthroughArguments {
  const commandIndex = firstCommandTokenIndex(argv)
  const separatorIndex = argv.indexOf('--')
  if (commandIndex === undefined || argv[commandIndex] !== 'run' || separatorIndex < commandIndex) {
    return { cliArguments: argv, executableArguments: [] }
  }
  return {
    cliArguments: argv.slice(0, separatorIndex),
    executableArguments: argv.slice(separatorIndex + 1)
  }
}
