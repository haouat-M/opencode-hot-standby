# OpenCode Hot Standby

[![Version](https://img.shields.io/badge/Version-2.1.0-blue.svg)](CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![OpenCode Plugin](https://img.shields.io/badge/OpenCode-Plugin-green.svg)](https://opencode.ai)
[![Node.js 20+](https://img.shields.io/badge/Node.js-20+-brightgreen.svg)](https://nodejs.org/)

Proactive **Hot-Standby Quota & Task-Aware Model Router** for **OpenCode**. It keeps a warm backup model ready in the background, monitors rate-limit headers before quota runs out, and routes each request to the most suitable model (`code`, `vision`, `video`, or `general`).

**بالعربي:** إضافة ذكية لـ OpenCode تراقب حصة الاستخدام (Quota) لكل موديل، وتجهّز موديل بديل جاهز في الخلفية بحيث يتحول العمل إليه فوراً قبل أن يتوقف الوكيل أو تنفد الكوتا، مع اختيار الموديل الأنسب تلقائياً حسب نوع المهمة (برمجة، صور، فيديو، أو محادثة عامة).

---

## ✨ Features & Benefits

- **Never Stall Mid-Task:** Pre-verifies standby models and switches in a single instant hop when a provider approaches or hits its quota limit.
- **Proactive Quota Detection:** Inspects `x-ratelimit-remaining-*` response headers and triggers standby switching when remaining quota drops to `proactiveRemainingThreshold` (default: `1`).
- **Task-Aware Model Routing:** Automatically matches prompts to tagged models (`code`, `vision`, `video`, `general`).
- **Auto-Gated Providers:**
  - **NVIDIA Integrate:** Automatically enabled whenever `NVIDIA_API_KEY` (or a custom env var configured in `nvidiaApiKeyEnv`) exists in your environment — ignored cleanly when not set.
  - **Local Qwen (`http://127.0.0.1:8091/v1`):** Automatically enabled when its local `/health` endpoint responds.
  - **OpenKilo & OpenCode Free:** Ready out of the box.

---

## 📦 Requirements

- **OpenCode** installed (`~/.config/opencode`)
- **Node.js 20+**
- **Windows PowerShell** (for `install.ps1`, or copy `index.js` manually on macOS/Linux)

---

## 🚀 Installation

### Option 1: Automatic Installer (Windows)
```powershell
git clone https://github.com/YOUR_USERNAME/opencode-hot-standby.git
cd opencode-hot-standby
powershell -ExecutionPolicy Bypass -File .\install.ps1
```
Pass `-ForceConfig` if you want to overwrite an existing `~/.config/opencode/hot-standby.json`.

### Option 2: Manual Setup
1. Copy `index.js` and `package.json` to `~/.config/opencode/plugins/opencode-hot-standby/`.
2. Copy `hot-standby.example.json` to `~/.config/opencode/hot-standby.json`.
3. Add `"./plugins/opencode-hot-standby"` to the `"plugins"` array in `~/.config/opencode/opencode.json`.

---

## ⚙️ Configuration & Environment Variables

| Variable | Required | Purpose |
|---|---|---|
| `KILO_API_KEY` | Optional | Enables OpenKilo models |
| `NVIDIA_API_KEY` | Optional | Automatically enables NVIDIA Integrate models when present |

You can customize model tags, priority, `proactiveRemainingThreshold`, and `nvidiaApiKeyEnv` inside `~/.config/opencode/hot-standby.json`.

---

## 🧪 Testing

```powershell
npm run check
npm test
```

## 📄 License

MIT © 2026 — see [LICENSE](LICENSE).
