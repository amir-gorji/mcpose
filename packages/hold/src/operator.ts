import { userInfo } from 'node:os';

/** The operating-system user, as the trail names an operator. */
export function operator(): `os:${string}` {
  try {
    return `os:${userInfo().username}`;
  } catch {
    // The user has no account entry, which is common in a container.
    return `os:#${process.getuid?.() ?? 'unknown'}`;
  }
}
