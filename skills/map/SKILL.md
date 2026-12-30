---
name: map
description: Draws what calls what as a diagram. Use when the owner asks how parts fit together, what uses something, or what a change would affect.
---

# Map

1. Pick the starting point: the function, command or route in question. Search for its callers and what it calls. For a wide area, use one `explore` for each part.
2. Confirm every arrow in the code. Leave out what you only assume, or label it "not confirmed".
3. Draw one Mermaid `flowchart TD` with at most 15 boxes. Each box holds a name, `file:line` and a few words on what it does. Quote every label. Write the condition on an arrow that is not always taken.
4. Below it, answer the question in one or two sentences. If it is about a change, list what would be affected.

If it does not fit in 15 boxes, draw the outer level and offer to go into one part.
