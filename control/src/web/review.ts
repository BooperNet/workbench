// What an approval covers. The page refreshes by itself, so the commit it has
// now can be newer than the one the user looked at. Only a commit whose diff
// they opened can be approved or merged.
import type { PullRequest } from "../shared/types.ts";

type Pr = Pick<PullRequest, "repo" | "number" | "head" | "base" | "baseSha">;

/** A diff between two fixed commits: it can't change while it's being read. */
export const diffUrl = (pr: Pr): string => `https://github.com/${pr.repo}/compare/${pr.baseSha}...${pr.head}`;

/** Whether it can be approved or merged now, and if not, why. */
export function reviewGate(pr: Pr, seen: string | undefined): { ok: boolean; why?: string; changed?: boolean } {
  // Against another branch, the diff can leave out code that is on that branch,
  // and the PR can be pointed at main later without a new commit.
  if (pr.base !== "main") return { ok: false, why: `This is for ${pr.base}, not main, so it can't be approved or merged here.` };
  if (!seen) return { ok: false, why: "Open the diff first." };
  if (seen !== pr.head) return { ok: false, changed: true, why: "It has changed since you opened the diff. Open it again." };
  return { ok: true };
}
