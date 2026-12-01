# Sync model result feedback

## Intent

Make **Sync models** confirm whether the provider catalog gained models or was already current. The existing generic success toast does not use the returned catalog, so users cannot tell what changed.

## Goals

- Compare model IDs immediately before and after a successful sync.
- Show `N new model(s) added · M total` when models were added.
- Show `Models up to date · M total` when the catalog is unchanged.
- Preserve the existing loading, error, and provider-reload behavior.
- Cover new, unchanged, and singular result wording with unit tests.

## Non-goals

- No backend or API changes.
- No persistent status, model diff panel, removal reporting, or additional notification system.
- No changes to enable/disable model feedback.

## Constraints

Use the existing Preact screen, `ProviderResponse.provider.availableModels` response, and global success toast. Keep the change small and consistent with current UI patterns.

## Approaches

1. **Result-specific toast (selected):** derive a message from the old and returned model lists and display it through the existing toast. Minimal UI and implementation cost; feedback disappears after the normal toast duration.
2. **Persistent inline status:** render the same result beside the button until another action. It remains visible longer but adds component state and permanent layout complexity without improving the sync operation itself.

The user approved the result-specific toast and delegated implementation choices.

## Implementation left to the builder

Add a pure message helper beside the existing provider model helpers, test it first, then use the sync response in `ProviderModels`. Verify the focused tests and TypeScript checks, exercise the UI in a browser, capture added-model and up-to-date outcomes, and open a PR with the screenshots.
