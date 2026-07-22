# Changelog

All notable changes to HaveurPin3atit appear in this file.

## 1.0.0-rc.1

### Added

- Added four session-scoped child management tools for Codex, Grok, and Composer routes.
- Added explicit child lifecycle states, bounded user-question handling, cancellation, and evidence receipts.
- Added signed release verification with Ed25519 and SHA-256.
- Added prompted upgrades, explicit channel changes, and verified rollback.
- Added a deterministic public release builder and public-tree safety scanner.

### Compatibility

- Pinned Pi support to `0.80.10` for this release candidate.
- Kept parent-provider compatibility separate from child-executor support.
