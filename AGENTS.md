# WUR contributor context

WUR (Wine Unified Runner) is a TypeScript/Node.js CLI for managing portable Wine and Proton runtimes, components, containers (Wine prefixes), and Windows game launches on macOS and Linux. The README is the user-facing command reference. Node.js 18+ is supported.

## Project layout

- `src/cli.ts` defines Commander commands and the implicit `wur GAME.exe` form. Arguments following `--` in `run` must reach the executable unchanged.
- `src/commands/` connects CLI actions to services; `src/services/` implements configuration, runtime and component installation, prefix preparation, launching, and portable paths.
- `src/schemas/` contains Zod validation; `src/types/` defines corresponding TypeScript types. Update both and the resources/templates when extending configuration.
- `src/services/sources.ts` owns runtime metadata, platform compatibility, and ignored components. Runtime-owned components must not be installed as independent overrides or persisted in a container's `container.json`.
- `src/services/containers.ts` prepares prefixes and synchronizes component DLL overrides; disabling components normally changes registry overrides without deleting DLLs.
- `src/services/launch.ts` builds process environments and manages Wine processes. `src/services/graphics.ts` resolves the configured WineCX graphics backend.
- `resources/defaults.json` and `resources/wur-overrides.template.jsonc` are bundled assets. `test/` contains Node test runner tests.

## State and graphics

Persistent state is portable: by default it lives beside the executable in `user/`, `runtimes/`, `components/`, `containers/`, `downloads/`, and `config/`. `wur home set` can select another directory. Separate installations (for example `release/wur` and `~/wur/wur`) can have separate state. Treat all existing prefixes, game data, overrides, and caches as user data; do not delete or overwrite them as part of a normal build.

WineCX GPTK ships DXMT separately from Wine. WUR installs its DLLs into prefixes and uses process-local overrides to select a complete graphics stack. DXMT is the default; a direct `d3d12.dll` PE import in a 64-bit executable selects D3DMetal for that launch. Explicit `launch.graphicsBackend` settings take precedence; legacy `auto` maps to D3DMetal. Games that load D3D12 dynamically need an explicit override. Both backends provide DXGI, so they cannot simply be combined by enabling both sets of overrides in the same process. D3DMetal requires an independently supplied Apple GPTK payload: the framework and shared library under `Wine/lib/external`, plus its four x64 PE forwarders under `Wine/lib/external/wur-forwarders`. WUR backs up original runtime DLLs and installs the forwarders and Unix bridges during preparation. Do not redistribute Apple's payload or assume it is available. See the README for import details.

## Development and validation

- `npm run check` checks Biome formatting and TypeScript types.
- `npm test` builds and runs the test suite. Tests that switch the compiled CLI home must restore it in `finally`.
- Keep tests focused on stable behavior. Avoid assertions tied to the current host OS, architecture, release number, or a particular default component selection unless that platform policy is the behavior under test; use explicit inputs for platform-specific policy tests.
- `npm run build-binary` builds `release/wur` and preserves existing portable state. Never use `--clean` without explicit user authorization: it deletes the entire release directory and its data.
- `release/wur` is ignored by Git. Rebuilding it does not update an independently installed `wur` on `PATH`.
- Preserve unrelated worktree changes. Keep CLI help, README examples, schemas, types, templates, and tests consistent when behavior changes.
