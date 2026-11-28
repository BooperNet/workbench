// Credential bindings: env var validation, placeholders, and the hosts a
// binding adds to the network allowlist.
import type { Credential } from "../shared/types";

// Mirrors bin/wb validate_env: names the workbench sets, or too dangerous.
const RESERVED_ENV = new Set(["PATH", "HOME", "USER", "SHELL", "LD_PRELOAD", "LD_LIBRARY_PATH", "NODE_OPTIONS",
  "PYTHONPATH", "GH_TOKEN", "GITHUB_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "GIT_ASKPASS",
  "BASH_ENV", "ENV", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "PIP_CERT"]);
const RESERVED_PREFIX = ["WB_", "WORKBENCH_", "GIT_", "SSL_", "NODE_"];

export const reservedEnv = (v: string): boolean =>
  RESERVED_ENV.has(v) || RESERVED_PREFIX.some((p) => v.startsWith(p)) || v.toLowerCase().endsWith("_proxy");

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
