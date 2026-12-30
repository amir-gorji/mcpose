import { mapToolResult, rejectionMcpError } from 'mcpose';
import type { PolicyDecision, ProxyContext, ToolMiddleware } from 'mcpose';
import { redactValue } from './detect.js';
import type { RedactOptions } from './detect.js';
import { isTrustedDestination } from './destinations.js';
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

/** Reported once per tool result that had something redacted. */
export interface RedactionReport {
  readonly tool: string;
  /** Findings replaced across every channel of the result. */
  readonly findings: number;
  /** Non-text content blocks dropped because they cannot be scanned. */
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
   */
  readonly nonText?: 'drop' | 'keep';
  /** Observes each result that was changed. Never sees the redacted values. */
  readonly onRedaction?: (report: RedactionReport) => unknown;
}

/**
 * Builds middleware that redacts private data from every payload channel of
 * a tool result: text blocks, text-bearing embedded resources, and
 * `structuredContent`.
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
    const scrub = (text: string): string => {
      const result = redactValue(text, options);
      findings += result.findings;
      return result.value as string;
    };

    const result = mapToolResult(await next(req), {
      onText: (block) => ({ ...block, text: scrub(block.text) }),
      onOther: (block) => {
        if (block.type === 'resource' && 'text' in block.resource) {
          return {
            ...block,
            resource: { ...block.resource, text: scrub(block.resource.text) },
          };
        }
        if (nonText === 'keep') return block;
        dropped++;
        return null;
      },
      onStructured: (structured) => {
        const scrubbed = redactValue(structured, options);
        findings += scrubbed.findings;
        return scrubbed.value as Record<string, unknown>;
      },
    });

    if (findings > 0 || dropped > 0) {
      notify(options.onRedaction, { tool: req.params.name, findings, dropped });
    }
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
   * A destination named by argument is left out of the content scan, so a
   * trusted mailbox is not itself redacted as an email address.
   */
  readonly destination:
    string | ((args: Readonly<Record<string, unknown>>) => string | undefined);
}

/** Why the guard refused a call. Stamped on `ctx.policy.ruleId`. */
export type EgressBlockRule =
  | 'dlp:untrusted-destination'
  | 'dlp:destination-missing'
  | 'dlp:unlisted-tool'
  | 'dlp:secret-in-arguments';

/** One decision of the guard. Carries no argument values. */
export interface EgressDecision {
  readonly tool: string;
  readonly decision: 'allow' | 'redact' | 'block';
  /** Present when `decision` is `'block'`. */
  readonly rule?: EgressBlockRule;
  /** Private-data findings in the arguments. */
  readonly findings: number;
}

/** Options for {@link createEgressGuard}. */
export interface EgressGuardOptions extends RedactOptions {
  /**
   * The tools that send data somewhere, keyed by the name the client calls:
   * in a mesh, the namespaced name.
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
 * Builds the tool-call egress guard: request-side middleware that decides
 * whether a `tools/call` may carry its data to where it is going.
 *
 * Two checks run before the upstream is reached, in this order:
 *
 * 1. Destination. A tool listed in `tools` must name a destination on
 *    `trustedDestinations`. An untrusted or missing destination is refused.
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
      if (
        !isTrustedDestination(destination, options.trustedDestinations, tool)
      ) {
        return refuse(
          ctx,
          tool,
          'dlp:untrusted-destination',
          0,
          `Egress guard refused ${tool}: the destination is not on the trusted list`,
        );
      }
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

    const scanned = redactValue(args, options, skip);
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
