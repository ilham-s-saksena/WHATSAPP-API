# Taste

## Workflow
- Diagnose before editing: inspect the existing architecture, installed versions, and actual usage first, identify the real root cause, and only then implement — do not jump to code changes or assume the suspected cause is correct. Confidence: 0.85
- Verify claims against real behavior before reporting success; explicitly distinguish what was actually verified from what still needs production verification, and never claim a fix works just because the code compiles or passes syntax checks. Confidence: 0.85
- Do not run production deployments, restart production services, or take destructive actions (deleting data/credentials) without explicit authorization; preserve existing data and stop to explain before anything irreversible. Confidence: 0.8

## Coding style
- Prefer the smallest targeted set of changes: preserve existing project architecture, coding style, endpoint names, and response shapes; avoid rewrites, unrelated edits, new dependencies, or unnecessary abstractions. Confidence: 0.85
