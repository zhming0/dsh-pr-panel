/** GitHub remote URL and pull request URL parsing, and validation of the parts inlined into requests. */
import { ForgeError } from '@deepseek-ai/dsh-experimental-forge';
/** Characters GitHub permits in owner and repository names. */
const SEGMENT = /^[A-Za-z0-9_.-]+$/;
/** A full SHA-1 or SHA-256 object name. */
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
/**
 * Check one owner or repository name segment.
 * @param value - candidate segment.
 * @returns whether GitHub permits the segment and it is not a dot path.
 */
export function isSegment(value) {
    return SEGMENT.test(value) && value !== '.' && value !== '..';
}
/**
 * Validate a pull request before its owner, name, and number are inlined into
 * a GraphQL document, a `gh` argument, or an API path.
 * @param ref - pull request on a GitHub host.
 * @returns its repository.
 * @throws ForgeError `FORGE_INVALID_ARGUMENT` when the owner or name is not a permitted segment or the number is not a
 * positive integer.
 */
export function checkedRepository(ref) {
    const { owner, name } = ref.repository;
    if (!isSegment(owner) || !isSegment(name))
        throw new ForgeError(`forge-github: invalid repository ${JSON.stringify(`${owner}/${name}`)}`, 'FORGE_INVALID_ARGUMENT');
    if (!Number.isSafeInteger(ref.number) || ref.number <= 0)
        throw new ForgeError(`forge-github: invalid pull request number ${ref.number}`, 'FORGE_INVALID_ARGUMENT');
    return ref.repository;
}
/**
 * Whether a value is a full commit object name that can be inlined into a request.
 * @param value - candidate commit.
 * @returns whether it is 40 or 64 hexadecimal digits.
 */
export function isCommit(value) {
    return COMMIT.test(value);
}
/**
 * Parse a Git remote URL. Accepts `http(s)://[user@]host[:port]/owner/name`,
 * `ssh://[user@]host[:port]/owner/name`, `git://host/owner/name`, and the
 * scp-like `[user@]host:owner/name`, each with an optional `.git` suffix or
 * trailing slash. HTTP(S) ports belong to the host identity; SSH and Git
 * transport ports do not.
 * @param url - fetch or push URL as Git reports it.
 * @returns the location, or undefined for other URL shapes.
 */
export function parseRemoteUrl(url) {
    const trimmed = url.trim();
    const scheme = /^https?:\/\/(?:[^@/]+@)?([^/:]+(?::\d+)?)\/(.+)$/i.exec(trimmed)
        ?? /^(?:ssh|git):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/i.exec(trimmed);
    const scp = scheme === null ? /^(?:[^@/:]+@)?([^/:]+):(?!\/\/)(.+)$/.exec(trimmed) : null;
    const match = scheme ?? scp;
    if (match === null)
        return undefined;
    const [, host = '', path = ''] = match;
    const parts = path.replace(/\/+$/, '').replace(/\.git$/i, '').split('/');
    if (parts.length !== 2)
        return undefined;
    const [owner = '', name = ''] = parts;
    if (!isSegment(owner) || !isSegment(name))
        return undefined;
    return { host: host.toLowerCase(), owner, name };
}
/**
 * Parse a pull request web URL such as `https://github.com/owner/name/pull/12/files`.
 * @param url - web URL of a pull request.
 * @returns the location and number, or undefined for other URLs.
 */
export function parsePullRequestUrl(url) {
    const match = /^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(url.trim());
    if (match === null)
        return undefined;
    const [, host = '', owner = '', name = '', digits = ''] = match;
    const number = Number(digits);
    if (!isSegment(owner) || !isSegment(name) || !Number.isSafeInteger(number) || number <= 0)
        return undefined;
    return { host: host.toLowerCase(), owner, name, number };
}
