import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

const USER_HOME = homedir();
if (!process.env.HOME && USER_HOME) {
  process.env.HOME = USER_HOME;
}

function resolveEnvVar(name) {
  if (!name || !/^[A-Z0-9_]+$/i.test(name)) return "";
  if (process.env[name]) return process.env[name].trim();
  if (process.platform === "win32") {
    for (const root of ["HKCU\\Environment", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"]) {
      try {
        const out = execFileSync("reg.exe", ["query", root, "/v", name], {
          encoding: "utf8",
          windowsHide: true,
          timeout: 3000,
        });
        const match = out.match(/REG_(?:EXPAND_)?SZ\s+(.+)/i);
        if (match?.[1]?.trim()) {
          process.env[name] = match[1].trim();
          return process.env[name];
        }
      } catch {
        /* ignore missing key in registry hive */
      }
    }
  }
  return "";
}

resolveEnvVar("KILO_API_KEY");
resolveEnvVar("NVIDIA_API_KEY");

const NVIDIA_BASE_URL = "https://integrate.api.nvidia.com/v1";
const LOCAL_QWEN_HEALTH_URL = "http://127.0.0.1:8091/health";

function detectTaskFromPrompt(text) {
  if (!text || typeof text !== "string") return "general";
  const t = text.toLowerCase();
  if (/(فيديو|مقطع|mp4|mkv|mov|avi|webm|reel|youtube|video|clip|frame)/.test(t)) return "video";
  if (/(صورة|صور|لقطة|شاشة|png|jpg|jpeg|webp|screenshot|image|photo|ocr|vision)/.test(t)) return "vision";
  if (/(كود|برمجة|سكريبت|سكربت|دالة|خطأ|bug|fix|code|script|php|laravel|python|js|sql|css|html|api|git)/.test(t)) return "code";
  return "general";
}

function readRateLimitRemaining(headers) {
  if (!headers || typeof headers.get !== "function") return null;
  for (const h of ["x-ratelimit-remaining-requests", "x-ratelimit-remaining-tokens", "x-ratelimit-remaining"]) {
    const raw = headers.get(h);
    if (raw !== null && raw !== undefined && raw !== "") {
      const num = Number.parseFloat(String(raw));
      if (Number.isFinite(num)) return { header: h, remaining: num };
    }
  }
  return null;
}

const CONFIG_DIR = path.join(USER_HOME, ".config", "opencode");
const HOT_STANDBY_CONFIG_PATH = path.join(CONFIG_DIR, "hot-standby.json");
const OPENCODE_CONFIG_PATH = path.join(CONFIG_DIR, "opencode.json");
const STATUS_CACHE_DIR = path.join(USER_HOME, ".cache", "opencode");
const STATUS_FILE_PATH = path.join(STATUS_CACHE_DIR, "hot-standby-status.json");

const MAX_COOLDOWN_MS = 15 * 60 * 1000;

const RETRYABLE_ERROR_PATTERNS = [
  /\b429\b/i,
  /rate[\s_-]*limit/i,
  /too many requests/i,
  /quota/i,
  /usage[\s_-]*limit/i,
  /free[\s_-]*limit/i,
  /FreeUsageLimitError/i,
  /PROMOTION_MODEL_LIMIT_REACHED/i,
  /resource[\s_-]*exhausted/i,
  /try again later/i,
  /high concurrency/i,
  /overloaded/i,
  /endpoint is unavailable/i,
  /upstream request failed/i,
  /model.*unavailable/i,
  /service unavailable/i,
  /\b502\b|\b503\b|\b504\b/i,
];

// Provider-wide quota gates (verified empirically against live OpenCode & Kilo endpoints):
// - OpenCode's `Free usage limit reached` / `FreeUsageLimitError` applies across all `opencode/*-free` models.
// - Kilo's `PROMOTION_MODEL_LIMIT_REACHED` applies across all anonymous `openkilo/*` models.
const PROVIDER_WIDE_PATTERNS = [
  /FreeUsageLimitError/i,
  /provider\.free-limit/i,
  /Free usage limit reached/i,
  /PROMOTION_MODEL_LIMIT_REACHED/i,
  /Sign up for free to continue/i,
];

function modelKey(m) {
  if (!m) return "";
  const id = m.modelID ?? m.id ?? "";
  return `${m.providerID ?? ""}/${id}`;
}

function normalizeModelRef(m) {
  if (!m || typeof m !== "object") return null;
  const providerID = typeof m.providerID === "string" ? m.providerID.trim() : "";
  const modelID = typeof m.modelID === "string"
    ? m.modelID.trim()
    : typeof m.id === "string"
      ? m.id.trim()
      : "";
  if (!providerID || !modelID) return null;
  const tags = Array.isArray(m.tags) ? m.tags.map((x) => String(x).toLowerCase()) : [];
  return tags.length ? { providerID, modelID, tags } : { providerID, modelID };
}

function sameBaseModel(a, b) {
  const na = normalizeModelRef(a);
  const nb = normalizeModelRef(b);
  if (!na || !nb) return false;
  // Deliberately variant-agnostic ("high", "medium", "low", "default" all match!)
  return na.providerID === nb.providerID && na.modelID === nb.modelID;
}

function extractErrorText(err) {
  if (!err) return "";
  if (typeof err === "string") return err;
  const parts = [
    err.type,
    err.code,
    err.name,
    err.message,
    err.response?.body,
    err.cause?.message,
  ].filter((x) => typeof x === "string" && x.length > 0);
  return parts.join(" | ");
}

function isQuotaOrTransientError(err) {
  if (!err) return false;
  if (typeof err === "object") {
    const st = Number(err.status ?? err.statusCode ?? 0);
    if (st === 429 || st === 502 || st === 503 || st === 504) return true;
  }
  const text = extractErrorText(err);
  return RETRYABLE_ERROR_PATTERNS.some((re) => re.test(text));
}

function isProviderWideQuotaError(err) {
  const text = extractErrorText(err);
  return PROVIDER_WIDE_PATTERNS.some((re) => re.test(text));
}

function withTimeout(promise, ms) {
  let timer = null;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Probe timed out after ${ms}ms`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function expandConfigSecret(raw) {
  if (typeof raw !== "string" || !raw.trim()) return "anonymous";
  const envMatch = raw.trim().match(/^\{env:([A-Z0-9_]+)\}$/i);
  if (envMatch) {
    return resolveEnvVar(envMatch[1]) || "anonymous";
  }
  return raw.trim();
}

function readOpenKiloProviderSettings() {
  try {
    if (!existsSync(OPENCODE_CONFIG_PATH)) {
      return { baseURL: "https://api.kilo.ai/api/openrouter/", apiKey: resolveEnvVar("KILO_API_KEY") || "anonymous" };
    }
    const parsed = JSON.parse(readFileSync(OPENCODE_CONFIG_PATH, "utf8").replace(/^\uFEFF/, ""));
    const s = parsed?.providers?.openkilo?.settings ?? {};
    return {
      baseURL: typeof s.baseURL === "string" && s.baseURL ? s.baseURL : "https://api.kilo.ai/api/openrouter/",
      apiKey: expandConfigSecret(s.apiKey),
    };
  } catch {
    return { baseURL: "https://api.kilo.ai/api/openrouter/", apiKey: resolveEnvVar("KILO_API_KEY") || "anonymous" };
  }
}

/**
 * Process-wide singleton pool so multiple OpenCode workspace contexts share
 * ONE standby model, ONE background probe loop, and ONE unified cooldown ledger.
 */
function getSharedPool() {
  const GLOBAL_KEY = "__OPENCODE_HOT_STANDBY_SINGLETON_V6__";
  for (const oldKey of [
    "__OPENCODE_HOT_STANDBY_SINGLETON_V2__",
    "__OPENCODE_HOT_STANDBY_SINGLETON_V3__",
    "__OPENCODE_HOT_STANDBY_SINGLETON_V4__",
    "__OPENCODE_HOT_STANDBY_SINGLETON_V5__",
  ]) {
    if (globalThis[oldKey]?.refreshTimer) clearInterval(globalThis[oldKey].refreshTimer);
    delete globalThis[oldKey];
  }
  if (globalThis[GLOBAL_KEY]) {
    return globalThis[GLOBAL_KEY];
  }

  const state = {
    contexts: new Set(),
    configCache: { mtimeMs: -1, data: null },
    activeModel: null,          // { providerID, modelID }
    currentTask: "general",     // "code" | "vision" | "video" | "general"
    quotaInfo: new Map(),       // "provider/model" -> { header, remaining, checkedAt }
    standby: null,              // { providerID, modelID, verifiedAt, latencyMs, method }
    probingPromise: null,
    modelCooldowns: new Map(),     // "provider/model" -> { until, strikes, reason }
    providerCooldowns: new Map(),  // "provider" -> { until, strikes, reason }
    lastSwitch: null,
    ctxDiagnostics: null,
    refreshTimer: null,

    getConfig() {
      const defaults = {
        enabled: true,
        probeTimeoutMs: 7000,
        standbyTtlMs: 10 * 60 * 1000,
        switchDelayMs: 200,
        modelCooldownMs: 120 * 1000,
        providerCooldownMs: 5 * 60 * 1000,
        allExhaustedWaitMs: 30 * 1000,
        preferCrossProviderStandby: true,
        models: [],
      };
      try {
        if (!existsSync(HOT_STANDBY_CONFIG_PATH)) return defaults;
        const st = statSync(HOT_STANDBY_CONFIG_PATH);
        if (this.configCache.data && this.configCache.mtimeMs === st.mtimeMs) {
          return this.configCache.data;
        }
        const parsed = JSON.parse(readFileSync(HOT_STANDBY_CONFIG_PATH, "utf8").replace(/^\uFEFF/, ""));
        const models = Array.isArray(parsed.models)
          ? parsed.models.map(normalizeModelRef).filter(Boolean)
          : [];
        const merged = { ...defaults, ...parsed, models };
        this.configCache = { mtimeMs: st.mtimeMs, data: merged };
        return merged;
      } catch {
        return defaults;
      }
    },

    pruneExpiredCooldowns() {
      const now = Date.now();
      for (const [k, v] of this.modelCooldowns) {
        if (v.until <= now) this.modelCooldowns.delete(k);
      }
      for (const [k, v] of this.providerCooldowns) {
        if (v.until <= now) this.providerCooldowns.delete(k);
      }
    },

    isAvailable(candidate) {
      const ref = normalizeModelRef(candidate);
      if (!ref) return false;
      // Auto-gate NVIDIA until the configured env var name is present in environment / HKCU
      const nvEnv = this.getConfig().nvidiaApiKeyEnv || "NVIDIA_API_KEY";
      if (ref.providerID === "nvidia" && !resolveEnvVar(nvEnv)) return false;
      const now = Date.now();
      const provCd = this.providerCooldowns.get(ref.providerID);
      if (provCd && provCd.until > now) return false;
      const modCd = this.modelCooldowns.get(modelKey(ref));
      if (modCd && modCd.until > now) return false;
      return true;
    },

    isStandbyFresh(excludeModel) {
      if (!this.standby) return false;
      const cfg = this.getConfig();
      if (Date.now() - this.standby.verifiedAt > cfg.standbyTtlMs) return false;
      if (!this.isAvailable(this.standby)) return false;
      if (excludeModel && sameBaseModel(this.standby, excludeModel)) return false;
      return true;
    },

    recordFailure(failedModel, err) {
      const ref = normalizeModelRef(failedModel);
      if (!ref) return;
      const cfg = this.getConfig();
      const now = Date.now();
      const reason = extractErrorText(err).slice(0, 200) || "rate_limit_or_unavailable";

      if (isProviderWideQuotaError(err)) {
        const prev = this.providerCooldowns.get(ref.providerID);
        const strikes = (prev?.strikes ?? 0) + 1;
        const serverRetryMs = Number(err?.retryAfterMs ?? 0);
        const base = serverRetryMs > 0
          ? Math.min(serverRetryMs, MAX_COOLDOWN_MS)
          : Math.min(cfg.providerCooldownMs * 2 ** Math.min(strikes - 1, 3), MAX_COOLDOWN_MS);
        this.providerCooldowns.set(ref.providerID, {
          until: now + base,
          strikes,
          reason,
        });
      } else {
        const key = modelKey(ref);
        const prev = this.modelCooldowns.get(key);
        const strikes = (prev?.strikes ?? 0) + 1;
        const delay = Math.min(cfg.modelCooldownMs * 2 ** Math.min(strikes - 1, 3), MAX_COOLDOWN_MS);
        this.modelCooldowns.set(key, {
          until: now + delay,
          strikes,
          reason,
        });
      }

      if (this.standby && !this.isAvailable(this.standby)) {
        this.standby = null;
      }
      this.persistStatus();
    },

    recordSuccess(model) {
      const ref = normalizeModelRef(model);
      if (!ref) return;
      this.modelCooldowns.delete(modelKey(ref));
      this.providerCooldowns.delete(ref.providerID);
    },

    getHostGenerateFn() {
      for (const ctx of this.contexts) {
        if (typeof ctx?.experimental?.generate?.text === "function") {
          return ctx.experimental.generate.text.bind(ctx.experimental.generate);
        }
        if (typeof ctx?.generate?.text === "function") {
          return ctx.generate.text.bind(ctx.generate);
        }
      }
      return null;
    },

    async probeCandidate(candidate) {
      const cfg = this.getConfig();
      const start = Date.now();

      // 0. Local Qwen2.5-VL-3B health probe (auto-skip when llama-server isn't running)
      if (candidate.providerID === "local-qwen") {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), Math.min(2000, cfg.probeTimeoutMs));
        timer.unref?.();
        try {
          const res = await fetch(LOCAL_QWEN_HEALTH_URL, { signal: controller.signal });
          if (!res.ok) return null;
          const latencyMs = Date.now() - start;
          this.recordSuccess(candidate);
          return {
            providerID: candidate.providerID,
            modelID: candidate.modelID,
            verifiedAt: Date.now(),
            latencyMs,
            method: "local-qwen-health",
          };
        } catch {
          return null;
        } finally {
          clearTimeout(timer);
        }
      }

      // 1. Direct lightweight 1-token HTTP probe for openkilo & nvidia (zero ambiguity on 429 & quota headers)
      if (candidate.providerID === "openkilo" || candidate.providerID === "nvidia") {
        const isNvidia = candidate.providerID === "nvidia";
        const nvEnv = cfg.nvidiaApiKeyEnv || "NVIDIA_API_KEY";
        const { baseURL, apiKey } = isNvidia
          ? { baseURL: NVIDIA_BASE_URL, apiKey: resolveEnvVar(nvEnv) }
          : readOpenKiloProviderSettings();
        if (isNvidia && !apiKey) return null;
        const url = baseURL.replace(/\/+$/, "") + "/chat/completions";
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), cfg.probeTimeoutMs);
        timer.unref?.();
        try {
          const res = await fetch(url, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              model: candidate.modelID,
              messages: [{ role: "user", content: "1" }],
              max_tokens: 1,
            }),
            signal: controller.signal,
          });
          const rl = readRateLimitRemaining(res.headers);
          if (rl) {
            this.quotaInfo.set(modelKey(candidate), { ...rl, checkedAt: Date.now() });
          }
          if (!res.ok) {
            const body = await res.text().catch(() => "");
            const err = { status: res.status, message: `HTTP ${res.status}`, response: { body } };
            this.recordFailure(candidate, err);
            return null;
          }
          await res.json().catch(() => null);
          const threshold = Number(cfg.proactiveRemainingThreshold ?? 1);
          if (rl && rl.remaining <= threshold) {
            // Proactively skip nearly exhausted model BEFORE it hits 429!
            this.recordFailure(candidate, { message: `proactive quota low: ${rl.header}=${rl.remaining}` });
            return null;
          }
          const latencyMs = Date.now() - start;
          this.recordSuccess(candidate);
          return {
            providerID: candidate.providerID,
            modelID: candidate.modelID,
            verifiedAt: Date.now(),
            latencyMs,
            method: isNvidia ? "nvidia-http-1tok" : "kilo-http-1tok",
          };
        } catch (err) {
          this.recordFailure(candidate, err);
          return null;
        } finally {
          clearTimeout(timer);
        }
      }

      // 2. Host model generation API for OpenCode built-in & other authenticated providers
      const generate = this.getHostGenerateFn();
      if (generate) {
        try {
          await withTimeout(
            generate({
              prompt: "1",
              model: { providerID: candidate.providerID, id: candidate.modelID },
            }),
            cfg.probeTimeoutMs,
          );
          const latencyMs = Date.now() - start;
          this.recordSuccess(candidate);
          return {
            providerID: candidate.providerID,
            modelID: candidate.modelID,
            verifiedAt: Date.now(),
            latencyMs,
            method: "host-generate-1tok",
          };
        } catch (err) {
          this.recordFailure(candidate, err);
          return null;
        }
      }

      // 3. Fallback when host generate API is not exposed for a built-in provider:
      // select candidate by clean cooldown state so it remains immediately usable as standby.
      return {
        providerID: candidate.providerID,
        modelID: candidate.modelID,
        verifiedAt: Date.now(),
        latencyMs: 0,
        method: "cooldown-clean-ready",
      };
    },

    orderedCandidatesForStandby(activeRef, task) {
      const cfg = this.getConfig();
      const targetTask = task || this.currentTask || "general";
      this.pruneExpiredCooldowns();
      const pool = cfg.models.filter(
        (m) => !sameBaseModel(m, activeRef) && this.isAvailable(m),
      );
      const matchesTask = (m) => Array.isArray(m.tags) && m.tags.includes(targetTask);
      const preferred = pool.filter(matchesTask);
      const fallback = pool.filter((m) => !matchesTask(m));
      const orderByCrossProvider = (list) => {
        if (!cfg.preferCrossProviderStandby || !activeRef) return list;
        return [
          ...list.filter((m) => m.providerID !== activeRef.providerID),
          ...list.filter((m) => m.providerID === activeRef.providerID),
        ];
      };
      // Context-matched models first, then ANY uncooled model with quota!
      return [...orderByCrossProvider(preferred), ...orderByCrossProvider(fallback)];
    },

    ensureStandby(currentActive) {
      const cfg = this.getConfig();
      if (!cfg.enabled) return Promise.resolve(null);
      const activeRef = normalizeModelRef(currentActive) ?? this.activeModel;
      if (activeRef) this.activeModel = activeRef;

      if (this.isStandbyFresh(activeRef)) {
        return Promise.resolve(this.standby);
      }
      if (this.probingPromise) {
        return this.probingPromise;
      }

      this.probingPromise = (async () => {
        try {
          const candidates = this.orderedCandidatesForStandby(this.activeModel);
          for (const candidate of candidates) {
            // Re-check availability in case a parallel provider-wide cooldown just tripped
            if (!this.isAvailable(candidate)) continue;
            if (sameBaseModel(candidate, this.activeModel)) continue;
            const verified = await this.probeCandidate(candidate);
            if (verified) {
              this.standby = verified;
              this.persistStatus();
              return verified;
            }
          }
          this.persistStatus();
          return null;
        } finally {
          this.probingPromise = null;
        }
      })();

      return this.probingPromise;
    },

    consumeStandbyOrBestAvailable(failedRef) {
      this.pruneExpiredCooldowns();
      // 1. Instant Zero-Search Hit: use the pre-warmed Hot-Standby model!
      if (this.isStandbyFresh(failedRef)) {
        const ready = this.standby;
        this.standby = null;
        return { target: { providerID: ready.providerID, modelID: ready.modelID }, source: "hot-standby" };
      }

      // 2. Fallback: pick first uncooled candidate immediately (skipping cooled providers/models)
      const cfg = this.getConfig();
      const candidates = this.orderedCandidatesForStandby(failedRef);
      if (candidates.length > 0) {
        return { target: candidates[0], source: "uncooled-pool" };
      }

      // 3. If every provider is temporarily cooled down, pick the one whose cooldown expires soonest
      let earliest = null;
      let earliestUntil = Infinity;
      for (const m of cfg.models) {
        if (sameBaseModel(m, failedRef)) continue;
        const pUntil = this.providerCooldowns.get(m.providerID)?.until ?? 0;
        const mUntil = this.modelCooldowns.get(modelKey(m))?.until ?? 0;
        const until = Math.max(pUntil, mUntil);
        if (until < earliestUntil) {
          earliestUntil = until;
          earliest = m;
        }
      }
      return earliest ? { target: earliest, source: "earliest-cooldown" } : { target: null, source: "none" };
    },

    persistStatus() {
      try {
        this.pruneExpiredCooldowns();
        mkdirSync(STATUS_CACHE_DIR, { recursive: true });
        const now = Date.now();
        const providerCooldowns = {};
        for (const [k, v] of this.providerCooldowns) {
          providerCooldowns[k] = {
            remainingSec: Math.max(0, Math.round((v.until - now) / 1000)),
            strikes: v.strikes,
            reason: v.reason,
          };
        }
        const modelCooldowns = {};
        for (const [k, v] of this.modelCooldowns) {
          modelCooldowns[k] = {
            remainingSec: Math.max(0, Math.round((v.until - now) / 1000)),
            strikes: v.strikes,
            reason: v.reason,
          };
        }
        const payload = {
          updatedAt: new Date(now).toISOString(),
          currentTask: this.currentTask || "general",
          nvidiaKeyEnv: this.getConfig().nvidiaApiKeyEnv || "NVIDIA_API_KEY",
          nvidiaKeyPresent: Boolean(resolveEnvVar(this.getConfig().nvidiaApiKeyEnv || "NVIDIA_API_KEY")),
          activeModel: this.activeModel ? modelKey(this.activeModel) : null,
          hotStandby: this.standby
            ? {
                model: modelKey(this.standby),
                latencyMs: this.standby.latencyMs,
                method: this.standby.method,
                verifiedAgoSec: Math.max(0, Math.round((now - this.standby.verifiedAt) / 1000)),
              }
            : null,
          lastSwitch: this.lastSwitch,
          providerCooldowns,
          modelCooldowns,
        };
        writeFileSync(STATUS_FILE_PATH, JSON.stringify(payload, null, 2), "utf8");
      } catch {
        /* never fail session execution on status file write */
      }
    },

    startBackgroundMaintenance() {
      if (this.refreshTimer) return;
      this.refreshTimer = setInterval(() => {
        if (this.contexts.size === 0) return;
        if (!this.isStandbyFresh(this.activeModel)) {
          void this.ensureStandby(this.activeModel);
        }
      }, 60 * 1000);
      this.refreshTimer.unref?.();
    },

    stopIfEmpty() {
      if (this.contexts.size === 0 && this.refreshTimer) {
        clearInterval(this.refreshTimer);
        this.refreshTimer = null;
      }
    },
  };

  globalThis[GLOBAL_KEY] = state;
  return state;
}

async function getSessionModel(ctx, sessionID) {
  try {
    if (typeof ctx?.session?.get !== "function") return null;
    const session = await ctx.session.get({ sessionID });
    return normalizeModelRef(session?.model);
  } catch {
    return null;
  }
}

async function applySessionSwitch(ctx, sessionID, target) {
  if (!target || typeof ctx?.session?.switchModel !== "function") return false;
  try {
    await ctx.session.switchModel({
      sessionID,
      model: { providerID: target.providerID, id: target.modelID },
    });
    return true;
  } catch {
    return false;
  }
}

export default {
  id: "opencode-hot-standby",

  async setup(ctx) {
    const pool = getSharedPool();
    pool.contexts.add(ctx);

    if (!pool.ctxDiagnostics && ctx) {
      pool.ctxDiagnostics = {
        topKeys: Object.keys(ctx),
        hasHostGenerate: Boolean(
          typeof ctx?.experimental?.generate?.text === "function" ||
            typeof ctx?.generate?.text === "function",
        ),
        sessionKeys: ctx.session ? Object.keys(ctx.session) : [],
      };
    }

    const cfg = pool.getConfig();
    if (!cfg.enabled) {
      return () => {
        pool.contexts.delete(ctx);
        pool.stopIfEmpty();
      };
    }

    // Immediately warm up the initial Hot-Standby model in the background on startup!
    pool.startBackgroundMaintenance();
    void pool.ensureStandby(pool.activeModel);

    const resumeTimers = new Map();
    const cancelResume = (sessionID) => {
      const prev = resumeTimers.get(sessionID);
      if (prev) {
        clearTimeout(prev);
        resumeTimers.delete(sessionID);
      }
    };

    const scheduleResume = (sessionID, delayMs) => {
      cancelResume(sessionID);
      const timer = setTimeout(() => {
        resumeTimers.delete(sessionID);
        if (typeof ctx?.session?.prompt === "function") {
          void ctx.session.prompt({ sessionID, text: "", resume: true }).catch(() => {});
        }
      }, delayMs);
      timer.unref?.();
      resumeTimers.set(sessionID, timer);
    };

    const handleQuotaFailover = async (sessionID, failedModelInput, error) => {
      const liveCfg = pool.getConfig();
      const failedRef = normalizeModelRef(failedModelInput) ?? (await getSessionModel(ctx, sessionID));
      if (failedRef) {
        pool.recordFailure(failedRef, error);
      }

      // Try switching to the pre-verified Hot-Standby (or next clean candidate if switchModel rejects)
      let switchedTo = null;
      let switchSource = "none";
      for (let attempt = 0; attempt < 4; attempt++) {
        const { target, source } = pool.consumeStandbyOrBestAvailable(failedRef);
        if (!target) break;
        const ok = await applySessionSwitch(ctx, sessionID, target);
        if (ok) {
          switchedTo = target;
          switchSource = source;
          break;
        }
        // Model ID rejected by session switcher: cool it down and pick next immediately
        pool.recordFailure(target, { message: "switchModel rejected candidate" });
      }

      if (switchedTo) {
        pool.activeModel = switchedTo;
        pool.lastSwitch = {
          at: new Date().toISOString(),
          sessionID,
          from: failedRef ? modelKey(failedRef) : "unknown",
          to: modelKey(switchedTo),
          source: switchSource,
        };
        pool.persistStatus();

        // Immediately scout & prepare the NEXT Hot-Standby model in the background!
        void pool.ensureStandby(switchedTo);

        const isStillUncooled = pool.isAvailable(switchedTo);
        return {
          switched: true,
          delayMs: isStillUncooled ? liveCfg.switchDelayMs : liveCfg.allExhaustedWaitMs,
        };
      }

      return { switched: false, delayMs: liveCfg.allExhaustedWaitMs };
    };

    // 1. Pre-flight prompt hook:
    //    - Never force-revert onto an exhausted model!
    //    - If the session's current model is ALREADY known to be on cooldown (e.g. a new subagent
    //      defaulting to an exhausted provider), jump straight to Hot-Standby BEFORE hitting 429!
    let promptReg = null;
    if (typeof ctx?.session?.hook === "function") {
      promptReg = await ctx.session.hook("prompt", async (event) => {
        if (!event?.prompt?.text || event.prompt.text.trim().length === 0) return;
        cancelResume(event.sessionID);
        pool.currentTask = detectTaskFromPrompt(event.prompt.text);

        const current = await getSessionModel(ctx, event.sessionID);
        if (current) {
          if (!pool.isAvailable(current)) {
            const { target, source } = pool.consumeStandbyOrBestAvailable(current);
            if (target && (await applySessionSwitch(ctx, event.sessionID, target))) {
              pool.activeModel = target;
              pool.lastSwitch = {
                at: new Date().toISOString(),
                sessionID: event.sessionID,
                from: modelKey(current),
                to: modelKey(target),
                source: `preflight-${source}`,
              };
              pool.persistStatus();
              void pool.ensureStandby(target);
              return;
            }
          } else {
            pool.activeModel = current;
          }
        }
        // Keep Hot-Standby warm in the background while the user works
        void pool.ensureStandby(pool.activeModel);
      });
    }

    // 2. Instant retry hook: 1-hop jump to Hot-Standby in ~200ms with zero sequential searching
    let retryReg = null;
    if (typeof ctx?.session?.hook === "function") {
      retryReg = await ctx.session.hook("retry", async (event) => {
        if (!isQuotaOrTransientError(event?.error)) return;
        cancelResume(event.sessionID);
        const { delayMs } = await handleQuotaFailover(event.sessionID, event.model, event.error);
        event.decision = { retry: true, delay: delayMs };
      });
    }

    // 3. Turn-failure safety net (even if OpenCode skipped internal retries or hit retry ceiling)
    const abort = new AbortController();
    const watchEvents = async (events) => {
      while (!abort.signal.aborted) {
        try {
          for await (const ev of events.subscribe({ signal: abort.signal })) {
            const sessionID = ev?.data?.sessionID;
            if (typeof sessionID !== "string") continue;
            if (ev.type === "session.deleted") {
              cancelResume(sessionID);
              continue;
            }
            if (ev.type === "session.execution.failed" && isQuotaOrTransientError(ev?.data?.error)) {
              const { delayMs } = await handleQuotaFailover(sessionID, null, ev.data.error);
              scheduleResume(sessionID, delayMs);
            }
          }
        } catch {
          /* reconnect event stream if interrupted */
        }
        if (!abort.signal.aborted) {
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    };
    if (ctx?.event?.subscribe) {
      void watchEvents(ctx.event);
    }

    // 4. Register `hot_standby_status` inspection tool for transparency inside OpenCode
    if (ctx?.tool?.transform) {
      try {
        await ctx.tool.transform((editor) => {
          editor.add({
            name: "hot_standby_status",
            description:
              "Show the current Active model, pre-verified Hot-Standby model, probe latency, last switch, and active quota cooldowns.",
            input: {
              type: "object",
              properties: {
                reprobe: {
                  type: "boolean",
                  description: "Force a fresh background standby check right now",
                },
              },
              additionalProperties: false,
            },
            execute: async (input) => {
              if (input?.reprobe) {
                pool.standby = null;
                await pool.ensureStandby(pool.activeModel);
              } else if (!pool.isStandbyFresh(pool.activeModel)) {
                await pool.ensureStandby(pool.activeModel);
              }
              pool.persistStatus();
              const text = existsSync(STATUS_FILE_PATH)
                ? readFileSync(STATUS_FILE_PATH, "utf8")
                : JSON.stringify({ activeModel: pool.activeModel, hotStandby: pool.standby }, null, 2);
              return { content: text };
            },
          });
        });
      } catch {
        /* ignore if tool editor is restricted */
      }
    }

    return async () => {
      abort.abort();
      pool.contexts.delete(ctx);
      pool.stopIfEmpty();
      if (promptReg?.dispose) await promptReg.dispose();
      if (retryReg?.dispose) await retryReg.dispose();
      for (const t of resumeTimers.values()) clearTimeout(t);
      resumeTimers.clear();
    };
  },
};
