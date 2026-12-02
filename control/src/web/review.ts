// What an approval covers: the commit shown on the card when the button is
// pressed. The server pins the approval to that commit, so a later push isn't
// covered. Opening the diff first is up to the user; if they did and the PR has
// changed since, the card says so.
import type { PullRequest } from "../shared/types.ts";

type Pr = Pick<PullRequest, "repo" | "number" | "head" | "base" | "baseSha">;

/** A diff between two fixed commits: it can't change while it's being read. */
export const diffUrl = (pr: Pr): string => `https://github.com/${pr.repo}/compare/${pr.baseSha}...${pr.head}`;

/** Whether it can be approved or merged now, and what to tell the user. */
export function reviewGate(pr: Pr, seen: string | undefined): { ok: boolean; why?: string; changed?: boolean } {
  // Against another branch, the diff can leave out code that is on that branch,
  // and the PR can be pointed at main later without a new commit.
  if (pr.base !== "main") return { ok: false, why: `This is for ${pr.base}, not main, so it can't be approved or merged here.` };
  if (seen && seen !== pr.head) {
    return { ok: true, changed: true, why: `It has changed since you opened the diff. Approving covers ${pr.head.slice(0, 7)}.` };
  }
  return { ok: true };
}
