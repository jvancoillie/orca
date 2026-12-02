import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { glabExecFileAsync } from '../../git/command-runner/hosted-cli/glab-exec-file'
import { listIssues } from '../issues/gitlab-issue-queries'
import { resolveIssueSource } from '../issues/gitlab-issue-source-resolution'
import { listMergeRequests } from '../merge-requests/merge-request-list'
import { getMergeRequestForBranch } from '../merge-requests/merge-request-lookup'
import { listWorkItems } from '../work-items/work-item-queries'
import { _resetKnownHostsCache } from './gitlab-known-host-probe'
import {
  _getProjectRefCacheSize,
  _resetProjectRefCache,
  getProjectRefForRemote,
  glabHostnameArgs
} from './gitlab-project-ref-resolution'

vi.mock('../../git/command-runner/hosted-cli/glab-exec-file', () => ({
  glabExecFileAsync: vi.fn()
}))

const knownHosts = ['gitlab.com', 'forge.example.test', 'other.example.test']
let repo: string

function addRemote(name: string, url: string): void {
  execFileSync('git', ['remote', 'add', name, url], { cwd: repo })
}

function response(stdout: string) {
  return { stdout, stderr: '' }
}

function failure(stderr: string, stdout = '', message = 'glab failed') {
  return Object.assign(new Error(message), {
    code: 1,
    killed: false,
    signal: null,
    outputTruncated: false,
    stdout,
    stderr
  })
}

function projectResponse(path = 'Group/Project') {
  return response(
    JSON.stringify({
      path_with_namespace: path,
      ssh_url_to_repo: `git@transport.example.test:${path}.git`,
      web_url: `https://forge.example.test/gitlab/${path}`
    })
  )
}

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'orca-gitlab-project-'))
  execFileSync('git', ['init', '-q'], { cwd: repo })
  _resetProjectRefCache()
  _resetKnownHostsCache()
  vi.mocked(glabExecFileAsync).mockReset()
  vi.mocked(glabExecFileAsync).mockImplementation(async (args) => {
    if (args[0] === 'config') {
      return response(args.at(-1) === 'forge.example.test' ? 'transport.example.test\n' : '')
    }
    if (args.join(' ') === 'api -i --hostname forge.example.test projects/group%2Fproject') {
      return projectResponse()
    }
    throw new Error('Unexpected glab destination')
  })
})

afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(repo, { recursive: true, force: true })
})

