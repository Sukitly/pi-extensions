# Shared gateway helpers

Used by `../command-code/`, `../open-design/` and `../usage-widget.ts`; this is not an extension entry point.

- `catalog.ts`: Command Code's built-in catalog matching, parameterized by provider and base URL.
- `widget.ts`: shared 10-column bars, local reset times, theme-colored pace segments and numeric pace differences for windows of at least one day.
- `usage-lifecycle.ts`: Pi widget factories, session/model/agent hooks, three-minute refresh throttle, stale data and cancellation. No polling timer or private credential storage.

Provider-specific code supplies native authentication, credential resolution, API requests and response adapters. Keep this sibling directory when installing any of the three extensions.
