import { resolve } from 'node:path';
import { UsageError } from '../command.js';
import { readPrivateFile } from '../keys.js';
import { type HttpServer, httpRoute } from '../mcp/http.js';
import { connect, connectUpstream, type Upstream } from '../mcp/upstream.js';

/** The options of `wrap` and `init` that say which server is meant. */
export const SERVER_OPTIONS = {
  url: { type: 'string' },
  'header-env': { type: 'string', multiple: true },
  'header-file': { type: 'string', multiple: true },
  'allow-insecure-upstream': { type: 'boolean' },
} as const;

interface ServerValues {
  readonly url?: string | undefined;
  readonly 'header-env'?: string[] | undefined;
  readonly 'header-file'?: string[] | undefined;
  readonly 'allow-insecure-upstream'?: boolean | undefined;
}

/** A server to start, or one that runs already. */
type ServerChoice =
  | { readonly command: readonly string[] }
  | {
      readonly http: HttpServer;
      /** The same choice as arguments, without any secret. */
      readonly args: readonly string[];
      /** The environment variables that hold the headers. */
      readonly variables: readonly string[];
    };

/**
 * Reads the choice of a server. No message repeats what was given for a
 * header, because it can be the credential itself in the wrong place.
 *
 * @throws UsageError unless there is exactly one server that can be used.
 */
export function chooseServer(
  name: 'init' | 'wrap',
  {
    values,
    positionals,
    command,
    env,
  }: {
    readonly values: ServerValues;
    readonly positionals: readonly string[];
    readonly command: readonly string[];
    readonly env: NodeJS.ProcessEnv;
  },
): ServerChoice {
  const { url: address } = values;
  const isOne = (address === undefined) === command.length > 0;
  if (!isOne || positionals.length > 0) {
    throw new UsageError(
      `${name} takes either the command of the server after -- or its --url`,
    );
  }
  const fromEnv = values['header-env'] ?? [];
  const fromFile = values['header-file'] ?? [];
  const insecure = values['allow-insecure-upstream'] === true;
  if (address === undefined) {
    if (fromEnv.length + fromFile.length > 0 || insecure) {
      throw new UsageError('the options for headers and HTTP need a --url');
    }
    return { command };
  }

  const url = parseUrl(address, insecure);
  const headers = new Map<string, string>();
  const add = (
    option: string,
    given: string,
    read: (from: string) => string,
  ) => {
    const [, header = '', from = ''] = /^([^=]*)=(.+)$/s.exec(given) ?? [];
    if (!/^[\w!#$%&'*+.^`|~-]+$/.test(header) || OWN_HEADERS.test(header)) {
      throw new UsageError(
        `${option} takes <header>=<where to read it>, and not a header that the protocol sets itself (value not shown, it may be a secret)`,
      );
    }
    if (headers.has(header.toLowerCase())) {
      throw new UsageError(`the header ${header} is given twice`);
    }
    // A file made with an editor or with echo ends in a line break.
    const value = read(from).replace(/\r?\n$/, '');
    if (!/^[!-~](?:[ -~]*[!-~])?$/.test(value)) {
      throw new UsageError(
        `the value that ${option} found for ${header} is missing, or is not one line of printable ASCII (value not shown)`,
      );
    }
    headers.set(header.toLowerCase(), value);
    return [header, from] as const;
  };
  const args = ['--url', address, ...(insecure ? [INSECURE] : [])];
  const variables: string[] = [];
  for (const given of fromEnv) {
    const [, variable] = add('--header-env', given, (from) => env[from] ?? '');
    args.push('--header-env', given);
    variables.push(variable);
  }
  for (const given of fromFile) {
    const [header, path] = add('--header-file', given, (from) =>
      readPrivateFile(from, 'the file that --header-file names').toString(),
    );
    args.push('--header-file', `${header}=${resolve(path)}`);
  }
  return {
    http: { url, headers: Object.fromEntries(headers) },
    args,
    variables,
  };
}

/** Connects to the server that was chosen. */
export function connectServer(
  choice: ServerChoice,
  env: NodeJS.ProcessEnv,
  diagnose: (text: string) => void,
): Promise<Upstream> {
  return 'http' in choice
    ? connect(httpRoute(choice.http), diagnose)
    : connectUpstream(choice.command, env, diagnose);
}

const INSECURE = '--allow-insecure-upstream';

/** Headers that the transport or the protocol sets. */
const OWN_HEADERS =
  /^(?:mcp-.*|accept|connection|content-.*|expect|host|last-event-id|te|trailer|transfer-encoding|upgrade)$/i;

/** @throws UsageError when a credential would be readable on the way. */
function parseUrl(address: string, insecure: boolean): URL {
  const url = URL.canParse(address) ? new URL(address) : undefined;
  if (url === undefined || !/^https?:$/.test(url.protocol)) {
    throw new UsageError('--url takes an https URL');
  }
  if (url.username !== '' || url.password !== '') {
    throw new UsageError(
      'the --url holds a user name or a password, which every process on this machine can read. Use --header-env or --header-file.',
    );
  }
  if (url.protocol === 'http:' && !isLoopback(url.hostname) && !insecure) {
    throw new UsageError(
      `the --url is plain http to another machine, so anyone on the way could read the credential and change the calls. Use https, or accept that with ${INSECURE}`,
    );
  }
  return url;
}

/** `URL` has already brought every spelling of an address into one form. */
function isLoopback(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '[::1]' ||
    /^127\.\d+\.\d+\.\d+$/.test(hostname)
  );
}
