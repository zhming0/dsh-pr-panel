/** Registers a GitHub forge provider that reads pull requests over the HTTP API. */

import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type {} from '@deepseek-ai/dsh-experimental-forge'
import type {} from '@deepseek-ai/dsh-experimental-forge-session'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import { resolveToken } from './credentials.js'
import { githubRunner } from './github-runner.js'
import { GH_COMMANDS } from './github/commands.js'
import { GitHubProvider, type GitHubLimits } from './github/provider.js'

export const name = 'pr-panel-github'
export const inject = ['forge']

/** Token source, served hosts, and request limits. */
export interface Config {
  /** Token value, taking precedence over `tokenEnv`; prefer a credential reference. */
  token?: string
  /** Environment or dsh credential name that holds the token. */
  tokenEnv?: string
  /** Host names this provider serves; list GitHub Enterprise hosts explicitly. */
  hosts?: string[]
  /** Deadline in milliseconds for one request. */
  timeoutMs?: number
  /** Maximum captured bytes for one response body and combined JSON bytes of one complete check, commit, or review read. */
  maxOutputBytes?: number
  /** Most review threads counted in one status read and read in one review read. */
  maxReviewThreads?: number
  /** Most pull requests one status query reads. */
  snapshotBatchSize?: number
  /** Most pull requests one brief query reads. */
  briefBatchSize?: number
  /** Most commits one commit listing returns. */
  maxCommits?: number
  /** Most files whose viewed marks one read lists. */
  maxViewedFiles?: number
  /** Most pull requests one viewer list read returns, at most GitHub's search page size of 100. */
  maxViewerItems?: number
}

export const Config: z<Config> = z.object({
  token: z.string(),
  tokenEnv: z.string().default('GITHUB_TOKEN'),
  hosts: z.array(z.string()).default(['github.com']),
  timeoutMs: z.number().default(30_000),
  maxOutputBytes: z.number().default(8_388_608),
  maxReviewThreads: z.number().default(1_000),
  snapshotBatchSize: z.number().default(8),
  briefBatchSize: z.number().default(25),
  maxCommits: z.number().default(250),
  maxViewedFiles: z.number().default(3_000),
  maxViewerItems: z.number().default(50),
})

const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d+)?$/i
const ENVIRONMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
/** Most results one GitHub search page returns. */
const SEARCH_PAGE = 100

export function apply(ctx: Context, config: Config): void {
  const resolved = config as Required<Config>
  if (resolved.token !== undefined && resolved.token.trim().length === 0) throw new Error('dsh-pr-panel: token must not be empty')
  if (!ENVIRONMENT_NAME.test(resolved.tokenEnv)) throw new Error(`dsh-pr-panel: invalid tokenEnv ${JSON.stringify(resolved.tokenEnv)}`)
  if (resolved.hosts.length === 0) throw new Error('dsh-pr-panel: hosts must list at least one host')
  for (const host of resolved.hosts) {
    if (!HOST.test(host)) throw new Error(`dsh-pr-panel: invalid host ${JSON.stringify(host)}`)
  }
  if (!Number.isSafeInteger(resolved.timeoutMs) || resolved.timeoutMs <= 0 || resolved.timeoutMs > MAX_TIMER_DELAY_MS) {
    throw new Error('dsh-pr-panel: timeoutMs must be a positive integer no greater than the runtime timer limit')
  }
  for (const key of [
    'maxOutputBytes', 'maxReviewThreads', 'snapshotBatchSize', 'briefBatchSize', 'maxCommits', 'maxViewedFiles', 'maxViewerItems',
  ] as const) {
    if (!Number.isSafeInteger(resolved[key]) || resolved[key] <= 0) {
      throw new Error(`dsh-pr-panel: ${key} must be a positive safe integer`)
    }
  }
  if (resolved.maxViewerItems > SEARCH_PAGE) {
    throw new Error(`dsh-pr-panel: maxViewerItems must be no greater than ${SEARCH_PAGE}`)
  }
  const runner = githubRunner({
    token: (request) => resolveToken(ctx, resolved, request),
    timeoutMs: resolved.timeoutMs,
    maxOutputBytes: resolved.maxOutputBytes,
  })
  const limits: GitHubLimits = {
    maxOutputBytes: resolved.maxOutputBytes,
    maxReviewThreads: resolved.maxReviewThreads,
    snapshotBatchSize: resolved.snapshotBatchSize,
    briefBatchSize: resolved.briefBatchSize,
    maxCommits: resolved.maxCommits,
    maxViewedFiles: resolved.maxViewedFiles,
    maxViewerItems: resolved.maxViewerItems,
  }
  ctx.forge.register(new GitHubProvider(runner, resolved.hosts, limits))
  // forge-session no longer recognizes `gh` commands by itself: a provider
  // registers them, and this bundle replaces the upstream GitHub provider, so
  // it registers the `gh` rule here. The rule stays inert without forge-session.
  ctx.inject(['forgeSession'], (scope) => {
    scope.forgeSession.registerCommands(GH_COMMANDS)
  })
}
