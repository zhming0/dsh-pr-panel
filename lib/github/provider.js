/** GitHub implementation of the forge provider contract. */
import { changeRequestKey, ForgeError } from '@deepseek-ai/dsh-experimental-forge';
import { listCommits } from './commits.js';
import { REFUSED, sendMutation } from './mutation.js';
import { GhOutputLimitError, GhTimeoutError, GhUnavailableError } from './gh.js';
import { readComparison } from './compare.js';
import { actionsRunOf, briefQuery, CHECKS_QUERY, hasGraphqlFields, HEAD_QUERY, mapBriefResponse, mapCheckPageResponse, mapHeadResponse, mapPullRequestCommitsResponse, mapSnapshotResponse, mapThreadPageResponse, PULL_REQUEST_COMMITS_QUERY, snapshotQuery, THREADS_QUERY, } from './graphql.js';
import { checkedRepository, isCommit, parsePullRequestUrl, parseRemoteUrl } from './urls.js';
import { submitGitHubReview } from './review.js';
import { readViewed, writeViewed } from './viewed.js';
import { gitHubReviewerCandidates, requestGitHubReviews, setGitHubAutoMerge, updateGitHubBranch } from './overview.js';
import { writeGitHubReview } from './review-writes.js';
import { readReviewThreads } from './threads.js';
import { readDescription } from './description.js';
import { readActivity } from './activity.js';
import { countViewerLists, readViewerList, VIEWER_FILTERS } from './viewer.js';
const AUTHENTICATION = /gh auth login|authentication|bad credentials|HTTP 401/i;
/** GitHub's wording of a primary or secondary rate limit refusal, in a GraphQL error or a REST error body. */
const RATE_LIMIT = /\brate limit\b/i;
/** HTTP status GitHub answers when a client sends requests too quickly. */
const TOO_MANY_REQUESTS = '429';
/** Status code `gh api` appends to the message of a failed request. */
const HTTP_STATUS = /\(HTTP (\d{3})\)/;
/**
 * GitHub's error code for an answer over its size limits, such as a file over
 * the contents API limit: `gh api` returns it in the JSON error body.
 */
