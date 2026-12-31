/** The normal form in which `hiddenResources` compares URIs. */
import { RESOURCE_SCHEME } from './mesh.js';

/** RFC 3986 section 2.3: encoding one of these never changes a URI. */
const UNRESERVED = /^[A-Za-z0-9\-._~]$/;
const HEX_PAIR = /^[0-9A-Fa-f]{2}$/;

/** RFC 3986 appendix B: scheme, authority, path, and the rest. */
const URI_PARTS = /^(?:([^:/?#]+):)?(?:\/\/([^/?#]*))?([^?#]*)([^]*)$/;

/** The `mcpose://<backendKey>/` prefixes of an exposed URI (ADR-0022). */
const MESH_PREFIXES = new RegExp(`^(?:${RESOURCE_SCHEME}[^/]+/)+`, 'i');

/**
 * Decodes the percent-encoding of unreserved characters until none is left.
 *
 * A decoded character can complete another encoded one. Each is resolved as
 * soon as it is complete, so one pass reaches the fixed point, and the work
 * is bounded by the length of the URI instead of a number of rounds that a
 * longer URI could exceed.
 */
function decodeUnreserved(uri: string): string {
  if (!uri.includes('%')) return uri;
  const out: string[] = [];
  for (const char of uri) {
    out.push(char);
    while (out.at(-3) === '%') {
      const pair = `${out.at(-2)}${out.at(-1)}`;
      if (!HEX_PAIR.test(pair)) break;
      const decoded = String.fromCharCode(parseInt(pair, 16));
      if (!UNRESERVED.test(decoded)) break;
      out.length -= 3;
      out.push(decoded);
    }
  }
  return out.join('');
}

/** RFC 3986 section 5.2.4. A path without a leading slash stays without. */
function removeDotSegments(path: string): string {
  const segments = path.split('/');
  // The empty segment before a leading slash is the root.
  const root = path.startsWith('/') ? 1 : 0;
  const out: string[] = [];
  segments.forEach((segment, index) => {
    if (segment !== '.' && segment !== '..') {
      out.push(segment);
      return;
    }
    if (segment === '..' && out.length > root) out.pop();
    // A dot segment at the end names a directory: keep the slash before it.
    if (index === segments.length - 1) out.push('');
  });
  return out.join('/');
}

/**
 * Normalizes a resource URI by the equivalence rules of RFC 3986 section
 * 6.2.2: case, percent-encoding, and dot segments.
 *
 * For comparison only. What is forwarded is what the client sent, because a
 * URI is the upstream's to interpret.
 *
 * An exposed mesh URI holds a whole upstream URI behind its prefix, and that
 * one is normalized as the URI it is. The backend key counts as a host, so
 * two keys that differ only in case are one here.
 */
export function normalizeResourceUri(uri: string): string {
  const decoded = decodeUnreserved(uri);
  const prefix = MESH_PREFIXES.exec(decoded)?.[0] ?? '';
  // Every part of the pattern is optional, so it matches any string.
  const [, scheme, authority, path = '', rest = ''] = URI_PARTS.exec(
    decoded.slice(prefix.length),
  )!;
  const host = (authority?.lastIndexOf('@') ?? -1) + 1;
  return [
    prefix.toLowerCase(),
    scheme === undefined ? '' : `${scheme.toLowerCase()}:`,
    authority === undefined
      ? ''
      : `//${authority.slice(0, host)}${authority.slice(host).toLowerCase()}`,
    removeDotSegments(path),
    rest,
  ]
    .join('')
    .replace(/%[0-9A-Fa-f]{2}/g, (encoded) => encoded.toUpperCase());
}
