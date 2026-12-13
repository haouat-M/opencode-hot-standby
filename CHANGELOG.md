# Changelog

## 2.1.0 (2026-12-14)
- Added task-aware routing (`code`, `vision`, `video`, `general`) via `detectTaskFromPrompt`.
- Added proactive `x-ratelimit-remaining-*` header monitoring (`proactiveRemainingThreshold`).
- Added automatic env-var gating for NVIDIA Integrate (`nvidiaApiKeyEnv`, default `NVIDIA_API_KEY`) and `/health` gating for `local-qwen`.
- Packaged as a standalone GitHub-ready OpenCode extension with `install.ps1` and automated tests.
