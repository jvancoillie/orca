import type { GitAdmissionTier } from '../../../shared/rpc-contract/source-control/git-admission-tier-params'
import { addWslEnvKeys } from '../../../shared/shell/wsl/wsl-env'
import { isTransientGitProbeError, readRemoteUrl } from '../../git/remotes/remote-url-probe'
import { UNSIGNED_REMOTE_NAME_LISTING_TTL_MS } from '../../git/remotes/remote-name-listing'
import { NEGATIVE_ENTRY_TTL_MS } from '../../git/remotes/remote-ref-probe-cache'
import { readLocalGitConfigSignature } from '../../github/repositories/local-git-config-signature'
import { probeGlabRemoteHost } from './glab-remote-host-probe'
import { resolveGlabSshProjectRef } from './glab-ssh-project-ref'
import {
  clearProjectRefInFlight,
  runProjectRefProbeOnce,
  type ProjectRefResolution
} from './project-ref-inflight'
import {
  _resetGlabUnauthenticatedHosts,
  getGlabPartialHosts,
  rememberGlabKnownHost,
  type LocalGitExecOptions
} from './gitlab-known-host-probe'
import {
  DEFAULT_GITLAB_HOSTS,
  parseGitLabProjectRef,
  parseGitLabProjectRefCandidate,
  type ProjectRef
} from './project-ref-parser'

const PROJECT_REF_CACHE_MAX_ENTRIES = 512

type CachedProjectRef = {
  value: ProjectRef | null
  expiresAt: number
  configSignature?: string
  missingCliRemote?: ProjectRef
}

const projectRefCache = new Map<string, CachedProjectRef>()

/** @internal - exposed for tests only */
export function _resetProjectRefCache(): void {
  projectRefCache.clear()
  clearProjectRefInFlight()
  _resetGlabUnauthenticatedHosts()
}

/** @internal - exposed for tests only */
export function _getProjectRefCacheSize(): number {
  return projectRefCache.size
}

function rememberProjectRefCacheEntry(
  cacheKey: string,
  value: ProjectRef | null,
  configSignature?: string,
  missingCliRemote?: ProjectRef
): void {
  // Git config signatures omit global Git, SSH and auth configuration, so signed hits also expire.
  projectRefCache.set(cacheKey, {
    value,
    expiresAt:
      Date.now() +
      (configSignature === undefined ? UNSIGNED_REMOTE_NAME_LISTING_TTL_MS : NEGATIVE_ENTRY_TTL_MS),
    ...(configSignature !== undefined ? { configSignature } : {}),
    ...(missingCliRemote ? { missingCliRemote } : {})
  })
  while (projectRefCache.size > PROJECT_REF_CACHE_MAX_ENTRIES) {
    const oldestKey = projectRefCache.keys().next().value
    if (oldestKey === undefined) {
      return
    }
    projectRefCache.delete(oldestKey)
  }
}

export async function getProjectRefForRemote(
  repoPath: string,
  remoteName: string,
  knownHosts: readonly string[] = DEFAULT_GITLAB_HOSTS,
  connectionId?: string | null,
  localGitOptions: LocalGitExecOptions = {}
): Promise<ProjectRef | null> {
  return getProjectRefForRemoteWithSignature(
    readLocalGitConfigSignature({ repoPath, connectionId, ...localGitOptions }),
    repoPath,
    remoteName,
    knownHosts,
    connectionId,
    localGitOptions
  )
}

export async function getProjectRefForRemoteWithSignature(
  initialSignature: Promise<string | undefined>,
  repoPath: string,
  remoteName: string,
  knownHosts: readonly string[] = DEFAULT_GITLAB_HOSTS,
  connectionId?: string | null,
  localGitOptions: LocalGitExecOptions = {}
): Promise<ProjectRef | null> {
  return (
    await resolveProjectRefWithSignature(
      initialSignature,
      repoPath,
      remoteName,
      knownHosts,
      connectionId,
      localGitOptions
    )
  ).project
}

export async function resolveProjectRefWithSignature(
  initialSignature: Promise<string | undefined>,
  repoPath: string,
  remoteName: string,
  knownHosts: readonly string[] = DEFAULT_GITLAB_HOSTS,
  connectionId?: string | null,
  localGitOptions: LocalGitExecOptions = {}
): Promise<ProjectRefResolution> {
  // Authenticated host inventory participates in cache identity so new logins invalidate old misses.
  const runtimeKey = connectionId ?? `local:${localGitOptions.wslDistro ?? 'host'}`
  const cacheKey = `${runtimeKey}\0${repoPath}\0${remoteName}\0${knownHosts.join(',')}`
  const configSignature = await initialSignature
  const cached = projectRefCache.get(cacheKey)
  if (cached) {
    if (
      cached.expiresAt > Date.now() &&
      (configSignature !== undefined || (!connectionId && !localGitOptions.wslDistro)) &&
      cached.configSignature === configSignature
    ) {
      return { project: cached.value }
    }
    if (
      !cached.missingCliRemote ||
      cached.expiresAt <= Date.now() ||
      cached.configSignature !== configSignature
    ) {
      projectRefCache.delete(cacheKey)
    }
  }

  return runProjectRefProbeOnce(`${cacheKey}\0${configSignature ?? ''}`, (ownsKey) =>
    resolveProjectRefForRemote(
      repoPath,
      remoteName,
      knownHosts,
      connectionId,
      cacheKey,
      ownsKey,
      localGitOptions,
      configSignature
    )
  )
}

