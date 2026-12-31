import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';

/**
 * Structured reason for a rejected call.
 *
 * Placed in the MCP error `data` field — the top-level error code is
 * unchanged (`MethodNotFound` / `InvalidRequest`) so existing clients are
 * unaffected. Agents and audit middleware can inspect `error.data.rejectionReason`
 * for programmatic handling and compliance logging.
 *
 * @stable
 */
export type RejectionReason =
  | 'TOOL_HIDDEN' // tool exists but is hidden from this caller
  | 'RESOURCE_HIDDEN' // resource exists but is hidden from this caller
  | 'BACKEND_UNROUTABLE' // mesh mode: no `<backendKey>__` name prefix or `mcpose://<backendKey>/` URI prefix names a configured backend
  | 'POLICY_DENIED' // @mcpose/policy: a rule denied, or no rule allowed (ADR-0017)
  | 'IDENTITY_UNRESOLVED' // identity could not be established; @mcpose/policy is its first emitter (ADR-0017)
  | 'CONSENT_MISSING' // v3: GDPR/CCPA consent gate blocked the call
  | 'SENSITIVITY_BLOCKED' // @mcpose/policy: a sensitivity-tier rule blocked the call (ADR-0017)
  | 'DELEGATION_INVALID' // the presented delegation chain is malformed (ADR-0016)
  | 'BUDGET_EXCEEDED' // @mcpose/policy: the per-session call budget is exhausted (ADR-0017)
  | 'SESSION_LIMIT' // max concurrent sessions reached (HTTP 503)
  | 'BODY_LIMIT'; // request body exceeded maxBodyBytes (HTTP 413)

// The `Record` annotation keeps this table and the union from drifting apart:
// a missing or extra key is a compile error.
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

/**
 * Narrows an untrusted value to `RejectionReason`.
 * `Object.hasOwn`, not `in`: the value can come from an upstream error, so a
 * prototype key like `constructor` must not pass as a member.
 */
export function isRejectionReason(value: unknown): value is RejectionReason {
  return typeof value === 'string' && Object.hasOwn(REJECTION_REASONS, value);
}

/**
 * Creates an `McpError` with the rejection reason embedded in `error.data`.
 * The top-level `code` is unchanged so clients that only inspect the code
 * are unaffected.
 */
export function rejectionMcpError(
  reason: RejectionReason,
  code: ErrorCode,
  message: string,
): McpError {
  return new McpError(code, message, { rejectionReason: reason });
}

/**
 * Marks an error that arrived from a backend.
 *
 * A symbol cannot be sent over JSON-RPC, so an upstream can neither set the
 * mark nor avoid it. It comes from the global registry because `@mcpose/audit`
 * reads it too, and may be installed beside another copy of this package.
 * Changing the key breaks that contract (ADR-0024).
 */
const UPSTREAM_ERROR = Symbol.for('mcpose.upstreamError');

/**
 * Marks `err` as raised by a backend, and returns it.
 *
 * Data that carries a `rejectionReason` is marked as well, on a copy, so the
 * claim keeps its origin when a middleware rebuilds the error around it, as in
 * `new McpError(err.code, err.message, err.data)`. What the client receives
 * is unchanged, because serialization ignores symbol keys.
 */
export function markUpstreamError(err: unknown): unknown {
  if (err === null || typeof err !== 'object') return err;
  Reflect.defineProperty(err, UPSTREAM_ERROR, { value: true });
  const { data } = err as { data?: unknown };
  if (data !== null && typeof data === 'object' && 'rejectionReason' in data) {
    Reflect.set(err, 'data', { ...data, [UPSTREAM_ERROR]: true });
  }
  return err;
}

/** True when `err`, or the data it carries, came from a backend. */
export function isUpstreamError(err: unknown): boolean {
  const marked = err as
    | {
        [UPSTREAM_ERROR]?: unknown;
        data?: { [UPSTREAM_ERROR]?: unknown } | null;
      }
    | null
    | undefined;
  return (
    marked?.[UPSTREAM_ERROR] === true || marked?.data?.[UPSTREAM_ERROR] === true
  );
}
