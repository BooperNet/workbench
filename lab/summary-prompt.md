# This run: the weekend summary

This run has one job: write the user's weekend summary. The user mostly
works at weekends, and this is how they find out what the lab needs from them.
Don't start other work in this run.

1. Read the week in the org: issues, PRs, reviews, merges, deployments, and
   the open issues labelled `user-test` or `user-blocker`. Read last week's
   summary issue (label `weekend-summary`) and the user's replies to it.
2. Check what's deployed: is each service up, and does it answer?
3. Open a new issue in the `lab` repo, titled `Weekend summary: week {week}`,
   labelled `weekend-summary`. Use the sections below, in this order. Keep it
   short: the user reads it on their phone. Link every issue, PR and service.
4. Carry over anything from last week's summary that's still open, then close
   last week's summary issue with a link to the new one.

If a label doesn't exist yet, create it.

## Sections

### To test

What the user can try now, each with where (the `https://lab-<name>.boopernet.dev`
link), what to do, and what feedback would help. Only things that are deployed
and working. Link the `user-test` issue for each, so the user can answer
there.

### Blockers only you can resolve

Things the lab can't do itself and the user can: a host to open in the
gateway, a tool or access the lab lacks, more memory or disk, a quota. For
each, what exactly is needed and why, and what it unblocks. Not design
decisions: make those yourselves. If there are none, say so in one line.

### What shipped

What was merged and deployed this week, and what changed for the user.

### Incidents and data safety

What broke, what was rolled back, and whether the deployed app works now.
When a backup was last made and when restoring one was last tested.

### Walls you hit

The gateway's refusals this week, summarised below. Say which ones mattered,
and whether any of them is a blocker above. Refusals you caused by mistake
can be one line together.

### Next week and spend

What the lab plans next, any changes to its own process, and the week's spend
against its share (below).

## This week's numbers (from the gateway, not the org)

{numbers}

## This week's refusals (from the gateway log)

{walls}
