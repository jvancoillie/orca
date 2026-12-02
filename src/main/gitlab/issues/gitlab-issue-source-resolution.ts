import { listCachedRemoteNames, shouldProbeGitRemote } from '../../git/remotes/remote-name-listing'
import type { IssueSourcePreference } from '../../../shared/repository/repo-types'
import { readLocalGitConfigSignature } from '../../github/repositories/local-git-config-signature'
import { resolveProjectRefWithSignature } from '../projects/gitlab-project-ref-resolution'
import type { LocalGitExecOptions } from '../projects/gitlab-known-host-probe'
import type { ProjectRefResolution } from '../projects/project-ref-inflight'
import type { ProjectRef } from '../projects/project-ref-parser'

export async function getIssueProjectRef(
  repoPath: string,
  knownHosts?: readonly string[],
  connectionId?: string | null,
  localGitOptions: LocalGitExecOptions = {}
): Promise<ProjectRef | null> {
  return (
    await getIssueProjectRefWithSignature(
      readLocalGitConfigSignature({ repoPath, connectionId, ...localGitOptions }),
      repoPath,
      knownHosts,
      connectionId,
      localGitOptions
    )
  ).project
}

async function getIssueProjectRefWithSignature(
  initialSignature: Promise<string | undefined>,
  repoPath: string,
  knownHosts?: readonly string[],
  connectionId?: string | null,
  localGitOptions: LocalGitExecOptions = {}
): Promise<ProjectRefResolution> {
  const resolve = (remote: string) =>
    resolveProjectRefWithSignature(
      initialSignature,
      repoPath,
      remote,
      knownHosts,
      connectionId,
      localGitOptions
    )
  const originPromise = resolve('origin')
  const upstream = (await shouldProbeGitRemote(repoPath, 'upstream', connectionId, localGitOptions))
    ? await resolve('upstream')
    : null
  if (upstream?.project) {
    return upstream
  }
  const origin = await originPromise
  if (origin.project) {
    return origin
  }
  return getProjectRefForOtherRemote(
    repoPath,
    connectionId,
    localGitOptions,
    resolve,
    upstream?.accessError ?? origin.accessError
  )
}

// Match glab project inference even when remotes use nonstandard names.
async function getProjectRefForOtherRemote(
  repoPath: string,
  connectionId: string | null | undefined,
  localGitOptions: LocalGitExecOptions,
  resolve: (remote: string) => Promise<ProjectRefResolution>,
  accessError?: ProjectRefResolution['accessError']
): Promise<ProjectRefResolution> {
  const remotes = await listCachedRemoteNames(repoPath, connectionId, localGitOptions)
  const otherRemotes = (remotes ?? []).filter((name) => name !== 'origin' && name !== 'upstream')
  // glab prioritizes a remote named gitlab.
  otherRemotes.sort((a, b) => Number(b === 'gitlab') - Number(a === 'gitlab'))
  for (const remoteName of otherRemotes) {
    const result = await resolve(remoteName)
    if (result.project) {
      return result
    }
    accessError ??= result.accessError
  }
  return { project: null, ...(accessError ? { accessError } : {}) }
}

export type ResolvedIssueSource = {
  source: ProjectRef | null
  /** True when explicit upstream is gone and resolver fell back to origin. */
  fellBack: boolean
}

export async function resolveIssueSource(
  repoPath: string,
  preference: IssueSourcePreference | undefined,
  knownHosts?: readonly string[],
  connectionId?: string | null,
  localGitOptions: LocalGitExecOptions = {}
): Promise<ResolvedIssueSource> {
  const { source, fellBack } = await resolveIssueSourceForList(
    repoPath,
    preference,
    knownHosts,
    connectionId,
    localGitOptions
  )
  return { source, fellBack }
}

export async function resolveIssueSourceForList(
  repoPath: string,
  preference: IssueSourcePreference | undefined,
  knownHosts?: readonly string[],
  connectionId?: string | null,
  localGitOptions: LocalGitExecOptions = {}
): Promise<ResolvedIssueSource & Pick<ProjectRefResolution, 'accessError'>> {
  const initialSignature = readLocalGitConfigSignature({
    repoPath,
    connectionId,
    ...localGitOptions
  })
  const resolve = (remote: string) =>
    resolveProjectRefWithSignature(
      initialSignature,
      repoPath,
      remote,
      knownHosts,
      connectionId,
      localGitOptions
    )
  if (preference === 'upstream') {
    const upstream = await resolve('upstream')
    if (upstream.project) {
      return { source: upstream.project, fellBack: false }
    }
    const origin = await resolve('origin')
    if (origin.project) {
      return { source: origin.project, fellBack: true }
    }
    return {
      source: null,
      fellBack: false,
      accessError: upstream.accessError ?? origin.accessError
    }
  }
  const resolution =
    preference === 'origin'
      ? await resolve('origin')
      : await getIssueProjectRefWithSignature(
          initialSignature,
          repoPath,
          knownHosts,
          connectionId,
          localGitOptions
        )
  return { source: resolution.project, fellBack: false, accessError: resolution.accessError }
}