async function resolveProjectRefForRemote(
  repoPath: string,
  remoteName: string,
  knownHosts: readonly string[],
  connectionId: string | null | undefined,
  cacheKey: string,
  ownsKey: () => boolean,
  localGitOptions: LocalGitExecOptions,
  configSignature: string | undefined
): Promise<ProjectRefResolution> {
  // Abandoned probes may answer their callers but must not overwrite newer cached identity.
  const publish = (value: ProjectRef | null, missingCliRemote?: ProjectRef): void => {
    if (ownsKey()) {
      rememberProjectRefCacheEntry(cacheKey, value, configSignature, missingCliRemote)
    }
  }
  try {
    const stdout = await readRemoteUrl(
      {
        repoPath,
        connectionId,
        ...(localGitOptions.wslDistro ? { wslDistro: localGitOptions.wslDistro } : {}),
        ...(localGitOptions.admissionTier ? { admissionTier: localGitOptions.admissionTier } : {})
      },
      remoteName,
      configSignature
    ).catch((error: unknown) => {
      if (!connectionId && !isTransientGitProbeError(error)) {
        publish(null)
      }
      return null
    })
    if (stdout === null) {
      return { project: null }
    }
    const result = parseGitLabProjectRef(stdout, knownHosts)
    if (result) {
      publish(result)
      return { project: result }
    }
    const partialHosts = getGlabPartialHosts(connectionId, localGitOptions)
    const partial = parseGitLabProjectRef(stdout, partialHosts)
    if (partial) {
      // Evidence from an unsettled discovery uses the same finite expiry and never remembers auth.
      publish(partial)
      return { project: partial }
    }

    const candidate = parseGitLabProjectRefCandidate(stdout)
    if (!candidate) {
      publish(null)
      return { project: null }
    }
    const cached = projectRefCache.get(cacheKey)
    // An unsigned SSH or WSL checkout can reuse absence only after re-reading its remote.
    if (
      cached &&
      cached.expiresAt > Date.now() &&
      cached.configSignature === configSignature &&
      cached.missingCliRemote?.host === candidate.host &&
      cached.missingCliRemote.path === candidate.path
    ) {
      return { project: null }
    }
    const execOptions = glabRepoExecOptions(repoPath, connectionId, localGitOptions)
    const resolution = await resolveGlabSshProjectRef(
      stdout,
      candidate,
      [...knownHosts, ...partialHosts],
      execOptions
    )
    if (resolution.kind === 'resolved') {
      publish(resolution.project)
      return { project: resolution.project }
    }
    if (resolution.kind === 'access-error') {
      return { project: null, accessError: resolution.error }
    }
    if (resolution.kind === 'rejected' || resolution.kind === 'cli-missing') {
      publish(null, resolution.kind === 'cli-missing' ? candidate : undefined)
      return { project: null }
    }
    const auth = await probeGlabRemoteHost(execOptions, candidate, connectionId, localGitOptions)
    if (auth === 'configured') {
      rememberGlabKnownHost(candidate.host, connectionId, localGitOptions)
      publish(candidate)
      return { project: candidate }
    }
    if (auth === 'cli-missing' || (resolution.kind === 'no-alias' && auth === 'unconfigured')) {
      publish(null, auth === 'cli-missing' ? candidate : undefined)
    }
    return { project: null }
  } catch {
    // A failed probe is not evidence that the remote is non-GitLab.
    return { project: null }
  }
}

export async function getProjectRef(
  repoPath: string,
  knownHosts?: readonly string[],
  connectionId?: string | null,
  localGitOptions: LocalGitExecOptions = {}
): Promise<ProjectRef | null> {
  return getProjectRefForRemote(repoPath, 'origin', knownHosts, connectionId, localGitOptions)
}

export function glabRepoExecOptions(
  repoPath: string,
  connectionId?: string | null,
  localGitOptions: LocalGitExecOptions = {}
): { cwd?: string; wslDistro?: string; admissionTier?: GitAdmissionTier } {
  return connectionId
    ? {}
    : {
        cwd: repoPath,
        ...(localGitOptions.wslDistro ? { wslDistro: localGitOptions.wslDistro } : {}),
        ...(localGitOptions.admissionTier ? { admissionTier: localGitOptions.admissionTier } : {})
      }
}

// An explicit project must use its API host, even inside a local checkout.
export function glabHostnameArgs(
  projectRef: Pick<ProjectRef, 'host'> | null | undefined
): string[] {
  return projectRef?.host ? ['--hostname', projectRef.host] : []
}

/** mr/issue reject --hostname, and older glab resolves a bare -R against its default host, not the cwd remote; use GITLAB_HOST. */
export function glabHostEnvOptions(projectRef: Pick<ProjectRef, 'host'> | null | undefined): {
  env?: NodeJS.ProcessEnv
} {
  if (!projectRef?.host) {
    return {}
  }
  const env: NodeJS.ProcessEnv = { ...process.env, GITLAB_HOST: projectRef.host }
  if (process.platform === 'win32') {
    // Environment values cross wsl.exe only when named in WSLENV.
    addWslEnvKeys(env, ['GITLAB_HOST'])
  }
  return { env }
}
