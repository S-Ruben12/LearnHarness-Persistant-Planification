# LearnHarness Persistant Planification

A LearnHarness plugin (`apiVersion: 1`) that lets you define persistent learning plans per topic/graph so every teaching session shares the same overarching objective, knowledge graph awareness, and mastery-guided next steps.

## Features

- **Per-Topic Learning Plans:** Define a topic, trigger keywords (e.g. `math, calculus`), overarching learning objective, and optional roadmap steps (`pending`, `in_progress`, `done`).
- **Automatic Session Context:** Injects active plans into `teacher`, `practice`, and `prober` agents via `ctx.registerInstructions`.
- **Graph & Mastery Integration:** Inspects `ctx.learning.graph()` and reads Mastery snapshots (when the Mastery plugin is installed) so the tutor can suggest continuing a concept, going deeper, or advancing to the next notion.
- **Planification UI:** Accessible from the sidebar and graph view.

## Development & Testing

```bash
npm test
```