const TOO_LARGE = /\btoo_large\b/;
/** HTTP status GitHub answers when it refuses to render a diff over its limits. */
const NOT_ACCEPTABLE = '406';
/** Reads GitHub and GitHub Enterprise pull requests through a `gh` runner. */
export class GitHubProvider {
    gh;
    limits;
    forge = 'github';
    hosts;
    label = 'GitHub';
    changeRequestNoun = 'pull-request';
    status;
    actions;
    code;
    review;
    discussion;
    viewer;
    served;
    async submitReview(ref, request, signal) {
        const failure = this.hostFailure(ref.repository.host);
        if (failure !== undefined)
            return { ok: false, code: 'failed', message: failure.message };
        return await submitGitHubReview(this.gh, ref, request, signal);
    }
    /**
     * Read the review threads of a pull request at `headSha` through GraphQL, each page naming the head it was read at.
     * @see readReviewThreads
     */
    async readReview(ref, headSha, signal) {
        const failure = this.hostFailure(ref.repository.host);
        if (failure !== undefined)
            return failure;
        if (!isCommit(headSha))
            throw new ForgeError(`forge-github: invalid head commit ${JSON.stringify(headSha)}`, 'FORGE_INVALID_ARGUMENT');
        return await readReviewThreads(this.graphql, ref, headSha, this.limits, signal);
    }
    /**
     * Write to the review threads or the pending review of a pull request through GraphQL mutations after a check of its head.
     * @see writeGitHubReview
     */
    async writeReview(ref, write, signal) {
        const failure = this.hostFailure(ref.repository.host);
        if (failure !== undefined)
            return { ok: false, code: 'failed', message: failure.message };
        if (!isCommit(write.headSha))
            throw new ForgeError(`forge-github: invalid head commit ${JSON.stringify(write.headSha)}`, 'FORGE_INVALID_ARGUMENT');
        return await writeGitHubReview(this.graphql, this.gh, ref, write, signal);
    }
    /**
     * @param gh - runner that executes `gh` on the host.
     * @param hosts - host names this provider serves, such as `github.com` and Enterprise hosts.
     * @param limits - bounds on retained check and review bytes, counted and read review threads, pull requests per snapshot
     * query and per brief query, listed commits, listed viewed files, and listed viewer pull requests.
     */
    constructor(gh, hosts, limits) {
        this.gh = gh;
        this.limits = limits;
        this.hosts = [...new Set(hosts.map(host => host.toLowerCase()))];
        this.served = new Set(this.hosts);
        this.status = {
            fetch: this.fetch.bind(this),
            // One polling call of the registry then holds one query, which has the call's deadline to itself.
            snapshotBatchSize: limits.snapshotBatchSize,
            briefs: { fetchBriefs: this.fetchBriefs.bind(this), briefBatchSize: limits.briefBatchSize },
            fetchChecks: this.fetchChecks.bind(this),
        };
        this.actions = {
            markReady: this.markReady.bind(this),
            merge: this.merge.bind(this),
            setAutoMerge: this.setAutoMerge.bind(this),
            updateBranch: this.updateBranch.bind(this),
            rerunChecks: this.rerunChecks.bind(this),
            reviewers: { requestReviews: this.requestReviews.bind(this), reviewerCandidates: this.reviewerCandidates.bind(this) },
        };
        this.code = {
            diff: this.diff.bind(this),
            fileText: this.fileText.bind(this),
            fileUrl: this.fileUrl.bind(this),
            mergeBase: this.mergeBase.bind(this),
            history: { commits: this.commits.bind(this), compare: this.compare.bind(this) },
        };
        this.review = {
            read: this.readReview.bind(this),
            write: this.writeReview.bind(this),
            submit: this.submitReview.bind(this),
            viewed: { viewedFiles: this.viewedFiles.bind(this), setViewed: this.setViewed.bind(this) },
        };
        this.discussion = {
            readDescription: this.readDescription.bind(this),
            readActivity: this.readActivity.bind(this),
            addComment: this.addComment.bind(this),
        };
        this.viewer = {
            hosts: this.hosts,
            filters: VIEWER_FILTERS,
            maxItems: limits.maxViewerItems,
            list: this.listForViewer.bind(this),
            count: this.countForViewer.bind(this),
        };
    }
    /**
     * Read one list of the signed-in user's open pull requests through one GraphQL search.
     * @see readViewerList
     * @throws when the limit is not a positive integer no greater than `maxViewerItems`.
     */
    async listForViewer(query, signal) {
        const failure = this.hostFailure(query.host);
        if (failure !== undefined)
            return failure;
        if (!Number.isSafeInteger(query.limit) || query.limit <= 0 || query.limit > this.limits.maxViewerItems) {
            throw new ForgeError(`forge-github: viewer list limit must be a positive integer no greater than ${this.limits.maxViewerItems}`, 'FORGE_INVALID_ARGUMENT');
        }
        return await readViewerList(this.graphql, query, signal);
    }
    /**
     * Count the signed-in user's open pull requests in every list through one GraphQL request.
     * @see countViewerLists
     */
    async countForViewer(host, signal) {
        const failure = this.hostFailure(host);
        if (failure !== undefined)
            return failure;
        return await countViewerLists(this.graphql, host, signal);
    }
    /**
     * Read a pull request's description and labels through GraphQL.
     * @see readDescription
     */
    async readDescription(ref, signal) {
        const failure = this.hostFailure(ref.repository.host);
        if (failure !== undefined)
            return failure;
        return await readDescription(this.graphql, ref, signal);
    }
    /**
     * Read the latest entries of a pull request's timeline through one GraphQL request.
     * @see readActivity
     */
    async readActivity(ref, signal) {
        const failure = this.hostFailure(ref.repository.host);
        if (failure !== undefined)
            return failure;
        return await readActivity(this.graphql, ref, signal);
    }
    /**
     * Add a comment through one `POST repos/<owner>/<name>/issues/<number>/comments` request, with the text as JSON on
     * standard input. The request is never retried. Missing or rejected credentials are `unauthenticated`; a refusal GitHub
     * reports by its HTTP status, and a `gh` that cannot start, are `failed`; every other run that does not end with the
     * saved comment, a cancelled one included, is `unknown`.
     * @throws with `signal.reason` when the signal aborted before the request was sent.
     */
    async addComment(ref, body, signal) {
        const { host, owner, name } = checkedRepository(ref);
        const failure = this.hostFailure(host);
        if (failure !== undefined)
            return { code: 'failed', message: failure.message };
        signal.throwIfAborted();
        let output;
        try {
            output = await this.gh(['api', '--hostname', host, '--method', 'POST', `repos/${owner}/${name}/issues/${ref.number}/comments`, '--input', '-'], signal, JSON.stringify({ body }));
        }
        catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            return { code: error instanceof GhUnavailableError ? 'failed' : 'unknown', message };
        }
        if (output.exitCode === 0) {
            if (isSavedComment(parseJson(output.stdout)))
                return undefined;
            return { code: 'unknown', message: 'unexpected GitHub response to the comment' };
        }
        const { message } = refusal(output);
        if (AUTHENTICATION.test(output.stderr))
            return { code: 'unauthenticated', message };
        return { code: REFUSED.test(output.stderr) ? 'failed' : 'unknown', message };
    }
    repositoryFromRemote(url) {
        const location = parseRemoteUrl(url);
        if (location === undefined || !this.served.has(location.host))
            return undefined;
        return { forge: this.forge, ...location };
    }
    changeRequestFromUrl(url) {
        const parsed = parsePullRequestUrl(url);
        if (parsed === undefined || !this.served.has(parsed.host))
            return undefined;
        return { repository: { forge: this.forge, host: parsed.host, owner: parsed.owner, name: parsed.name }, number: parsed.number };
    }
    changeRequestUrl(ref) {
        const { host, owner, name } = ref.repository;
        return `https://${host}/${owner}/${name}/pull/${ref.number}`;
    }
    /**
     * Read snapshots through GraphQL, at most `snapshotBatchSize` pull requests of one host per query, one query after
     * another. Every query is built before the first request. A query whose `gh` run cannot start, times out, or prints
     * over its limit, and one GitHub refuses, fails only its own pull requests.
     * @param refs - pull requests to read.
     * @param signal - cancellation of the whole read.
     * @returns one result for each pull request in `refs`.
     * @throws with `signal.reason` once cancelled, without another request, and before any request when a reference
     * cannot be inlined.
     */
    async fetch(refs, signal) {
        const results = new Map();
        const { snapshotBatchSize, maxReviewThreads } = this.limits;
        const queries = this.statusQueries(refs, results, snapshotBatchSize, chunk => snapshotQuery(chunk, maxReviewThreads));
        for (const { host, query } of queries) {
            for (const [key, result] of await this.fetchSnapshots(host, query, signal, false))
                results.set(key, result);
        }
        return results;
    }
    /**
     * Read briefs through GraphQL, at most `briefBatchSize` pull requests of one host per query, one query after
     * another. Every query is built before the first request. A query whose `gh` run cannot start, times out, or prints
     * over its limit, and one GitHub refuses, fails only its own pull requests.
     * @param refs - pull requests to read.
     * @param signal - cancellation of the whole read.
     * @returns one result for each pull request in `refs`.
     * @throws with `signal.reason` once cancelled, without another request, and before any request when a reference
     * cannot be inlined.
     */
    async fetchBriefs(refs, signal) {
        const results = new Map();
        for (const { host, query } of this.statusQueries(refs, results, this.limits.briefBatchSize, briefQuery)) {
            const output = await this.statusOutput(host, ['-f', `query=${query.document}`], signal);
            let briefs;
            if ('stdout' in output) {
                const body = parseJson(output.stdout);
                briefs = hasGraphqlFields(body) ? mapBriefResponse(body, query) : failAll(query, responseFailure(output, body));
            }
            else
                briefs = failAll(query, output);
            for (const [key, result] of briefs)
                results.set(key, result);
        }
        return results;
    }
    async fetchChecks(ref, signal) {
        const failure = this.hostFailure(ref.repository.host);
        if (failure !== undefined)
            return failure;
        const query = snapshotQuery([ref], this.limits.maxReviewThreads);
        const [result] = (await this.fetchSnapshots(ref.repository.host, query, signal, true)).values();
        // oxlint-disable-next-line typescript/no-non-null-assertion -- a query returns one result for each of its pull requests.
        return result;
    }
    async findByHead(repository, branch, signal) {
        const failure = this.hostFailure(repository.host);
        if (failure !== undefined)
            return failure;
        const output = await this.read([
            'api', 'graphql', '--hostname', repository.host,
            '-f', `query=${HEAD_QUERY}`, '-f', `owner=${repository.owner}`, '-f', `name=${repository.name}`, '-f', `branch=${branch}`,
        ], signal);
        if (typeof output !== 'string')
            return output;
        const body = parseJson(output);
        if (!hasGraphqlFields(body)) {
            return { code: 'unavailable', message: 'forge-github: unexpected GitHub response to the head branch lookup' };
        }
        return mapHeadResponse(body, repository, branch)
            ?? { code: 'unavailable', message: 'forge-github: unexpected GitHub response to the head branch lookup' };
    }
    /**
     * Mark a draft pull request ready for review with `gh pr ready`; one that
     * is already ready stays ready.
     */
    async markReady(ref, signal) {
        const { host, owner, name } = checkedRepository(ref);
        const failure = this.hostFailure(host);
        if (failure !== undefined)
            return { code: 'failed', message: failure.message };
        return await this.act(['pr', 'ready', String(ref.number), '--repo', `${host}/${owner}/${name}`], signal);
    }
    /**
     * Merge a pull request through the REST merge endpoint with the expected
     * head commit, so GitHub refuses with 409 once new commits arrived. Unlike
     * `gh pr merge`, it never enables auto-merge, never joins a merge queue, and
     * never deletes the head branch.
     */
    async merge(ref, request, signal) {
        const { host, owner, name } = checkedRepository(ref);
        const failure = this.hostFailure(host);
        if (failure !== undefined)
            return { code: 'failed', message: failure.message };
        if (!isCommit(request.headSha))
            throw new ForgeError(`forge-github: invalid head commit ${JSON.stringify(request.headSha)}`, 'FORGE_INVALID_ARGUMENT');
        return await this.act([
            'api', '--hostname', host, '--method', 'PUT', `repos/${owner}/${name}/pulls/${ref.number}/merge`,
            '-f', `merge_method=${request.method}`, '-f', `sha=${request.headSha}`,
        ], signal);
    }
    /**
     * Turn GitHub's auto-merge of a pull request on, with the merge method and the confirmed head as `expectedHeadOid`,
     * or off, through one GraphQL mutation that is never retried.
     * @see setGitHubAutoMerge
     */
    async setAutoMerge(ref, request, signal) {
        const failure = this.hostFailure(checkedRepository(ref).host);
        if (failure !== undefined)
            return { code: 'failed', message: failure.message };
        return await setGitHubAutoMerge(this.graphql, this.mutate, ref, request, signal);
    }
    /**
     * Read the pull request's diff at `headSha`. One GraphQL read names the
     * current head and the base commit GitHub recorded with it; a head other
     * than `headSha` returns `stale`. Otherwise the compare endpoint reads the
     * patch from the merge base of that base commit and `headSha`, as the pull
     * request's own diff does, with both ends fixed. Given the `base` the latest
     * status recorded with `headSha`, the comparison from it runs while the
     * GraphQL read confirms the head; a stale head or another base commit
     * cancels that comparison and waits for it to end before the read returns.
     */
    async diff(ref, headSha, signal, base) {
        const { host, owner, name } = checkedRepository(ref);
        const failure = this.hostFailure(host);
        if (failure !== undefined)
            return failure;
        if (!isCommit(headSha))
            throw new ForgeError(`forge-github: invalid head commit ${JSON.stringify(headSha)}`, 'FORGE_INVALID_ARGUMENT');
        if (base !== undefined && !isCommit(base))
            throw new ForgeError(`forge-github: invalid base commit ${JSON.stringify(base)}`, 'FORGE_INVALID_ARGUMENT');
        const compare = async (from, operation) => await readComparison(async (args, inner) => await this.read(args, inner), ref.repository, from, headSha, operation);
        const speculation = new AbortController();
        const early = base === undefined ? undefined : { base, patch: compare(base, AbortSignal.any([signal, speculation.signal])) };
        // The early comparison is observed here, so a cancelled or unused one never rejects unhandled.
        const settled = early?.patch.then(() => undefined, () => undefined);
        const discard = async () => {
            speculation.abort();
            await settled;
        };
        try {
            const output = await this.read([
                'api', 'graphql', '--hostname', host,
                '-f', `query=${PULL_REQUEST_COMMITS_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${ref.number}`,
            ], signal);
            if (typeof output !== 'string')
                return output;
            const commits = mapPullRequestCommitsResponse(parseJson(output));
            if (commits === undefined)
                return { code: 'unavailable', message: 'unexpected GitHub response to the pull request commit read' };
            if (commits.head.toLowerCase() !== headSha.toLowerCase()) {
                return { code: 'stale', message: `the pull request head moved from ${headSha} to ${commits.head}` };
            }
            if (early?.base.toLowerCase() === commits.base.toLowerCase())
                return await early.patch;
            await discard();
            return await compare(commits.base, signal);
        }
        finally {
            await discard();
        }
    }
    /** Read one file at a commit through the contents API in its raw form. */
    async fileText(ref, commit, path, signal) {
        const { host, owner, name } = checkedRepository(ref);
        const failure = this.hostFailure(host);
        if (failure !== undefined)
            return failure;
        if (!isCommit(commit))
            throw new ForgeError(`forge-github: invalid commit ${JSON.stringify(commit)}`, 'FORGE_INVALID_ARGUMENT');
        return await this.read([
            'api', '--hostname', host, '-H', 'Accept: application/vnd.github.raw+json',
            `repos/${owner}/${name}/contents/${encodedPath(path)}?ref=${commit}`,
        ], signal);
    }
    /** List the pull request's commits through GraphQL, at most `maxCommits`, all read at one head. */
    async commits(ref, signal) {
        const { host } = checkedRepository(ref);
        const failure = this.hostFailure(host);
        if (failure !== undefined)
            return failure;
        return await listCommits(this.graphql, ref, this.limits.maxCommits, signal);
    }
    /** Read the changes between two commits through the compare API in its diff form. */
    async compare(ref, base, head, signal) {
        const failure = this.hostFailure(checkedRepository(ref).host);
        if (failure !== undefined)
            return failure;
        return await readComparison(async (args, operation) => await this.read(args, operation), ref.repository, base, head, signal);
    }
    /**
     * Find the merge base through the compare API. The request names the second page of one commit per page, which
     * carries the merge base but not the changed files GitHub lists only on the first page.
     */
    async mergeBase(ref, base, head, signal) {
        const { host, owner, name } = checkedRepository(ref);
        const failure = this.hostFailure(host);
        if (failure !== undefined)
            return failure;
        for (const commit of [base, head]) {
            if (!isCommit(commit))
                throw new ForgeError(`forge-github: invalid commit ${JSON.stringify(commit)}`, 'FORGE_INVALID_ARGUMENT');
        }
        const output = await this.read([
            'api', '--hostname', host, '--jq', '.merge_base_commit.sha', `repos/${owner}/${name}/compare/${base}...${head}?page=2&per_page=1`,
        ], signal);
        if (typeof output !== 'string')
            return output;
        const commit = output.trim();
        return isCommit(commit) ? commit.toLowerCase() : { code: 'unavailable', message: 'unexpected GitHub response to the merge base read' };
    }
    /** Read the viewer's viewed marks through GraphQL, at most `maxViewedFiles`, every page at `headSha`. */
    async viewedFiles(ref, headSha, signal) {
        const failure = this.hostFailure(checkedRepository(ref).host);
        if (failure !== undefined)
            return failure;
        return await readViewed(this.graphql, ref, headSha, this.limits.maxViewedFiles, signal);
    }
    /** Set or clear the viewer's mark with `markFileAsViewed` or `unmarkFileAsViewed` after confirming the head. */
    async setViewed(ref, request, signal) {
        const failure = this.hostFailure(checkedRepository(ref).host);
        if (failure !== undefined)
            return { code: 'failed', message: failure.message };
        return await writeViewed(this.graphql, this.mutate, ref, request, signal);
    }
    /**
     * Rerun every finished workflow run with a failed GitHub Actions job on the head commit through the REST API; GitHub
     * reruns its failed jobs with the jobs that depend on them. A run with a check still pending waits, as GitHub offers
     * no rerun of a run in progress. Every eligible run is tried, and a refusal of one is reported with the others' outcome.
     * Other checks name no rerun.
     */
    async rerunChecks(ref, request, signal) {
        const { host, owner, name } = checkedRepository(ref);
        const failure = this.hostFailure(host);
        if (failure !== undefined)
            return { code: 'failed', message: failure.message };
        if (!isCommit(request.headSha))
            throw new ForgeError(`forge-github: invalid head commit ${JSON.stringify(request.headSha)}`, 'FORGE_INVALID_ARGUMENT');
        const snapshot = await this.fetchChecks(ref, signal);
        if ('code' in snapshot)
            return { code: snapshot.code === 'unauthenticated' ? 'unauthenticated' : 'failed', message: snapshot.message };
        if (snapshot.headSha.toLowerCase() !== request.headSha.toLowerCase()) {
            return { code: 'stale', message: `the pull request head moved from ${request.headSha} to ${snapshot.headSha}` };
        }
        const endpoint = `repos/${owner}/${name}/actions`;
        const failed = new Set();
        const running = new Set();
        for (const check of snapshot.checks) {
            const run = check.rerun === null ? undefined : actionsRunOf(check.rerun);
            if (run === undefined)
                continue;
            if (check.state === 'failure')
                failed.add(run);
            else if (check.state === 'pending')
                running.add(run);
        }
        const runs = [...failed].filter(run => !running.has(run));
        if (runs.length === 0) {
            return { code: 'failed', message: failed.size === 0 ? 'No failed GitHub Actions job of the head commit can be rerun'
                    : 'Every workflow run with a failed job is still running; rerun it once it finishes' };
        }
        const refusals = [];
        for (const run of runs) {
            const refused = await this.act(['api', '--hostname', host, '--method', 'POST', `${endpoint}/runs/${run}/rerun-failed-jobs`], signal);
            if (refused === undefined)
                continue;
            if (refused.code === 'unauthenticated')
                return refused;
            // The head was checked before the first request, so a conflict here names no new commit.
            refusals.push(`run ${run}: ${refused.message}`);
        }
        return refusals.length === 0 ? undefined
            : { code: 'failed', message: `GitHub refused to rerun ${refusals.length} of ${runs.length} workflow runs: ${refusals.join('; ')}` };
    }
    async requestReviews(ref, request, signal) {
        const failure = this.hostFailure(checkedRepository(ref).host);
        if (failure !== undefined)
            return { code: 'failed', message: failure.message };
        return await requestGitHubReviews(this.graphql, this.mutate, ref, request, signal);
    }
    async reviewerCandidates(ref, query, signal) {
        const failure = this.hostFailure(checkedRepository(ref).host);
        if (failure !== undefined)
            return failure;
        return await gitHubReviewerCandidates(this.graphql, ref, query, signal);
    }
    async updateBranch(ref, request, signal) {
        const failure = this.hostFailure(checkedRepository(ref).host);
        if (failure !== undefined)
            return { code: 'failed', message: failure.message };
        return await updateGitHubBranch(this.graphql, this.mutate, ref, request, signal);
    }
    fileUrl(ref, commit, path) {
        const { host, owner, name } = ref.repository;
        return `https://${host}/${owner}/${name}/blob/${commit}/${encodedPath(path)}`;
    }
    async readiness(host, signal) {
        const failure = this.hostFailure(host);
        if (failure !== undefined)
            return { state: 'unavailable', message: failure.message, signIn: null };
        try {
            const output = await this.gh(['auth', 'status', '--hostname', host], signal);
            if (output.exitCode === 0)
                return { state: 'ready', message: null, signIn: null };
            return {
                state: 'unauthenticated',
                message: firstLine(output.stderr) ?? firstLine(output.stdout) ?? `gh is not signed in to ${host}`,
                signIn: { command: `gh auth login --hostname ${host}` },
            };
        }
        catch (error) {
            if (error instanceof GhUnavailableError)
                return { state: 'unavailable', message: error.message, signIn: null };
            throw error;
        }
    }
    /**
     * Run one reading `gh` command, returning its output. A refusal, a `gh` that
     * cannot start, output over `maxOutputBytes`, and a run past `timeoutMs` become failures.
     */
    async read(args, signal) {
        let output;
        try {
            output = await this.attempt(args, signal);
        }
        catch (error) {
            if (error instanceof GhOutputLimitError)
                return { code: 'too-large', message: error.message };
            if (error instanceof GhTimeoutError)
                return { code: 'unavailable', message: error.message };
            throw error;
        }
        if (output instanceof GhUnavailableError)
            return { code: 'unavailable', message: output.message };
        if (output.exitCode === 0)
            return output.stdout;
        const { message, status } = refusal(output);
        if (AUTHENTICATION.test(output.stderr))
            return { code: 'unauthenticated', message };
        if (status === NOT_ACCEPTABLE || TOO_LARGE.test(output.stderr) || TOO_LARGE.test(output.stdout))
            return { code: 'too-large', message };
        if (status === TOO_MANY_REQUESTS || RATE_LIMIT.test(message))
            return { code: 'rate-limited', message };
        return { code: status === '404' || /could not resolve to a pullrequest/i.test(output.stderr) ? 'not-found' : 'unavailable', message };
    }
    /** Run one GraphQL request; a refusal, a body that is not GraphQL, and GraphQL errors become failures. */
    graphql = async (args, signal) => {
        const output = await this.read(args, signal);
        if (typeof output !== 'string')
            return { ok: false, failure: output };
        const body = parseJson(output);
        if (!hasGraphqlFields(body))
            return { ok: false, failure: { code: 'unavailable', message: 'unexpected GitHub response' } };
        const errors = typeof body === 'object' && body !== null && 'errors' in body && Array.isArray(body.errors) ? body.errors : [];
        if (errors.length > 0)
            return { ok: false, failure: responseFailure({ exitCode: 0, stdout: output, stderr: '' }, errors[0]) };
        return { ok: true, body };
    };
    /**
     * Run one GraphQL mutation through {@link sendMutation}, which never retries it: a refusal or a `gh` that cannot
     * start is `failed`, and an answer that does not confirm the outcome is `unknown`.
     */
    mutate = async (host, mutation, signal) => {
        const sent = await sendMutation(this.gh, host, mutation, signal);
        return sent.ok ? undefined : { code: sent.code, message: sent.message };
    };
    /** Run one changing `gh` command; a refusal or a `gh` that cannot start becomes a failure. */
    async act(args, signal) {
        const output = await this.attempt(args, signal);
        if (output instanceof GhUnavailableError)
            return { code: 'failed', message: output.message };
        if (output.exitCode === 0)
            return undefined;
        const { message, status } = refusal(output);
        if (status === '409')
            return { code: 'stale', message };
        if (AUTHENTICATION.test(output.stderr))
            return { code: 'unauthenticated', message };
        return { code: 'failed', message };
    }
    /** Run one `gh` command; a `gh` that cannot start resolves to its error, and every other rejection passes on. */
    async attempt(args, signal) {
        try {
            return await this.gh(args, signal);
        }
        catch (error) {
            if (error instanceof GhUnavailableError)
                return error;
            throw error;
        }
    }
    hostFailure(host) {
        return this.served.has(host.toLowerCase()) ? undefined : {
            code: 'unavailable', message: `forge-github: host ${JSON.stringify(host)} is not configured`,
        };
    }
    /**
     * Build the queries of a status read: pull requests grouped by host in the order given, at most `size` per query.
     * @param refs - pull requests to read.
     * @param results - receives the failure of each pull request on a host this provider does not serve.
     * @param size - most pull requests in one query.
     * @param build - builds the query of consecutive pull requests on one host.
     * @returns every query with its host, in request order.
     * @throws what `build` throws for a reference that cannot be inlined.
     */
    statusQueries(refs, results, size, build) {
        const byHost = new Map();
        for (const ref of refs) {
            const failure = this.hostFailure(ref.repository.host);
            if (failure !== undefined) {
                results.set(changeRequestKey(ref), failure);
                continue;
            }
            const group = byHost.get(ref.repository.host);
            if (group === undefined)
                byHost.set(ref.repository.host, [ref]);
            else
                group.push(ref);
        }
        const queries = [];
        for (const [host, group] of byHost) {
            for (let start = 0; start < group.length; start += size)
                queries.push({ host, query: build(group.slice(start, start + size)) });
        }
        return queries;
    }
    /**
     * Read one snapshot query and the continuation pages of its pull requests.
     * @param host - host the query reads from.
     * @param query - the query and its alias targets.
     * @param signal - cancellation of the read.
     * @param completeChecks - whether to follow every check page within one `maxOutputBytes` budget.
     * @returns one result for each alias target: the same failure for all of them when the `gh` run of the query cannot
     * start, times out, or prints over its limit, and when GitHub refuses the query.
     * @throws with `signal.reason` when the read is cancelled.
     */
    async fetchSnapshots(host, query, signal, completeChecks) {
        const output = await this.statusOutput(host, ['-f', `query=${query.document}`], signal);
        if (!('stdout' in output))
            return failAll(query, output);
        const body = parseJson(output.stdout);
        // A complete check read retains every response it reads, so all of them share one byte budget.
        let bytes = Buffer.byteLength(output.stdout);
        const tooLarge = { code: 'too-large', message: 'GitHub check details exceed the output size limit' };
        const overBudget = (page) => {
            if (!completeChecks)
                return false;
            bytes += Buffer.byteLength(page.stdout);
            return bytes > this.limits.maxOutputBytes;
        };
        const continuation = async (variables, map) => {
            const page = await this.statusOutput(host, variables, signal);
            if (!('stdout' in page))
                return { ok: false, failure: page };
            if (overBudget(page))
                return { ok: false, failure: tooLarge };
            const value = parseJson(page.stdout);
            return hasGraphqlFields(value) ? map(value) : { ok: false, failure: responseFailure(page, value) };
        };
        const threads = async (id, cursor, first) => await continuation(['-f', `query=${THREADS_QUERY}`, '-f', `id=${id}`, '-f', `cursor=${cursor}`, '-F', `first=${first}`], mapThreadPageResponse);
        if (!completeChecks && hasGraphqlFields(body))
            return await mapSnapshotResponse(body, query, { threads });
        if (bytes > this.limits.maxOutputBytes)
            return failAll(query, tooLarge);
        if (hasGraphqlFields(body)) {
            return await mapSnapshotResponse(body, query, { threads, checks: async (id, cursor) => await continuation(['-f', `query=${CHECKS_QUERY}`, '-f', `id=${id}`, '-f', `cursor=${cursor}`], mapCheckPageResponse) });
        }
        return failAll(query, responseFailure(output, body));
    }
    /**
     * Run one GraphQL request of a status read: a snapshot query, a brief query, or a continuation page.
     * @param host - host the status is read from.
     * @param variables - `gh api graphql` field flags, the query first.
     * @param signal - cancellation of the status read.
     * @returns the output, or the failure of a `gh` that cannot start, times out, or prints over its limit.
     * @throws with `signal.reason` when the read is cancelled.
     */
    async statusOutput(host, variables, signal) {
        signal.throwIfAborted();
        try {
            return await this.gh(['api', 'graphql', '--hostname', host, ...variables], signal);
        }
        catch (error) {
            if (signal.aborted)
                throw signal.reason;
            return processFailure(error);
        }
    }
}
/** The same failure for every pull request of a status query. */
function failAll(query, failure) {
    return new Map([...query.targets.values()].map(ref => [changeRequestKey(ref), failure]));
}
/**
 * Report a `gh` invocation that did not run to an exit code.
 * @param error - what the runner threw.
 * @returns `too-large` for output over its limit, `unavailable` for a `gh` that cannot start or times out.
 * @throws `error` when it is any other failure.
 */
