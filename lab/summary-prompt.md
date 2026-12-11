# This run: the weekend summary

This run has one job: write the user's weekend summary. The user mostly
works at weekends, and this is the only place the lab asks them for anything.
Their time is short: include only what they should act on, and leave out
anything the lab can decide or check itself. Don't start other work in this
run.

1. Read the week in the org: issues, PRs, reviews, merges, deployments, and
   the open issues labelled `user-blocker`. Read last week's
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

At most three things for the user to try, and only where their answer would
change what the lab does next. Automated tests and the lab's own checks cover
the rest. For each: where (the `https://lab-<name>.boopernet.dev` link), what
to do, and the question to answer. Only things that are deployed and working.
The user answers in this issue. If nothing needs them, say so in one line.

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
against its share (below). Questions for the user go here too, at most three,
each one they can answer in a line.

## This week's numbers (from the gateway, not the org)

{numbers}

## This week's refusals (from the gateway log)

{walls}
