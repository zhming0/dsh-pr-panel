import { Context } from '@deepseek-ai/cordis'
import ForgeService from '@deepseek-ai/dsh-experimental-forge'
import { describe, expect, it } from 'vitest'
import type { ChangeRequestRef } from '@deepseek-ai/dsh-experimental-forge'
import { GitHubProvider } from '../src/github/provider.js'

const ref: ChangeRequestRef = {
  repository: { forge: 'github', host: 'github.com', owner: 'zhming0', name: 'dsh-workbench' },
  number: 175,
}

const limits = {
  maxOutputBytes: 1_024, maxReviewThreads: 100, snapshotBatchSize: 8, briefBatchSize: 25, maxCommits: 10, maxViewedFiles: 10,
  maxViewerItems: 50,
}

describe('GitHubProvider', () => {
  it('registers with the forge registry', async () => {
    const ctx = new Context()
    const fiber = await ctx.plugin(ForgeService, {})
    const provider = new GitHubProvider(async () => ({ exitCode: 0, stdout: '', stderr: '' }), ['github.com'], limits)
    const handle = ctx.forge.register(provider)
    expect(ctx.forge.describe('github')).toEqual({ forge: 'github', label: 'GitHub', changeRequestNoun: 'pull-request' })
    await handle()
    await fiber.dispose()
  })

  it('recognizes GitHub remotes and pull request URLs', () => {
    const provider = new GitHubProvider(async () => ({ exitCode: 0, stdout: '', stderr: '' }), ['github.com'], limits)
    expect(provider.repositoryFromRemote('git@github.com:zhming0/dsh-workbench.git')).toEqual(ref.repository)
    expect(provider.changeRequestFromUrl('https://github.com/zhming0/dsh-workbench/pull/175')).toEqual(ref)
    expect(provider.changeRequestUrl(ref)).toBe('https://github.com/zhming0/dsh-workbench/pull/175')
  })

  it('declares the hosts, product name, and viewer lists the forge API requires', () => {
    const provider = new GitHubProvider(async () => ({ exitCode: 0, stdout: '', stderr: '' }), ['github.com', 'GHE.example.com'], limits)
    expect(provider.hosts).toEqual(['github.com', 'ghe.example.com'])
    expect(provider.label).toBe('GitHub')
    expect(provider.changeRequestNoun).toBe('pull-request')
    expect(provider.status.snapshotBatchSize).toBe(8)
    expect(provider.status.briefs?.briefBatchSize).toBe(25)
    expect(provider.status.briefs?.fetchBriefs).toBeTypeOf('function')
    expect(provider.status.fetchChecks).toBeTypeOf('function')
    expect(provider.actions.reviewers?.requestReviews).toBeTypeOf('function')
    expect(provider.actions.reviewers?.reviewerCandidates).toBeTypeOf('function')
    expect(provider.code.history?.commits).toBeTypeOf('function')
    expect(provider.code.history?.compare).toBeTypeOf('function')
    expect(provider.review.viewed?.viewedFiles).toBeTypeOf('function')
    expect(provider.review.viewed?.setViewed).toBeTypeOf('function')
    expect(provider.discussion.readDescription).toBeTypeOf('function')
    expect(provider.discussion.readActivity).toBeTypeOf('function')
    expect(provider.discussion.addComment).toBeTypeOf('function')
    expect(provider.viewer?.hosts).toEqual(['github.com', 'ghe.example.com'])
    expect(provider.viewer?.filters).toEqual(new Set(['review-requested', 'authored', 'involved']))
    expect(provider.viewer?.maxItems).toBe(50)
    expect(provider.viewer?.list).toBeTypeOf('function')
    expect(provider.viewer?.count).toBeTypeOf('function')
  })

  it('reports readiness from the auth command', async () => {
    const provider = new GitHubProvider(async () => ({ exitCode: 0, stdout: '', stderr: '' }), ['github.com'], limits)
    await expect(provider.readiness('github.com', new AbortController().signal)).resolves.toEqual({
      state: 'ready',
      message: null,
      signIn: null,
    })
  })

  it('reads a file at a commit through the contents API', async () => {
    const commit = 'a'.repeat(40)
    const provider = new GitHubProvider(async args => {
      expect(args).toEqual([
        'api', '--hostname', 'github.com', '-H', 'Accept: application/vnd.github.raw+json',
        `repos/zhming0/dsh-workbench/contents/README.md?ref=${commit}`,
      ])
      return { exitCode: 0, stdout: '# pr panel\n', stderr: '' }
    }, ['github.com'], limits)
    await expect(provider.fileText(ref, commit, 'README.md', new AbortController().signal)).resolves.toBe('# pr panel\n')
  })

  it('maps a missing pull request to not-found', async () => {
    const provider = new GitHubProvider(async () => ({
      exitCode: 404,
      stdout: JSON.stringify({ message: 'Not Found' }),
      stderr: 'request failed (HTTP 404): Not Found',
    }), ['github.com'], limits)
    await expect(provider.fileText(ref, 'b'.repeat(40), 'README.md', new AbortController().signal)).resolves.toEqual({
      code: 'not-found',
      message: 'Not Found',
    })
  })
})
