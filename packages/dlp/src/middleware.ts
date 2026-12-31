import { mapToolResult, rejectionMcpError } from 'mcpose';
import type {
  ListToolsMiddleware,
  PolicyDecision,
  ProxyContext,
  RejectionReason,
  ToolMiddleware,
} from 'mcpose';
import { redact, redactTree, redactValue } from './detect.js';
import type { RedactOptions } from './detect.js';
import { trustedLength } from './destinations.js';
import type { TrustedDestination } from './destinations.js';

/**
 * `ErrorCode.InvalidRequest` (-32600) without depending on
 * `@modelcontextprotocol/sdk`: the enum member is read off the public
 * signature of `rejectionMcpError`, so this package keeps `mcpose` as its
 * only peer.
 */
const INVALID_REQUEST = -32600 as Parameters<typeof rejectionMcpError>[1];

/**
 * Calls a host observer without letting it change the outcome of the call:
 * a throw is swallowed, and so is a rejected promise.
 */
function notify<T>(
  observer: ((info: T) => unknown) | undefined,
  info: T,
): void {
  if (observer === undefined) return;
  try {
    const returned = observer(info);
    if (returned instanceof Promise) returned.catch(() => undefined);
  } catch {
    // An observer failure must not turn an allowed call into a failed one,
    // or a refused call into an unexplained one.
  }
}

// ---------------------------------------------------------------------------
// Response side
// ---------------------------------------------------------------------------

/** Reported once per tool result, or failed call, that had something redacted. */
export interface RedactionReport {
  readonly tool: string;
  /** Findings replaced across every channel of the result or the error. */
  readonly findings: number;
  /** Content dropped because it cannot be scanned or safely rewritten. */
  readonly dropped: number;
}

/** Options for {@link createRedactionMiddleware}. */
export interface RedactionMiddlewareOptions extends RedactOptions {
  /**
   * What to do with content that cannot be scanned as text: images, audio,
   * resource links, and binary embedded resources. Default: `'drop'`,
   * because forwarding bytes nobody inspected is the leak this middleware
   * exists to prevent. An embedded resource that carries text is scanned
   * and kept either way.
   *
   * With `'keep'` only the binary payload goes through unread. The rest of
   * the block is scanned, and a resource link whose `uri` carries private
   * data is dropped, because a link with a rewritten address points nowhere.
   */
  readonly nonText?: 'drop' | 'keep';
  /** Observes each result that was changed. Never sees the redacted values. */
  readonly onRedaction?: (report: RedactionReport) => unknown;
}

/**
 * Every governance reason, kept verbatim in an error's data so a host pattern
 * cannot turn a refusal into something the audit layer does not recognize.
 * The `Record` annotation makes a missing or extra member a compile error.
 */
const REJECTION_REASONS: Record<RejectionReason, true> = {
  TOOL_HIDDEN: true,
  RESOURCE_HIDDEN: true,
  BACKEND_UNROUTABLE: true,
  POLICY_DENIED: true,
  IDENTITY_UNRESOLVED: true,
  CONSENT_MISSING: true,
  SENSITIVITY_BLOCKED: true,
  DELEGATION_INVALID: true,
  BUDGET_EXCEEDED: true,
  SESSION_LIMIT: true,
  BODY_LIMIT: true,
};

/** Links followed along `error.cause` before the rest is dropped. */
const MAX_CAUSES = 8;

type Scrub = (value: unknown, skip?: ReadonlyArray<string>) => unknown;

/**
 * The redacted form of whatever a call threw. A value with nothing to redact
 * is returned as the same object. Otherwise an error is copied, never
 * mutated, with its prototype, code, and symbol-keyed markers intact, so
 * `instanceof` and the layers outside still recognize it.
 */
