// Credential bindings: env var validation, placeholders, and the hosts a
// binding adds to the network allowlist.
import type { Credential, EnvVariable } from "../shared/types";

// Mirrors bin/wb validate_env: names the workbench sets, or too dangerous.
const RESERVED_ENV = new Set(["PATH", "HOME", "USER", "SHELL", "LD_PRELOAD", "LD_LIBRARY_PATH", "NODE_OPTIONS",
  "PYTHONPATH", "GH_TOKEN", "GITHUB_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "GIT_ASKPASS",
  "BASH_ENV", "ENV", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "PIP_CERT"]);
const RESERVED_PREFIX = ["WB_", "WORKBENCH_", "GIT_", "SSL_", "NODE_"];

export const reservedEnv = (v: string): boolean =>
  RESERVED_ENV.has(v) || RESERVED_PREFIX.some((p) => v.startsWith(p)) || v.toLowerCase().endsWith("_proxy");

// Mirrors bin/wb VAR_RESERVED and VAR_PREFIXES: stricter, because agents can
// suggest plain variables. wb checks again.
const VAR_RESERVED = new Set(["IFS", "PS4", "PROMPT_COMMAND", "SHELLOPTS", "BASHOPTS", "CDPATH", "TMPDIR", "EDITOR",
  "VISUAL", "PAGER", "BROWSER", "PERL5OPT", "PERL5LIB", "RUBYOPT", "RUBYLIB", "JAVA_TOOL_OPTIONS", "GOFLAGS",
  "RUSTC_WRAPPER", "MAKEFLAGS", "DISABLE_AUTOUPDATER", "PWD", "LOGNAME"]);
const VAR_PREFIX = ["ANTHROPIC_", "CLAUDE_", "MCP_", "GH_", "GITHUB_", "LD_", "DYLD_", "PYTHON", "NPM_CONFIG_",
  "PIP_", "UV_", "CARGO_", "BASH_", "XDG_"];

/** What's wrong with a plain variable. `others`: names already in use. */
export function variableError({ name, value }: EnvVariable, others: string[]): string | undefined {
  if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(name)) return "Names use upper-case letters, digits and _, and can't start with a digit";
  if (reservedEnv(name) || VAR_RESERVED.has(name) || VAR_PREFIX.some((p) => name.startsWith(p))) {
    return `${name} can't be set as a plain variable`;
  }
  if (others.includes(name)) return `${name} is already used`;
  if (!value.trim()) return `${name} needs a value`;
  if (value.length > 500 || /\p{C}/u.test(value)) return `${name}: the value must be one line of at most 500 characters`;
  return undefined;
}

export const placeholder = (name: string): string => `wb-placeholder-${name}`;

/** What the workbench sees in its environment for this credential. */
export function envValue(c: Credential): string {
  return c.delivery === "injected" ? placeholder(c.name) : "•••••• (real value)";
}

export function envVarError(envVar: string, others: string[]): string | undefined {
  if (!/^[A-Z_][A-Z0-9_]{0,63}$/.test(envVar)) return "Upper-case letters, digits and _; can't start with a digit";
  if (reservedEnv(envVar)) return `${envVar} is set by the workbench itself or not allowed`;
  if (others.includes(envVar)) return "Another credential already uses this name";
  return undefined;
}

/** Hosts reachable because of attached credentials (injected ones are bound there). */
export function credentialHosts(names: string[], all: Credential[]): string[] {
  return [...new Set(all.filter((c) => names.includes(c.name)).flatMap((c) => c.hosts))];
}