describe('GitLab project resolution', () => {
  it('resolves the selected SSH remote and keeps the canonical API reference after serialization', async () => {
    addRemote('origin', 'git@gitlab.com:another/project.git')
    addRemote('fork', 'ssh://git@transport.example.test:2222/group/project.git')
    vi.stubEnv('GLAB_CONFIG_DIR', '/custom/glab')
    vi.stubEnv('GITLAB_HOST', 'other.example.test')
    const fixture = vi.mocked(glabExecFileAsync).getMockImplementation()!
    vi.mocked(glabExecFileAsync).mockImplementation((args, options) => {
      if (
        options?.env?.GLAB_CONFIG_DIR !== '/custom/glab' ||
        options?.env?.GITLAB_HOST !== 'other.example.test'
      ) {
        throw new Error('The caller environment was lost')
      }
      return fixture(args, options)
    })

    const project = await getProjectRefForRemote(repo, 'fork', knownHosts)
    expect(project).toEqual({ host: 'forge.example.test', path: 'Group/Project' })
    expect(glabHostnameArgs(JSON.parse(JSON.stringify(project)))).toEqual([
      '--hostname',
      'forge.example.test'
    ])
    expect(await getProjectRefForRemote(repo, 'origin', knownHosts)).toEqual({
      host: 'gitlab.com',
      path: 'another/project'
    })
  })

  it('uses the HTTPS host without probing configured SSH aliases', async () => {
    addRemote('origin', 'https://transport.example.test/group/project.git')
    vi.mocked(glabExecFileAsync).mockImplementation(async (args) => {
      if (args.join(' ') === 'auth status --hostname transport.example.test') {
        return response('transport.example.test')
      }
      throw new Error('Unexpected SSH alias probe for an HTTPS remote')
    })
    await expect(getProjectRefForRemote(repo, 'origin', knownHosts)).resolves.toEqual({
      host: 'transport.example.test',
      path: 'group/project'
    })
    expect(glabExecFileAsync).toHaveBeenCalledTimes(1)
  })

  it('reuses a verified SSH project without running another glab command', async () => {
    addRemote('origin', 'git@transport.example.test:group/project.git')
    const project = { host: 'forge.example.test', path: 'Group/Project' }
    await expect(getProjectRefForRemote(repo, 'origin', knownHosts)).resolves.toEqual(project)
    const calls = vi.mocked(glabExecFileAsync).mock.calls.length
    await expect(getProjectRefForRemote(repo, 'origin', knownHosts)).resolves.toEqual(project)
    expect(glabExecFileAsync).toHaveBeenCalledTimes(calls)
  })

  it('caches a missing local remote and invalidates the miss when Git config changes', async () => {
    expect(() =>
      execFileSync('git', ['remote', 'get-url', 'origin'], { cwd: repo, stdio: 'pipe' })
    ).toThrow(/No such remote/)
    await expect(getProjectRefForRemote(repo, 'origin', knownHosts)).resolves.toBeNull()
    expect(_getProjectRefCacheSize()).toBe(1)
    await expect(getProjectRefForRemote(repo, 'origin', knownHosts)).resolves.toBeNull()
    expect(glabExecFileAsync).not.toHaveBeenCalled()

    addRemote('origin', 'https://gitlab.com/group/project.git')
    await expect(getProjectRefForRemote(repo, 'origin', knownHosts)).resolves.toEqual({
      host: 'gitlab.com',
      path: 'group/project'
    })
  })

  it('retries incomplete project probes instead of caching an absence', async () => {
    addRemote('origin', 'git@transport.example.test:group/project.git')
    const fixture = vi.mocked(glabExecFileAsync).getMockImplementation()!
    let pending = 0
    vi.mocked(glabExecFileAsync).mockImplementation(async (args, options) => {
      if (args[0] === 'api') {
        pending++
        if (pending === 1) {
          throw Object.assign(new Error('timeout'), { stderr: 'connection timed out' })
        }
        if (pending === 2) {
          return response('')
        }
      }
      return fixture(args, options)
    })
    await expect(getProjectRefForRemote(repo, 'origin', knownHosts)).resolves.toBeNull()
    await expect(getProjectRefForRemote(repo, 'origin', knownHosts)).resolves.toBeNull()
    await expect(getProjectRefForRemote(repo, 'origin', knownHosts)).resolves.toEqual({
      host: 'forge.example.test',
      path: 'Group/Project'
    })
  })

  it('rejects ambiguous aliases and a mismatched project returned by the API', async () => {
    addRemote('origin', 'git@transport.example.test:group/project.git')
    const fixture = vi.mocked(glabExecFileAsync).getMockImplementation()!
    vi.mocked(glabExecFileAsync).mockImplementation((args, options) =>
      args[0] === 'config'
        ? Promise.resolve(response('transport.example.test'))
        : fixture(args, options)
    )
    await expect(getProjectRefForRemote(repo, 'origin', knownHosts)).resolves.toBeNull()

    _resetProjectRefCache()
    vi.mocked(glabExecFileAsync).mockImplementation((args, options) =>
      args[0] === 'api' ? Promise.resolve(projectResponse('other/project')) : fixture(args, options)
    )
    await expect(getProjectRefForRemote(repo, 'origin', knownHosts)).resolves.toBeNull()
  })
})

