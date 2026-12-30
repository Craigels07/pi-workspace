---
description: Review the current changes once and fix confirmed problems
argument-hint: "[what to review]"
---
Review this: ${@:-all changes on this branch, including uncommitted ones}

1. Use `subagent` to start one `review`. As its base, name the branch that this one started from, or HEAD if only uncommitted changes count. It then gets the diff. Give it the purpose of the change and the risks you know of. Do not give it your opinion of the work.
2. When it reports, check each problem against the code yourself.
3. Fix the ones you can confirm. If a fix needs a design choice, ask first. The project's checks run by themselves when you finish. If it has none, run its tests.
4. Tell me what was fixed, what you rejected and why, and what remains. Do not start a second review.
