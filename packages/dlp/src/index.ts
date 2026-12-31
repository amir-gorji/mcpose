export type {
  DetectOptions,
  Finding,
  FindingKind,
  RedactOptions,
  RedactedValue,
} from './detect.js';
export { detect, redact, redactValue } from './detect.js';

export type { TrustedDestination } from './destinations.js';
export { isTrustedDestination } from './destinations.js';

export type {
  EgressBlockRule,
  EgressDecision,
  EgressGuardOptions,
  EgressToolRule,
  RedactionMiddlewareOptions,
  RedactionReport,
} from './middleware.js';
export {
  createEgressGuard,
  createEgressRuleCheck,
  createRedactionMiddleware,
} from './middleware.js';