function redactThrown(
  thrown: unknown,
  scrub: Scrub,
  options: RedactOptions,
  depth = 0,
): unknown {
  if (thrown === null || typeof thrown !== 'object' || Array.isArray(thrown)) {
    return scrub(thrown);
  }
  const changed: Record<string, unknown> = {};
  for (const key of Object.getOwnPropertyNames(thrown)) {
    if (key === 'name' || key === 'code') continue;
    const before = (thrown as unknown as Record<string, unknown>)[key];
    let after: unknown;
    if (key === 'cause') {
      after =
        depth < MAX_CAUSES
          ? redactThrown(before, scrub, options, depth + 1)
          : undefined;
    } else if (key === 'data') {
      after = redactErrorData(before, scrub);
    } else if (key === 'stack' && typeof before === 'string') {
      // Repeats the message, so its findings are not counted again.
      after = redact(before, options);
    } else {
      after = scrub(before);
    }
    if (after !== before) changed[key] = after;
  }
  if (Object.keys(changed).length === 0) return thrown;

  const descriptors = Object.getOwnPropertyDescriptors(thrown) as Record<
    string,
    PropertyDescriptor
  >;
  // Read through the original: on some engines `stack` is an accessor that
  // answers only for the object it was captured on.
  const stack = 'stack' in thrown ? { stack: thrown.stack } : {};
  for (const [key, value] of Object.entries({ ...stack, ...changed })) {
    descriptors[key] = {
      value,
      writable: true,
      configurable: true,
      enumerable: descriptors[key]?.enumerable ?? false,
    };
  }
  return Object.create(
    Object.getPrototypeOf(thrown) as object,
    descriptors,
  ) as Error;
}

function redactErrorData(data: unknown, scrub: Scrub): unknown {
  const reason = (data as { rejectionReason?: unknown } | null | undefined)
    ?.rejectionReason;
  const governed =
    typeof reason === 'string' && Object.hasOwn(REJECTION_REASONS, reason);
  return scrub(data, governed ? ['rejectionReason'] : []);
}

/** Result keys handled by `mapToolResult`, or that carry no payload. */
const MAPPED_KEYS = ['content', 'structuredContent', 'isError'];

/**
 * Builds middleware that redacts private data from what a tool call brings
 * back: text blocks, text-bearing embedded resources and their `uri`,
 * `structuredContent`, `_meta` at both levels, a legacy `toolResult`, any
 * result key it does not know, and the message, data, stack, and cause of an
 * error when the call fails.
 *
 * Put it first in `toolMiddleware`, before the audit middleware, so the
 * audit trail records the redacted result and never the raw one (ADR-0002).
 */
export function createRedactionMiddleware(
  options: RedactionMiddlewareOptions = {},
): ToolMiddleware {
  const nonText = options.nonText ?? 'drop';
  if (nonText !== 'drop' && nonText !== 'keep') {
    throw new Error(
      `createRedactionMiddleware: nonText is ${JSON.stringify(nonText)}, which is neither 'drop' nor 'keep'.`,
    );
  }

  return async (req, next) => {
    let findings = 0;
    let dropped = 0;
    // Returns its input, not a copy, when there was nothing to redact.
    const scrub: Scrub = (value, skip = []) => {
      const scrubbed = redactValue(value, options, skip);
      if (scrubbed.findings === 0) return value;
      findings += scrubbed.findings;
      return scrubbed.value;
    };
    const report = (): void => {
      if (findings === 0 && dropped === 0) return;
      notify(options.onRedaction, { tool: req.params.name, findings, dropped });
    };

    let raw: Awaited<ReturnType<typeof next>>;
    try {
      raw = await next(req);
    } catch (thrown) {
      const redacted = redactThrown(thrown, scrub, options);
      report();
      throw redacted;
    }

    const mapped = mapToolResult(raw, {
      onText: (block) => scrub(block, ['type']) as typeof block,
      onOther: (block) => {
        if (block.type === 'resource' && 'text' in block.resource) {
          // The uri is rewritten in place: the content it names is already
          // here, so the block survives losing the address.
          let { resource } = block;
          if (nonText === 'drop' && 'blob' in resource) {
            const { blob: _unread, ...readable } = resource;
            resource = readable;
            dropped++;
          }
          return {
            ...(scrub(block, ['type', 'resource']) as typeof block),
            resource: scrub(resource, ['mimeType', 'blob']) as typeof resource,
          };
        }
        if (nonText === 'drop') {
          dropped++;
          return null;
        }
        if (block.type === 'resource') {
          return {
            ...(scrub(block, ['type', 'resource']) as typeof block),
            resource: scrub(block.resource, [
              'mimeType',
              'blob',
            ]) as typeof block.resource,
          };
        }
        if (
          block.type === 'resource_link' &&
          redactValue(block.uri, options).findings > 0
        ) {
          dropped++;
          return null;
        }
        return scrub(block, ['type', 'mimeType', 'data']) as typeof block;
      },
      onStructured: (structured) => scrub(structured) as typeof structured,
    });
    // The keys mapToolResult passes through. A legacy result has no content
    // array and is returned whole, so there every key but the flag is one.
    const result = scrub(
      mapped,
      mapped === raw ? ['isError'] : MAPPED_KEYS,
    ) as typeof mapped;

    report();
    return result;
  };
}

