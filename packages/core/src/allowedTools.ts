/**
 * `ProxyOptions.allowedTools`: the closed form of tool governance. Only a
 * tool that is allowed exists for the client. See ADR-0027.
 */
import { resolveArgPath, type HiddenToolPredicate } from './hiddenTools.js';

/**
 * Decides whether a tool is allowed. The signature is the one of
 * {@link HiddenToolPredicate}, with the opposite answer: `args` is
 * `undefined` during list filtering and always an object at call time.
 *
 * Only `true` allows. A predicate that throws, or returns anything that is
 * not a boolean, refuses the tool and is reported through `onError`.
 */
export type AllowedToolPredicate = HiddenToolPredicate;

/** Options for {@link dispatcherAwareAllow}. */
export interface DispatcherAwareAllowOptions {
  /** Tool names to allow, whether called directly or through a dispatcher. */
  tools: ReadonlyArray<string>;
  /** Dispatcher (meta-tool) names to allow, if their target is in `tools`. */
  dispatchers: ReadonlyArray<string>;
  /** Path to the target tool name inside the dispatcher's arguments. Dotted paths are supported, e.g. `'request.tool.name'`. */
  argPath: string;
}

/** One answered page of `tools/list`, before anything was filtered out. */
interface ListedPage {
  /** The cursor the page was requested with; `undefined` for the first page. */
  cursor: string | undefined;
  /** The cursor of the page after it; `undefined` for the last page. */
  nextCursor: string | undefined;
  /** Every exposed tool name on the page. */
  names: ReadonlySet<string>;
}

/** The `allowedTools` option, checked and ready to apply. */
export interface ToolAllowlist {
  allows: AllowedToolPredicate;
  /** Where the operator hears about a refusal the client cannot explain. */
  reportError: (err: unknown) => void;
  /**
   * Returns a function that reads the pages of one client's lists and reports
   * an allowed name that no page contains. What was reported is remembered by
   * the allowlist, so sharing it between sessions reports each name once.
   */
  watchLists: () => (page: ListedPage) => void;
}

/**
 * Checks a list of tool names, and copies it. Everything refused here would
 * match no tool, so the author would get a proxy that is closed where they
 * meant it to be open, and nothing that says so.
 */
function toNameSet(
  option: string,
  names: ReadonlyArray<string>,
): ReadonlySet<string> {
  if (!Array.isArray(names)) {
    throw new Error(
      `mcpose: ${option} must be an array of tool names, got ${JSON.stringify(names)}, so no tool would be allowed`,
    );
  }
  for (const name of names as ReadonlyArray<unknown>) {
    if (typeof name !== 'string' || name.trim() === '') {
      throw new Error(
        `mcpose: ${option} contains ${JSON.stringify(name)}, which would match no tool — every entry must be a non-empty tool name`,
      );
    }
    if (name.includes('*')) {
      throw new Error(
        `mcpose: ${option} contains ${JSON.stringify(name)}, which would match no tool — names are compared exactly and "*" is not a wildcard. Pass a predicate to allow a group, e.g. (name) => name.startsWith('crm__')`,
      );
    }
  }
  return new Set(names);
}

/**
 * An {@link AllowedToolPredicate} that allows the listed tools both directly
 * and through the listed dispatchers.
 *
 * Fail-closed: a dispatcher call whose target is not in `tools`, is itself a
 * dispatcher, or cannot be read as a string at `argPath` is refused. The
 * dispatcher itself stays listed in `tools/list`.
 *
 * The target is compared as the dispatcher's argument spells it. In a mesh
 * that is the upstream's own name, without the backend key.
 *
 * @example
 * allowedTools: dispatcherAwareAllow({
 *   tools: ['search_issues', 'get_issue'],
 *   dispatchers: ['execute_sentry_tool'],
 *   argPath: 'name',
 * })
 */
export function dispatcherAwareAllow(
  options: DispatcherAwareAllowOptions,
): AllowedToolPredicate {
  const tools = toNameSet('dispatcherAwareAllow tools', options.tools);
  const dispatchers = toNameSet(
    'dispatcherAwareAllow dispatchers',
    options.dispatchers,
  );

  return (name, args) => {
    // Before `tools`: a dispatcher listed in both still has its target read.
    if (!dispatchers.has(name)) return tools.has(name);
    // args === undefined is the list phase: the dispatcher stays listed.
    if (args === undefined) return true;
    const target = resolveArgPath(args, options.argPath);
    return (
      typeof target === 'string' &&
      tools.has(target) &&
      !dispatchers.has(target)
    );
  };
}

/** Wraps a host predicate so that only a plain `true` allows a tool. */
function onlyTrue(
  predicate: AllowedToolPredicate,
  reportError: (err: unknown) => void,
): AllowedToolPredicate {
  return (name, args) => {
    let verdict: unknown;
    try {
      verdict = predicate(name, args);
    } catch (cause) {
      reportError(
        new Error(
          `mcpose: allowedTools threw for tool ${JSON.stringify(name)}, so the tool was refused`,
          { cause },
        ),
      );
      return false;
    }
    if (typeof verdict === 'boolean') return verdict;
    // An async predicate answers with a promise, which is truthy whatever it
    // resolves to. It is refused here, and its rejection must not end the
    // process as an unhandled one.
    Promise.resolve(verdict).catch(() => {});
    reportError(
      new Error(
        `mcpose: allowedTools did not return a boolean for tool ${JSON.stringify(name)}, so the tool was refused — the predicate must be synchronous`,
      ),
    );
    return false;
  };
}

/**
 * Builds the allowlist from the options, or `undefined` when `allowedTools`
 * is left out and every tool is open.
 *
 * @throws On a value that cannot mean what its author intended.
 */
export function createToolAllowlist(
  options: {
    allowedTools?: ReadonlyArray<string> | AllowedToolPredicate;
  },
  reportError: (err: unknown) => void,
): ToolAllowlist | undefined {
  if (!('allowedTools' in options)) return undefined;
  const { allowedTools } = options;
  if (allowedTools === undefined) {
    // What a misspelled or missing configuration key gives. Reading it as
    // "left out" would open the proxy in the one place that asked to close it.
    throw new Error(
      'mcpose: allowedTools is set to undefined, so every tool would be open. Leave the option out to mean that, or pass [] to allow nothing',
    );
  }
  if (typeof allowedTools === 'function') {
    return {
      allows: onlyTrue(allowedTools, reportError),
      reportError,
      watchLists: () => () => {},
    };
  }

  const names = toNameSet('allowedTools', allowedTools);
  const reported = new Set<string>();

  return {
    allows: (name) => names.has(name),
    reportError,
    watchLists: () => {
      // The list being paged through: the cursor it continues at, and the
      // names no page has contained yet. One is enough. A client that pages
      // through two lists at once only delays the report.
      let open: { cursor: string; missing: string[] } | undefined;

      return ({ cursor, nextCursor, names: listed }) => {
        const pending =
          cursor === undefined
            ? [...names]
            : cursor === open?.cursor
              ? open.missing
              : undefined;
        if (pending === undefined) return;

        const missing = pending.filter((name) => !listed.has(name));
        if (nextCursor !== undefined) {
          open = { cursor: nextCursor, missing };
          return;
        }
        open = undefined;
        for (const name of missing) {
          if (reported.has(name)) continue;
          reported.add(name);
          reportError(
            new Error(
              `mcpose: allowedTools contains ${JSON.stringify(name)}, but no listed tool has that name — check the spelling, and in a mesh the "<backendKey>__" prefix`,
            ),
          );
        }
      };
    },
  };
}
