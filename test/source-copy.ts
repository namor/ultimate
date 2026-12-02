import { constants } from 'node:fs'
import { cp, mkdir, readdir, rename, symlink, writeFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'

export async function linkDependencies(root: string) {
  const target = join(root, 'node_modules')
  await mkdir(target)
  for (const name of await readdir(resolve('node_modules'))) {
    if (name.startsWith('.vite')) continue
    await symlink(resolve('node_modules', name), join(target, name))
  }
}

/** Copy this checkout without Git into the empty folder `root`, linking its installed packages, for a server to run from. */
export async function copySource(root: string) {
  const source = resolve('.')
  await cp(source, root, {
    recursive: true,
    // Clone where supported; dependencies are linked below, and build and cache output is never source.
    mode: constants.COPYFILE_FICLONE,
    filter: (path) =>
      !relative(source, path)
        .split(sep)
        .some(
          (part) =>
            part === '.git' ||
            part === 'node_modules' ||
            part === 'dist' ||
            part.startsWith('.vite'),
        ),
  })
  await linkDependencies(root)
  const config = join(root, 'vite.config.ts')
  await rename(config, join(root, 'vite.config.source.ts'))
  await writeFile(
    config,
    `import { fileURLToPath } from 'node:url'
import { mergeConfig } from 'vite-plus'
import base from './vite.config.source.ts'

// Ignore stale native events from the initial copy of these immutable configs.
const files = ['vite.config.ts', 'vite.config.source.ts'].map((file) =>
  fileURLToPath(new URL(file, import.meta.url)),
)
const config = mergeConfig(base, {
  cacheDir: '.vite-cache',
  server: { watch: { ignored: [(file: string) => files.includes(file)] } },
})
// Replace entries instead of merging them: optimize on page requests, not at fixture boot.
export default { ...config, optimizeDeps: { ...config.optimizeDeps, entries: [] } }
`,
  )
}
