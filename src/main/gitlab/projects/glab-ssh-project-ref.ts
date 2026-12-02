import {
  glabExecFileAsync,
  type GlabExecOptions
} from '../../git/command-runner/hosted-cli/glab-exec-file'
import { addWslEnvKeys } from '../../../shared/shell/wsl/wsl-env'
import { parseGlabApiResponse } from '../requests/glab-api-response'
import { acquire, release } from '../requests/glab-request-admission'
import type { ClassifiedError } from '../../../shared/errors/classified-error'
import { classifiedCodeHostError as classified } from '../../../shared/source-control/code-host-failure-copy'
import { isGlabCommandMissing } from './glab-command-availability'
import { isCompletedGlabFailure } from './gitlab-known-host-probe'
import { encodedProject } from './project-path-encoding'
import {
  normalizeGitLabHost,
  parseGitLabProjectRefCandidate,
  type ProjectRef
} from './project-ref-parser'

type SshProjectResolution =
  | { kind: 'no-alias' | 'unavailable' | 'rejected' | 'cli-missing' }
  | { kind: 'resolved'; project: ProjectRef }
  | { kind: 'access-error'; error: ClassifiedError }

function isSshRemote(remoteUrl: string): boolean {
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(remoteUrl.trim())?.[1]?.toLowerCase()
  return scheme === undefined || scheme === 'ssh' || scheme === 'git+ssh'
}

async function probeGlab(args: string[], options: GlabExecOptions) {
  await acquire()
  try {
    return await glabExecFileAsync(args, options)
  } finally {
    release()
  }
}

export async function resolveGlabSshProjectRef(
  remoteUrl: string,
  candidate: ProjectRef,
  knownHosts: readonly string[],
  execOptions: GlabExecOptions
): Promise<SshProjectResolution> {
  if (!isSshRemote(remoteUrl)) {
    return { kind: 'no-alias' }
  }
  const env = { ...process.env, GLAB_SEND_TELEMETRY: 'false', GLAB_CHECK_UPDATE: 'false' }
  if (execOptions.wslDistro) {
    addWslEnvKeys(env, ['GLAB_SEND_TELEMETRY', 'GLAB_CHECK_UPDATE'])
  }
  const options = { ...execOptions, env, timeout: 5000, maxBuffer: 1024 * 1024 }

  let host: string | undefined
  try {
    const hosts = [...new Set(knownHosts.map(normalizeGitLabHost))]
    const [first, ...others] = hosts
    if (!first) {
      return { kind: 'no-alias' }
    }
    const readAlias = (apiHost: string) =>
      probeGlab(['config', 'get', 'ssh_host', '--host', apiHost], options)
    // An absent executable should not trigger several independent WSL fallbacks.
    const firstAlias = await readAlias(first)
    const aliases = [firstAlias, ...(await Promise.all(others.map(readAlias)))]
    if (aliases.some((alias) => typeof alias?.stdout !== 'string')) {
      return { kind: 'unavailable' }
    }
    const matches = hosts.filter(
      (_, index) => normalizeGitLabHost(aliases[index].stdout) === candidate.host
    )
    if (matches.length > 1) {
      return { kind: 'rejected' }
    }
    host = matches[0]
  } catch (error) {
    return { kind: (await isGlabCommandMissing(error, options)) ? 'cli-missing' : 'unavailable' }
  }
  if (!host) {
    return { kind: 'no-alias' }
  }

  let stdout: string | undefined
  try {
    stdout = (
      await probeGlab(
        ['api', '-i', '--hostname', host, `projects/${encodedProject(candidate.path)}`],
        options
      )
    )?.stdout
  } catch (error) {
    if (!isCompletedGlabFailure(error)) {
      return { kind: 'unavailable' }
    }
    const { stdout } = error as { stdout?: string }
    const status = /^HTTP\/\S+ (\d{3})\b/.exec(stdout ?? '')?.[1]
    if (status === '401' || status === '403') {
      return {
        kind: 'access-error',
        error:
          status === '401'
            ? classified('unknown', 'gitlab.projectAuthRequired')
            : classified('permission_denied', 'gitlab.projectReadPermissionDenied')
      }
    }
    return { kind: status === '404' ? 'rejected' : 'unavailable' }
  }
  if (!stdout?.trim()) {
    return { kind: 'unavailable' }
  }
  let project: { path_with_namespace?: unknown; ssh_url_to_repo?: unknown } | null
  try {
    project = JSON.parse(parseGlabApiResponse(stdout).body)
  } catch {
    return { kind: 'unavailable' }
  }
  if (
    typeof project?.path_with_namespace !== 'string' ||
    typeof project.ssh_url_to_repo !== 'string'
  ) {
    return { kind: 'unavailable' }
  }

  const sshRef = parseGitLabProjectRefCandidate(project.ssh_url_to_repo)
  const expectedPath = candidate.path.toLowerCase()
  if (
    sshRef?.host !== candidate.host ||
    sshRef.path.toLowerCase() !== expectedPath ||
    project.path_with_namespace.toLowerCase() !== expectedPath
  ) {
    return { kind: 'rejected' }
  }
  return { kind: 'resolved', project: { host, path: project.path_with_namespace } }
}
