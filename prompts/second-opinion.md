---
description: Ask the strongest model from another family about a plan, decision or change
argument-hint: "[question]"
---
Get a second opinion on this: ${@:-the plan or decision we are discussing}

1. Use `subagent` to start one `review` with the role `strong`. Give it the question, the facts, the limits and the relevant files. Leave out which answer you prefer.
2. When it reports, check its main claims yourself.
3. Tell me in a few lines: its answer, where it differs from yours, and what you recommend now. If it ran on the same model family as you, say so.

Change nothing until I decide.