function processFailure(error) {
    if (error instanceof GhOutputLimitError)
        return { code: 'too-large', message: error.message };
    if (error instanceof GhUnavailableError || error instanceof GhTimeoutError)
        return { code: 'unavailable', message: error.message };
    throw error;
}
/** Why `gh` refused: GitHub's message, else its first diagnostic line, with the HTTP status it names. */
function refusal(output) {
    return {
        message: hostMessage(output.stdout) ?? firstLine(output.stderr) ?? `gh exited with ${output.exitCode}`,
        status: HTTP_STATUS.exec(output.stderr)?.[1],
    };
}
/** The `message` of the JSON error body `gh api` prints for a failed request. */
function hostMessage(stdout) {
    const body = parseJson(stdout);
    if (typeof body !== 'object' || body === null || !('message' in body) || typeof body.message !== 'string')
        return undefined;
    return body.message.trim().length > 0 ? body.message : undefined;
}
/** Whether a REST answer is a saved issue comment, which GitHub returns with its numeric id. */
function isSavedComment(body) {
    return typeof body === 'object' && body !== null && 'id' in body && typeof body.id === 'number';
}
/** A repository path with each segment percent-encoded, for an API path or a web URL. */
function encodedPath(path) {
    return path.split('/').map(segment => encodeURIComponent(segment)).join('/');
}
function responseFailure(output, body) {
    const detail = typeof body === 'object' && body !== null && 'message' in body && typeof body.message === 'string'
        ? firstLine(body.message) : undefined;
    const message = firstLine(output.stderr) ?? detail
        ?? (output.exitCode === 0 ? 'unexpected GitHub response' : `gh exited with ${output.exitCode}`);
    const limited = typeof body === 'object' && body !== null && 'type' in body && body.type === 'RATE_LIMITED';
    return { code: AUTHENTICATION.test(message) ? 'unauthenticated' : limited || RATE_LIMIT.test(message) ? 'rate-limited' : 'unavailable', message };
}
function parseJson(text) {
    let value;
    try {
        value = JSON.parse(text);
    }
    catch (error) {
        void error; // gh prints diagnostics instead of JSON when a request fails before GitHub answers.
        return undefined;
    }
    return value;
}
function firstLine(text) {
    return text.split('\n').map(line => line.trim()).find(line => line.length > 0);
}
