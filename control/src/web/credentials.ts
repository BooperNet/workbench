// Credential bindings: env var validation, placeholders, and the hosts a
// binding adds to the network allowlist.
import type { Credential } from "../shared/types";
import { RESERVED_ENV } from "./mock";

export const placeholder = (name: string): string => `wb-placeholder-${name}`;

/** What the workbench sees in its environment for this credential. */
export function envValue(c: Credential): string {
  return c.delivery === "injected" ? placeholder(c.name) : "•••••• (real value)";
}

export function envVarError(envVar: string, others: string[]): string | undefined {
  if (!/^[A-Z_][A-Z0-9_]*$/.test(envVar)) return "Upper-case letters, digits and _; can't start with a digit";
  if (RESERVED_ENV.includes(envVar)) return `${envVar} is set by the workbench itself`;
  if (others.includes(envVar)) return "Another credential already uses this name";
  return undefined;
}

/** Hosts reachable because of attached credentials (injected ones are bound there). */
export function credentialHosts(names: string[], all: Credential[]): string[] {
  return [...new Set(all.filter((c) => names.includes(c.name)).flatMap((c) => c.hosts))];
}
