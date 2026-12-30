---
description: Ask three model families the same question and combine their answers
argument-hint: "<question>"
---
Put this to a panel: ${@:-the question we are discussing}

1. Use `subagent` to start three `review` runs in parallel, with the roles `main`, `review` and `open`. Give all three the same brief: the question, the facts, the limits and the relevant files. Do not tell them about each other or what you think.
2. Their reports arrive by themselves. When all three are there, go on. If one fails, carry on with the others and say so.
3. Check the claims that decide the answer.
4. Write one combined answer: the recommendation first, then what they agree on, then each disagreement with who said what and which side the evidence supports. If two ran on the same model family, say so.

Change nothing until I decide.