// ---------------------------------------------------------------------------
// Request side
// ---------------------------------------------------------------------------

/** Says where a tool's destination lives in its arguments. */
export interface EgressToolRule {
  /**
   * The name of the top-level argument holding the destination, or a
   * function that derives it from the arguments. A function that returns
   * `undefined` means the call names no destination, which is refused.
   *
   * A destination is never rewritten. One named by argument is left out of
   * the content scan, so a trusted mailbox is not redacted as an email
   * address, but its query string and fragment are scanned and private data
   * there refuses the call. One derived by a function is scanned whole. What
   * the matching `trustedDestinations` entry itself spells out is not scanned.
   */
  readonly destination:
    string | ((args: Readonly<Record<string, unknown>>) => string | undefined);
}

/** Why the guard refused a call. Stamped on `ctx.policy.ruleId`. */
export type EgressBlockRule =
  | 'dlp:untrusted-destination'
  | 'dlp:destination-missing'
  | 'dlp:secret-in-destination'
  | 'dlp:unlisted-tool'
  | 'dlp:secret-in-arguments';

/** One decision of the guard. Carries no argument values. */
export interface EgressDecision {
  readonly tool: string;
  readonly decision: 'allow' | 'redact' | 'block';
  /** Present when `decision` is `'block'`. */
  readonly rule?: EgressBlockRule;
  /** Private-data findings in the arguments, or in the destination. */
  readonly findings: number;
}

/** Options for {@link createEgressGuard}. */
export interface EgressGuardOptions extends RedactOptions {
  /**
   * The tools that send data somewhere, keyed by the name the client calls:
   * in a mesh, the namespaced name. A key that matches no tool protects
   * nothing: add {@link createEgressRuleCheck} to `listToolsMiddleware` to
   * be told about one.
   */
  readonly tools: Readonly<Record<string, EgressToolRule>>;
  /** Every destination an egress tool may send to. Anything else is refused. */
  readonly trustedDestinations: ReadonlyArray<TrustedDestination>;
  /**
   * What to do when the arguments of an otherwise allowed call contain
   * private data. `'redact'` (default) forwards the call with the data
   * replaced; `'block'` refuses it. A trusted destination is inside the
   * boundary, but trust in the destination does not make a card number
   * something it should receive.
   */
  readonly onSecret?: 'redact' | 'block';
  /**
   * What to do with a tool that `tools` does not list. `'scan'` (default)
   * applies the content scan to its arguments and no destination check;
   * `'block'` refuses it, for a host that wants every tool classified.
   */
  readonly unlistedTools?: 'scan' | 'block';
  /** Observes every decision, allowed or not. */
  readonly onDecision?: (decision: EgressDecision) => unknown;
}

