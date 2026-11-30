/**
 * Runs the upstream forge panel's per-Session work under that Session's Agent.
 *
 * The panel service is written for a host-local checkout: its methods receive a
 * `Session` and call `ctx.fs` / `ctx.subprocess`, which in this deployment find
 * their sandbox through the ambient Agent initiator. UI requests and polling
 * have no initiator, so this thin wrapper supplies it for each panel call.
 * The panel itself stays upstream; only the execution boundary is added here.
 */
import { symbols } from '@deepseek-ai/cordis';
/**
 * Methods whose first argument names a Session, either as the Session or as its
 * id, and whose work touches the sandbox.
 */
const SESSION_METHODS = [
    'worktreeBases',
    'diffBases',
    'track',
    'dismiss',
    'refresh',
    'revisit',
    'localDiff',
    'localCommits',
    'localText',
    'localWrite',
    'changeRequestChecks',
    'changeRequestCommits',
    'changeRequestDiff',
    'changeRequestText',
    'changeRequestViewed',
    'setFileViewed',
    'changeRequestReview',
    'changeRequestReviewWrite',
    'submitReview',
    'markReady',
    'merge',
    'setAutoMerge',
    'rerunChecks',
    'requestReviews',
    'reviewerCandidates',
    'updateBranch',
    'worktreeCleanup',
    'requestWorktree',
    'cancelWorktree',
    'stopCreation',
    'retryWorktree',
    'restoreWorktree',
    'continueInProject',
];
/**
 * The Session a panel method's first argument names; some methods take the id
 * instead of the Session.
 * @param key - Session or Session id.
 * @returns the id.
 */
function sessionIdOf(key) {
    return typeof key === 'string' ? key : key.id;
}
/**
 * Run a panel call under the Session's Agent, or unchanged when the Agent is
 * not loaded (a listed but unopened Session).
 * @param panel - live panel service instance.
 * @param agents - agent registry.
 * @param name - method name.
 * @returns the wrapped method.
 */
function wrapMethod(panel, agents, name) {
    const original = Reflect.get(panel, name);
    return function (session, ...args) {
        const agent = agents.get(sessionIdOf(session));
        if (agent === undefined)
            return original.call(panel, session, ...args);
        return agents.withInitiator(agent, () => original.call(panel, session, ...args));
    };
}
/**
 * Wrap a stream of panel updates so the call that starts it and each pull,
 * which does the inspection, run under the Session's Agent.
 * @param panel - live panel service instance.
 * @param agents - agent registry.
 * @param name - method name.
 * @returns the wrapped stream method.
 */
function wrapStream(panel, agents, name) {
    const original = Reflect.get(panel, name);
    return async function* stream(session, ...args) {
        const agent = agents.get(session.id);
        if (agent === undefined) {
            yield* original.call(panel, session, ...args);
            return;
        }
        const iterator = agents.withInitiator(agent, () => original.call(panel, session, ...args))[Symbol.asyncIterator]();
        try {
            while (true) {
                const next = await agents.withInitiator(agent, () => iterator.next());
                if (next.done === true)
                    return;
                yield next.value;
            }
        }
        finally {
            await agents.withInitiator(agent, () => iterator.return?.(undefined))?.catch(() => { });
        }
    };
}
export const name = 'pr-panel-initiator';
export const inject = ['forgePanel', 'agents'];
export function apply(ctx) {
    ctx.inject(['forgePanel', 'agents'], (scope) => {
        const panel = Reflect.get(scope.forgePanel, symbols.original) ?? scope.forgePanel;
        const agents = scope.agents;
        const wrapped = [];
        for (const method of SESSION_METHODS) {
            if (typeof Reflect.get(panel, method) !== 'function')
                continue;
            Object.defineProperty(panel, method, {
                configurable: true,
                writable: true,
                value: wrapMethod(panel, agents, method),
            });
            wrapped.push(method);
        }
        for (const stream of ['follow', 'changesLens']) {
            if (typeof Reflect.get(panel, stream) !== 'function')
                continue;
            Object.defineProperty(panel, stream, {
                configurable: true,
                writable: true,
                value: wrapStream(panel, agents, stream),
            });
            wrapped.push(stream);
        }
        scope.effect(() => () => {
            for (const method of wrapped)
                Reflect.deleteProperty(panel, method);
        });
    });
}
