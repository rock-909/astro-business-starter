---
name: Astro Business Starter Design
description: Entry point for the current reference design system.
---

# Design entry

This file is an entry point, not a separate design specification.

- Current design direction and decisions: `docs/design/设计真相.md`. `docs/design/`
  covers only setting a derived site's visual direction and design review of new
  or reworked motion.
- Component boundaries and implementation rules: `.claude/rules/ui-i18n-consent.md`.
  Day-to-day code, style implementation and acceptance in this repository follow
  this file.
- Website theme entry: the token blocks at the top of `src/styles/global.css`
- Global behavior and component styles: the rest of `src/styles/global.css`

A derived site that runs the design-direction stage (`docs/design/设计真相.md`,
"视觉候选与 AI/Figma") records its chosen direction here: intent, rules and
preferences, named anti-patterns and the gold examples it was held against,
without copying token values.

When these sources disagree, verify the rendered behavior and update the
relevant canonical source instead of copying values into this file.
