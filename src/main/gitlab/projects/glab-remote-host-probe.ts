import {
  glabExecFileAsync,
  type GlabExecOptions
} from '../../git/command-runner/hosted-cli/glab-exec-file'
import { isTransientGitProbeError } from '../../git/remotes/remote-url-probe'
import { isGlabCommandMissing } from './glab-command-availability'
import {
  isCompletedGlabFailure,
  isGlabHostKnownUnauthenticated,
  parseGlabAuthStatusHosts,
  rememberGlabHostUnauthenticated,
  type LocalGitExecOptions
} from './gitlab-known-host-probe'
import { normalizeGitLabHost, type ProjectRef } from './project-ref-parser'

export async function probeGlabRemoteHost(
  options: GlabExecOptions,
  projectRef: Pick<ProjectRef, 'host'>,
  connectionId?: string | null,
  localGitOptions: LocalGitExecOptions = {}
): Promise<'configured' | 'unconfigured' | 'unavailable' | 'cli-missing'> {
  // Share negative auth results per host across all repository identity misses.
  if (isGlabHostKnownUnauthenticated(projectRef.host, connectionId, localGitOptions)) {
    return 'unconfigured'
  }
  try {
    const result = await glabExecFileAsync(
      ['auth', 'status', '--hostname', projectRef.host],
      options
    )
    // An empty successful response supplies no evidence about the targeted host.
    return result?.stdout.trim() || result?.stderr.trim() ? 'configured' : 'unavailable'
  } catch (error) {
    if (await isGlabCommandMissing(error, options)) {
      return 'cli-missing'
    }
    if (!isCompletedGlabFailure(error) || isTransientGitProbeError(error)) {
      return 'unavailable'
    }
    const { stdout, stderr } = error as { stdout?: string; stderr?: string }
    const output = `${stdout ?? ''}
${stderr ?? ''}`
    if (/\bHTTP\s+(?:429|5\d\d)\b/i.test(output)) {
      return 'unavailable'
    }
    // A configured host stays routable when auth verification fails, including expired tokens.
    if (
      parseGlabAuthStatusHosts(output)
        .map(normalizeGitLabHost)
        .includes(normalizeGitLabHost(projectRef.host))
    ) {
      return 'configured'
    }
    // auth status has no machine-readable form and uses exit 1 for both absence and failure.
    if (/\b(?:not logged in|has not been authenticated with glab)\b/i.test(output)) {
      rememberGlabHostUnauthenticated(projectRef.host, connectionId, localGitOptions)
      return 'unconfigured'
    }
    return 'unavailable'
  }
}