describe('GitLab project resolution failures', () => {
  it('caches a private non-GitLab remote after glab confirms it is not configured', async () => {
    addRemote('origin', 'git@git.example.test:team/app.git')
    vi.mocked(glabExecFileAsync).mockImplementation(async (args) => {
      if (args[0] === 'config') {
        return response('')
      }
      throw failure('X git.example.test has not been authenticated with glab; run glab auth login.')
    })

    await expect(getProjectRefForRemote(repo, 'origin', knownHosts)).resolves.toBeNull()
    const firstProbeCount = vi.mocked(glabExecFileAsync).mock.calls.length
    expect(firstProbeCount).toBeGreaterThan(0)
    await expect(getProjectRefForRemote(repo, 'origin', knownHosts)).resolves.toBeNull()
    expect(glabExecFileAsync).toHaveBeenCalledTimes(firstProbeCount)
  })

  it('caches a completed GitLab 404 instead of retrying the project lookup', async () => {
    addRemote('origin', 'git@transport.example.test:group/project.git')
    const fixture = vi.mocked(glabExecFileAsync).getMockImplementation()!
    vi.mocked(glabExecFileAsync).mockImplementation(async (args, options) => {
      if (args[0] === 'api') {
        throw failure('', 'HTTP/1.1 404 Not Found\r\n\r\n{}')
      }
      return fixture(args, options)
    })

    await expect(getProjectRefForRemote(repo, 'origin', knownHosts)).resolves.toBeNull()
    vi.mocked(glabExecFileAsync).mockImplementation(fixture)
    await expect(getProjectRefForRemote(repo, 'origin', knownHosts)).resolves.toBeNull()
  })

  it('keeps an expired configured host routable so the issue list reports the auth failure', async () => {
    addRemote('origin', 'git@expired.example.test:group/project.git')
    vi.mocked(glabExecFileAsync).mockImplementation(async (args) => {
      if (args[0] === 'config') {
        return response('')
      }
      if (args[0] === 'auth') {
        throw failure('expired.example.test\n  X could not authenticate (HTTP 401)')
      }
      if (args[0] === 'api' && args[3] === 'expired.example.test') {
        throw failure('', 'HTTP/1.1 401 Unauthorized\r\n\r\n{}', 'HTTP 401 Unauthorized')
      }
      throw new Error('Unexpected glab destination')
    })

    const result = await listIssues(repo, 20, 'origin')
    expect(result.items).toEqual([])
    expect(result.error).toEqual({ type: 'unknown', message: expect.stringContaining('HTTP 401') })
  })

  it.each([401, 403])(
    'surfaces and retries an alias project lookup with HTTP %s',
    async (status) => {
      addRemote('origin', 'git@transport.example.test:group/project.git')
      const fixture = vi.mocked(glabExecFileAsync).getMockImplementation()!
      vi.mocked(glabExecFileAsync).mockImplementation(async (args, options) => {
        if (args.join(' ') === 'auth status') {
          return response('forge.example.test')
        }
        if (args.at(-1) === 'projects/group%2Fproject') {
          throw failure('', `HTTP/1.1 ${status} Access Error\r\n\r\n{}`)
        }
        return fixture(args, options)
      })

      await expect(getProjectRefForRemote(repo, 'origin', knownHosts)).resolves.toBeNull()
      await expect(getMergeRequestForBranch(repo, 'feature', 42)).resolves.toBeNull()
      const expected = {
        items: [],
        error: {
          type: status === 401 ? 'unknown' : 'permission_denied',
          code:
            status === 401 ? 'gitlab.projectAuthRequired' : 'gitlab.projectReadPermissionDenied',
          message: expect.stringContaining(`HTTP ${status}`)
        }
      }
      await expect(listIssues(repo, 20, 'origin')).resolves.toMatchObject(expected)
      await expect(listMergeRequests(repo, 'opened', 1, 20, 'origin')).resolves.toMatchObject(
        expected
      )
      await expect(listWorkItems(repo, 'opened', 1, 20, 'origin')).resolves.toMatchObject(expected)
      vi.mocked(glabExecFileAsync).mockImplementation((args, options) => {
        if (
          args.at(-1)?.startsWith('projects/Group%2FProject/issues?') &&
          args[3] === 'forge.example.test'
        ) {
          return Promise.resolve(response('[{"iid":42,"title":"Project issue","state":"opened"}]'))
        }
        return fixture(args, options)
      })
      await expect(listIssues(repo, 20, 'origin')).resolves.toMatchObject({
        items: [{ number: 42 }]
      })
    }
  )

  it('continues to a verified origin when upstream cannot be accessed', async () => {
    addRemote('origin', 'git@gitlab.com:origin/project.git')
    addRemote('upstream', 'git@transport.example.test:group/project.git')
    const fixture = vi.mocked(glabExecFileAsync).getMockImplementation()!
    vi.mocked(glabExecFileAsync).mockImplementation(async (args, options) => {
      if (args.join(' ') === 'auth status') {
        return response('forge.example.test')
      }
      if (args.at(-1) === 'projects/group%2Fproject') {
        throw failure('', 'HTTP/1.1 403 Forbidden\r\n\r\n{}')
      }
      if (
        args.at(-1)?.startsWith('projects/origin%2Fproject/issues?') &&
        args[3] === 'gitlab.com'
      ) {
        return response('[{"iid":42,"title":"Origin issue","state":"opened"}]')
      }
      return fixture(args, options)
    })
    await expect(resolveIssueSource(repo, 'upstream', knownHosts)).resolves.toEqual({
      source: { host: 'gitlab.com', path: 'origin/project' },
      fellBack: true
    })
    await expect(resolveIssueSource(repo, undefined, knownHosts)).resolves.toEqual({
      source: { host: 'gitlab.com', path: 'origin/project' },
      fellBack: false
    })
    await expect(listIssues(repo, 20, 'upstream')).resolves.toMatchObject({
      items: [{ number: 42 }]
    })
  })

  it('returns the upstream access error when origin also fails', async () => {
    addRemote('upstream', 'git@transport.example.test:group/upstream.git')
    addRemote('origin', 'git@transport.example.test:group/origin.git')
    const fixture = vi.mocked(glabExecFileAsync).getMockImplementation()!
    vi.mocked(glabExecFileAsync).mockImplementation(async (args, options) => {
      if (args.join(' ') === 'auth status') {
        return response('forge.example.test')
      }
      if (args.at(-1) === 'projects/group%2Fupstream') {
        throw failure('', 'HTTP/1.1 403 Forbidden\r\n\r\n{}')
      }
      if (args.at(-1) === 'projects/group%2Forigin') {
        throw failure('', 'HTTP/1.1 401 Unauthorized\r\n\r\n{}')
      }
      return fixture(args, options)
    })

    await expect(listIssues(repo, 20)).resolves.toMatchObject({
      items: [],
      error: { type: 'permission_denied', code: 'gitlab.projectReadPermissionDenied' }
    })
  })

  it.each([
    Object.assign(new Error('spawn glab ENOENT'), { code: 'ENOENT', path: 'glab' }),
    Object.assign(failure('/bin/sh: 1: glab: not found'), { code: 127 })
  ])('caches a confirmed missing glab executable', async (error) => {
    addRemote('origin', 'git@git.example.test:team/app.git')
    vi.mocked(glabExecFileAsync).mockRejectedValue(error)
    await expect(getProjectRefForRemote(repo, 'origin', knownHosts)).resolves.toBeNull()
    await expect(getProjectRefForRemote(repo, 'origin', knownHosts)).resolves.toBeNull()
    expect(glabExecFileAsync).toHaveBeenCalledTimes(1)
  })

  it.skipIf(process.platform === 'win32')(
    'reuses confirmed CLI absence when the remote has no local config signature',
    async () => {
      addRemote('origin', 'git@git.example.test:team/app.git')
      const options = { wslDistro: 'fixture' }
      vi.mocked(glabExecFileAsync).mockRejectedValue(
        Object.assign(failure('/bin/sh: 1: glab: not found'), { code: 127 })
      )
      await expect(
        getProjectRefForRemote(repo, 'origin', knownHosts, null, options)
      ).resolves.toBeNull()
      await expect(
        getProjectRefForRemote(repo, 'origin', knownHosts, null, options)
      ).resolves.toBeNull()
      expect(glabExecFileAsync).toHaveBeenCalledTimes(1)
    }
  )

  it.each([429, 503])('retries HTTP %s from the alias project lookup', async (status) => {
    addRemote('origin', 'git@transport.example.test:group/project.git')
    const fixture = vi.mocked(glabExecFileAsync).getMockImplementation()!
    vi.mocked(glabExecFileAsync).mockImplementation(async (args, options) => {
      if (args[0] === 'api') {
        throw failure('', `HTTP/1.1 ${status} Retry Later\r\n\r\n{}`)
      }
      return fixture(args, options)
    })
    await expect(getProjectRefForRemote(repo, 'origin', knownHosts)).resolves.toBeNull()
    vi.mocked(glabExecFileAsync).mockImplementation(fixture)
    await expect(getProjectRefForRemote(repo, 'origin', knownHosts)).resolves.toEqual({
      host: 'forge.example.test',
      path: 'Group/Project'
    })
  })

  it.each([429, 503, 'empty output'])('retries auth status after %s', async (status) => {
    addRemote('origin', 'git@private.example.test:group/project.git')
    vi.mocked(glabExecFileAsync).mockImplementation(async (args) => {
      if (args[0] === 'config') {
        return response('')
      }
      if (status === 'empty output') {
        return response('')
      }
      throw failure(`private.example.test\n  X could not authenticate (HTTP ${status})`)
    })
    await expect(getProjectRefForRemote(repo, 'origin', knownHosts)).resolves.toBeNull()
    vi.mocked(glabExecFileAsync).mockImplementation(async (args) =>
      response(args[0] === 'auth' ? 'private.example.test' : '')
    )
    await expect(getProjectRefForRemote(repo, 'origin', knownHosts)).resolves.toEqual({
      host: 'private.example.test',
      path: 'group/project'
    })
  })

  it('pins gitlab.com when listing issues from a local checkout', async () => {
    addRemote('origin', 'git@gitlab.com:group/project.git')
    vi.stubEnv('GITLAB_HOST', 'other.example.test')
    vi.mocked(glabExecFileAsync).mockImplementation(async (args) => {
      if (args[0] === 'auth') {
        return response('gitlab.com')
      }
      if (args.slice(0, 4).join(' ') === 'api -i --hostname gitlab.com') {
        return response('[{"iid":42,"title":"Project issue","state":"opened"}]')
      }
      throw new Error('Unexpected glab destination')
    })

    await expect(listIssues(repo, 20, 'origin')).resolves.toMatchObject({
      items: [{ number: 42 }]
    })
  })
})
