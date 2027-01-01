/**
 * Whether a hostname is this machine. It takes the `hostname` of a `URL`,
 * which has already brought every spelling of an address into one form.
 */
export function isLoopback(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '[::1]' ||
    /^127\.\d+\.\d+\.\d+$/.test(hostname)
  );
}