function assertEgressOptions(options: EgressGuardOptions): void {
  for (const [i, entry] of options.trustedDestinations.entries()) {
    if (typeof entry.destination !== 'string' || entry.destination === '') {
      throw new Error(
        `createEgressGuard: trustedDestinations[${i}].destination must be a non-empty string. An empty prefix would trust every destination.`,
      );
    }
    if (entry.match !== 'exact' && entry.match !== 'prefix') {
      throw new Error(
        `createEgressGuard: trustedDestinations[${i}].match is ${JSON.stringify(entry.match)}, which is neither 'exact' nor 'prefix'. It would be read as 'exact' and silently trust less than it says.`,
      );
    }
    if (entry.tools !== undefined && !Array.isArray(entry.tools)) {
      throw new Error(
        `createEgressGuard: trustedDestinations[${i}].tools must be an array of tool names. A bare string would be matched by substring.`,
      );
    }
  }
  for (const [name, rule] of Object.entries(options.tools)) {
    const kind = typeof rule.destination;
    if ((kind !== 'string' && kind !== 'function') || rule.destination === '') {
      throw new Error(
        `createEgressGuard: tools[${JSON.stringify(name)}].destination must be an argument name or a function.`,
      );
    }
  }
  if (
    options.onSecret !== undefined &&
    options.onSecret !== 'redact' &&
    options.onSecret !== 'block'
  ) {
    throw new Error(
      `createEgressGuard: onSecret is ${JSON.stringify(options.onSecret)}, which is neither 'redact' nor 'block'.`,
    );
  }
  if (
    options.unlistedTools !== undefined &&
    options.unlistedTools !== 'scan' &&
    options.unlistedTools !== 'block'
  ) {
    throw new Error(
      `createEgressGuard: unlistedTools is ${JSON.stringify(options.unlistedTools)}, which is neither 'scan' nor 'block'.`,
    );
  }
}

/**
 * Findings in the query string and fragment of a destination, past the part
 * the host listed. Scanned twice: as written, and as decoded parameters, so
 * `password=` is read by its name and `4111+1111` as spaced digits.
 */
