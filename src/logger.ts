export type LogDomain = "action" | "notify" | "modlist" | "cache" | "app";

export interface DomainLogger {
  debug(message: string, ...args: unknown[]): void;
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
}

let debugEnabled = false;

/**
 * Enable or disable `[debug]` log output (enabled only during Devvit playtest prerelease versions).
 */
export function setDebugEnabled(enabled: boolean): void {
  debugEnabled = enabled;
}

/**
 * Returns whether `[debug]` log output is currently enabled.
 */
export function isDebugEnabled(): boolean {
  return debugEnabled;
}

/**
 * Devvit playtest versions contain a 4th prerelease segment (e.g. `0.9.8.1`) or a hyphen (e.g. `0.9.8-0`).
 */
export function isPrereleaseVersion(version?: string): boolean {
  return Boolean(version && (version.includes("-") || version.split(".").length > 3));
}

/**
 * Creates a domain-prefixed logger mapping to standard console methods.
 * - debug -> console.debug with `[debug]` tag (suppressed unless debug logging is enabled)
 * - info  -> console.log
 * - warn  -> console.warn
 * - error -> console.error
 *
 * @param domain Subsystem domain name (e.g. 'action', 'notify', 'modlist', 'cache', 'app')
 * @returns DomainLogger instance
 */
export function createLogger(domain: LogDomain): DomainLogger {
  const prefix = `[${domain}]`;
  return {
    debug: (message: string, ...args: unknown[]) => {
      if (debugEnabled) {
        console.debug(`[debug] ${prefix} ${message}`, ...args);
      }
    },
    info: (message: string, ...args: unknown[]) => console.log(`${prefix} ${message}`, ...args),
    warn: (message: string, ...args: unknown[]) => console.warn(`${prefix} ${message}`, ...args),
    error: (message: string, ...args: unknown[]) => console.error(`${prefix} ${message}`, ...args),
  };
}

export const logger = {
  action: createLogger("action"),
  notify: createLogger("notify"),
  modlist: createLogger("modlist"),
  cache: createLogger("cache"),
  app: createLogger("app"),
};
