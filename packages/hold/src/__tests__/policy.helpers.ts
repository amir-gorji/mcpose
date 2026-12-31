import { digestOf } from './ledger.helpers.js';

/** The policy of the design document, as text, so that a test can break it. */
export const designPolicy = `{
  "version": 1,
  "mode": "enforce",
  "identity": "ops-agent",
  "upstream": "infra",
  "defaults": {
    "undeclared": "deny",
    "holdWait": "45s",
    "approvalTtl": "15m",
    "repeatWindow": "10m",
    "upstreamTimeout": "120s",
    "settleAfter": "5m"
  },
  "tools": {
    "volume_list": { "effect": "read", "decision": "allow" },
    "volume_delete": { "effect": "change", "decision": "ask", "approvers": ["dana"], "identityFields": ["/id"] },
    "volume_restore": { "effect": "change", "decision": "allow", "recovery": true },
    "credit_issue": { "effect": "change", "decision": "allow", "limits": ["credit-per-customer"],
                      "identityFields": ["/customer", "/amount"], "onReportedError": "unknown" }
  },
  "limits": {
    "credit-per-customer": {
      "quantity": { "arg": "/amount", "unit": "EUR", "decimals": 2 },
      "scope": { "arg": "/customer" },
      "window": "24h",
      "max": "500.00",
      "askAbove": "200.00"
    }
  },
  "approval": { "sameUser": "refuse", "pendingPerIdentity": 5 },
  "approvers": { "dana": { "tokenSha256": "${digestOf('token')}" } },
  "notify": { "webhook": "https://chat.example/hooks/1", "includeSummary": false }
}`;

/** The smallest policy that loads. */
export const smallPolicy = {
  version: 1,
  mode: 'enforce',
  identity: 'ops-agent',
  upstream: 'infra',
};

/** The design policy with the value at a path set, or removed. */
export function changed(path: (string | number)[], value?: unknown): string {
  const document = JSON.parse(designPolicy) as unknown;
  let at = document as Record<string | number, unknown>;
  for (const key of path.slice(0, -1)) at = at[key] as typeof at;
  const last = path.at(-1)!;
  if (value === undefined) delete at[last];
  else at[last] = value;
  return JSON.stringify(document);
}