function scanQuery(
  destination: string,
  listed: number,
  options: RedactOptions,
): number {
  const at = destination.search(/[?#]/);
  if (at === -1) return 0;
  const tail = destination.slice(Math.max(at, listed));
  let decoded = 0;
  for (const piece of tail.split(/[?#]/)) {
    for (const [name, value] of new URLSearchParams(piece)) {
      decoded +=
        redactValue({ [name]: value }, options).findings +
        redactValue(name, options).findings;
    }
  }
  return Math.max(decoded, redactValue(tail, options).findings);
}

const warnUnmatched = (names: ReadonlyArray<string>): void => {
  console.warn(
    `@mcpose/dlp: the egress guard names tools the proxy does not list, so their rules never apply: ${names.join(', ')}. In a mesh, use the namespaced name "<backendKey>__<tool>".`,
  );
};

/**
 * Builds `listToolsMiddleware` that reports the tool names in an egress
 * guard's configuration that match no listed tool: a misspelled name, or in a
 * mesh a name without its backend prefix. Such a rule never applies, and
 * nothing else says so.
 *
 * Pass it the same options as {@link createEgressGuard}. Each name is
 * reported once, when a listing reaches its last page without it, which
 * includes the tools of a mesh backend that was down at the time. The listing
 * itself is never changed. Default reporter: `console.warn`.
 */
export function createEgressRuleCheck(
  options: Pick<EgressGuardOptions, 'tools' | 'trustedDestinations'>,
  onUnmatched: (names: ReadonlyArray<string>) => unknown = warnUnmatched,
): ListToolsMiddleware {
  const pending = new Set([
    ...Object.keys(options.tools),
    ...options.trustedDestinations.flatMap((entry) => entry.tools ?? []),
  ]);
  return async (req, next) => {
    const page = await next(req);
    for (const { name } of page.tools) pending.delete(name);
    if (page.nextCursor === undefined && pending.size > 0) {
      const names = [...pending];
      pending.clear();
      notify(onUnmatched, names);
    }
    return page;
  };
}

/**
 * Builds the tool-call egress guard: request-side middleware that decides
 * whether a `tools/call` may carry its data to where it is going.
 *
 * Two checks run before the upstream is reached, in this order:
 *
 * 1. Destination. A tool listed in `tools` must name a destination on
 *    `trustedDestinations`. An untrusted or missing destination is refused,
 *    and so is a trusted one that carries private data in its query string.
 * 2. Content. The arguments are scanned for private data, which is redacted
 *    before forwarding or, with `onSecret: 'block'`, refused.
 *
 * A refusal throws a structured `POLICY_DENIED` rejection and stamps
 * `ctx.policy` first, the contract ADR-0017 set for any middleware that
 * denies a call. Compose it inside the audit middleware,
 * `[egressGuard, audit.middleware]`, and every refusal is recorded as a
 * rejected call with its reason. The upstream is never called for a
 * refused request.
 *
 * Evaluation is pure and synchronous: no I/O and no model in the call path.
 */
export function createEgressGuard(options: EgressGuardOptions): ToolMiddleware {
  assertEgressOptions(options);
  const onSecret = options.onSecret ?? 'redact';
  const unlistedTools = options.unlistedTools ?? 'scan';

  // Rules already warned about, so a client cannot flood the log.
  const warned = new Set<string>();
  const warnIfNamespaced = (tool: string): void => {
    for (const name of Object.keys(options.tools)) {
      if (warned.has(name) || !tool.endsWith(`__${name}`)) continue;
      warned.add(name);
      console.warn(
        `@mcpose/dlp: ${JSON.stringify(tool)} was called and has no egress rule, but ${JSON.stringify(name)} has one. In a mesh, key the rule by the namespaced name.`,
      );
    }
  };

  const refuse = (
    ctx: ProxyContext,
    tool: string,
    rule: EgressBlockRule,
    findings: number,
    message: string,
  ): never => {
    ctx.policy = Object.freeze<PolicyDecision>({
      decision: 'deny',
      ruleId: rule,
      reason: 'POLICY_DENIED',
    });
    notify(options.onDecision, { tool, decision: 'block', rule, findings });
    throw rejectionMcpError('POLICY_DENIED', INVALID_REQUEST, message);
  };

  return async (req, next, ctx) => {
    const tool = req.params.name;
    const args: Readonly<Record<string, unknown>> = req.params.arguments ?? {};
    // Own-key lookup: the tool name is client-controlled, so a name such as
    // `constructor` must not resolve to something off the prototype.
    const rule = Object.hasOwn(options.tools, tool)
      ? options.tools[tool]
      : undefined;

    const skip: string[] = [];
    let literal: string | undefined;
    if (rule === undefined) warnIfNamespaced(tool);
    if (rule !== undefined) {
      const destination =
        typeof rule.destination === 'function'
          ? rule.destination(args)
          : args[rule.destination];
      if (typeof destination !== 'string' || destination === '') {
        return refuse(
          ctx,
          tool,
          'dlp:destination-missing',
          0,
          `Egress guard refused ${tool}: the call names no destination`,
        );
      }
      const listed = trustedLength(
        destination,
        options.trustedDestinations,
        tool,
      );
      if (listed === undefined) {
        return refuse(
          ctx,
          tool,
          'dlp:untrusted-destination',
          0,
          `Egress guard refused ${tool}: the destination is not on the trusted list`,
        );
      }
      if (listed < destination.length) {
        // Refused, not redacted: a rewritten address sends the call to a
        // place nobody chose.
        const carried = Math.max(
          scanQuery(destination, listed, options),
          typeof rule.destination === 'function'
            ? redactValue(destination, options).findings
            : 0,
        );
        if (carried > 0) {
          return refuse(
            ctx,
            tool,
            'dlp:secret-in-destination',
            carried,
            `Egress guard refused ${tool}: the destination carries private data`,
          );
        }
      }
      literal = destination;
      if (typeof rule.destination === 'string') skip.push(rule.destination);
    } else if (unlistedTools === 'block') {
      return refuse(
        ctx,
        tool,
        'dlp:unlisted-tool',
        0,
        `Egress guard refused ${tool}: the tool is not classified`,
      );
    }

    const scanned = redactTree(args, options, { skip, literal });
    if (scanned.findings === 0) {
      notify(options.onDecision, { tool, decision: 'allow', findings: 0 });
      return next(req);
    }
    if (onSecret === 'block') {
      return refuse(
        ctx,
        tool,
        'dlp:secret-in-arguments',
        scanned.findings,
        `Egress guard refused ${tool}: the arguments contain private data`,
      );
    }
    notify(options.onDecision, {
      tool,
      decision: 'redact',
      findings: scanned.findings,
    });
    return next({
      ...req,
      params: {
        ...req.params,
        arguments: scanned.value as Record<string, unknown>,
      },
    });
  };
}
