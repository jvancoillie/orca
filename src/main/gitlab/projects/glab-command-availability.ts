import { stat } from 'node:fs/promises'
import type { GlabExecOptions } from '../../git/command-runner/hosted-cli/glab-exec-file'
import { isCompletedGlabFailure } from './gitlab-known-host-probe'

export async function isGlabCommandMissing(
  error: unknown,
  options: GlabExecOptions
): Promise<boolean> {
  const failure = error as NodeJS.ErrnoException & { stderr?: string }
  if (failure?.code === 'ENOENT' && typeof failure.path === 'string') {
    if (!/(^|[\\/])glab(?:\.exe)?$/i.test(failure.path)) {
      return false
    }
    // A vanished checkout can produce the same spawn error as a missing executable.
    return !options.cwd || (await stat(options.cwd).catch(() => null))?.isDirectory() === true
  }
  return (
    isCompletedGlabFailure(error) &&
    (error as { code?: unknown }).code === 127 &&
    /(?:^|:\s*)glab:\s*(?:command )?not found\s*$/im.test(failure.stderr ?? '')
  )
}
