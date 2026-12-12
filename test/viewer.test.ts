import { describe, expect, it } from 'vitest'
import type { ForgeFailure } from '@deepseek-ai/dsh-experimental-forge'
import { readViewerList, searchText } from '../src/github/viewer.js'

const repository = { owner: 'zhming0', name: 'dsh-workbench' }

function row(overrides: Record<string, unknown> = {}) {
  return {
    __typename: 'PullRequest',
    number: 175,
    title: 'Re-sync the provider',
    url: 'https://github.com/zhming0/dsh-workbench/pull/175',
    isDraft: false,
    updatedAt: '2026-12-01T10:00:00Z',
    createdAt: '2026-11-20T08:00:00Z',
    headRefOid: 'a'.repeat(40),
    reviewDecision: null,
    repository: { name: 'dsh-workbench', owner: { login: 'zhming0' } },
    author: { __typename: 'User', login: 'zhming0', avatarUrl: null },
    commits: { nodes: [] },
    viewerLatestReview: null,
    viewerLatestReviewRequest: null,
    ...overrides,
  }
}

describe('searchText', () => {
  it('reads one state in one order', () => {
    expect(searchText({ filter: 'review-requested', repository: null, state: 'open', order: 'updated', author: null }))
      .toBe('is:pr is:open archived:false review-requested:@me sort:updated-desc')
  })

  it('leaves merged pull requests out of the closed list', () => {
    expect(searchText({ filter: 'authored', repository, state: 'closed', order: 'oldest', author: null }))
      .toBe('is:pr is:closed is:unmerged archived:false author:@me repo:zhming0/dsh-workbench sort:created-asc')
    expect(searchText({ filter: 'authored', repository: null, state: 'merged', order: 'newest', author: null }))
      .toBe('is:pr is:merged archived:false author:@me sort:created-desc')
  })

  it('narrows other lists to one author', () => {
    expect(searchText({ filter: 'review-requested', repository: null, state: 'open', order: 'updated', author: 'alice' }))
      .toBe('is:pr is:open archived:false review-requested:@me author:alice sort:updated-desc')
  })

  it('rejects a repository or author that cannot be a search qualifier', () => {
    expect(searchText({ filter: 'involved', repository: { owner: 'zhming0', name: 'a b' }, state: 'open', order: 'updated', author: null }))
      .toBeUndefined()
    expect(searchText({ filter: 'involved', repository: null, state: 'open', order: 'updated', author: 'alice smith' }))
      .toBeUndefined()
  })
})

describe('readViewerList', () => {
  it('carries the queried state and creation time into every summary', async () => {
    const list = await readViewerList(async (args) => {
      expect(args).toContain('q=is:pr is:merged archived:false author:@me sort:created-desc')
      expect(args).toContain('first=25')
      return {
        ok: true as const,
        body: {
          data: {
            viewer: { login: 'zhming0' },
            search: {
              issueCount: 9,
              nodes: [
                row({ isDraft: true }),
                row({ __typename: 'Issue', number: 176 }),
                row({ repository: { name: 'a b', owner: { login: 'zhming0' } } }),
              ],
            },
          },
        },
      }
    }, {
      host: 'github.com', filter: 'authored', repository: null, limit: 25, state: 'merged', order: 'newest', author: null,
    }, new AbortController().signal)
    expect(list).toMatchObject({
      viewer: 'zhming0',
      total: 9,
      items: [{ state: 'merged', createdAt: '2026-11-20T08:00:00Z', draft: true, updatedAt: '2026-12-01T10:00:00Z' }],
    })
  })

  it('answers the authored list of another author with nothing', async () => {
    const list = await readViewerList(async () => ({
      ok: true as const,
      body: {
        data: {
          viewer: { login: 'zhming0' },
          search: { issueCount: 3, nodes: [row()] },
        },
      },
    }), {
      host: 'github.com', filter: 'authored', repository: null, limit: 25, state: 'open', order: 'updated', author: 'alice',
    }, new AbortController().signal)
    expect(list).toEqual({ viewer: 'zhming0', items: [], total: 0 })
  })

  it('passes a failed search through', async () => {
    const failure: ForgeFailure = { code: 'unauthenticated', message: 'Bad credentials' }
    await expect(readViewerList(async () => ({ ok: false as const, failure }), {
      host: 'github.com', filter: 'involved', repository: null, limit: 10, state: 'open', order: 'updated', author: null,
    }, new AbortController().signal)).resolves.toEqual(failure)
  })
})
