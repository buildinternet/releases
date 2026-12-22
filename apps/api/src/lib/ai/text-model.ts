/**
 * Pick the `TextModel` for the secondary cheap-call AI lanes (marketing
 * classifier and live release summarizer) at call time.
 *
 * A single `openrouter-enabled` Flagship switch governs all these lanes. When it
 * is ON *and* an `OPENROUTER_API_KEY` + that lane's model id are configured, route
 * to OpenRouter (called directly — not fronted by the CF AI Gateway; see
 * docs/architecture/ai-gateway.md); otherwise fall back to the lane's Anthropic
 * Haiku model through the existing gateway path. Per-lane control is the model
 * var: an empty model id keeps that lane on Anthropic regardless. Returns `null`
 * only when no provider is usable (no Anthropic key) so the caller can fail open
 * by skipping.
 *
 * Fail-open is layered: a missing/empty OpenRouter secret or model var quietly
 * falls through to Anthropic here; a runtime OpenRouter throw is caught by the
 * caller's per-item try/catch (poll-fetch), which inserts the item visibly.
 */
import { aisdkTextModel } from "@releases/ai-internal/aisdk-text-model";
import { aisdkDecisionModel } from "@releases/ai-internal/aisdk-decision-model";
import { decisionDiagnostics } from "@releases/ai-internal/decision-model";
import { MARKETING_DECISION_MODEL } from "@releases/core-internal/ai-lane-models";
import {
  withUsageLogging,
  type TextModel,
  type TextModelUsage,
} from "@releases/ai-internal/text-model";
import type { OverviewCallUsage } from "@releases/ai-internal/overview-content";
import {
  buildLaneAnthropicModel,
  buildLaneOpenRouterModel,
  buildLaneOpenRouterDecisionModel,
} from "@releases/adapters/lane-model";
import type { LanguageModel } from "ai";
import type {
  OpenRouterProviderPrefs,
  OpenRouterReasoning,
} from "@releases/ai-internal/openrouter-client";
import { type MarketingModel } from "@releases/ai-internal/marketing-classifier";
import { resolveModel } from "@releases/lib/resolve-model";
import { flag, FLAGS, type FlagshipBinding } from "@releases/lib/flags";
import { logEvent } from "@releases/lib/log-event";
import { estimateCost } from "@releases/lib/anthropic-pricing";
import { getSecret, type SecretBinding } from "@releases/lib/secrets";
import { ensureAgentTracing } from "./agent-tracing.js";
import { getAnthropicKey, resolveGatewayOpts, type AnthropicEnv } from "./anthropic.js";
import { effectiveLaneModel } from "./ai-lane-models.js";
import type { AiLane } from "@releases/core-internal/ai-lane-models";

export interface TextModelEnv extends AnthropicEnv {
  /** "production" | "staging" — tags OpenRouter Broadcast traces by environment. */
  ENVIRONMENT?: string;
  FLAGS?: FlagshipBinding;
  /** Flagship fallback for `agent-trace-payloads-enabled` (message/tool payload recording). */
  AGENT_TRACE_PAYLOADS_ENABLED?: string;
  OPENROUTER_API_KEY?: SecretBinding;
  OPENROUTER_BASE_URL?: string;
  /** Optional; when set, operator overlays from site_settings win over wrangler vars. */
  DB?: D1Database;
  MARKETING_CLASSIFIER_MODEL?: string;
  /** OpenRouter model for the summarization lanes (release summaries AND collection
   *  daily summaries — both are "summarize this content cheaply"); empty → stay on
   *  Anthropic Haiku. Read by `resolveSummarizeModel` + `resolveCollectionSummaryModel`. */
  SUMMARIZE_MODEL?: string;
  /** OpenRouter model for the feed-enrichment single-article extractor; empty →
   *  the lane stays on Anthropic Haiku. Read by `resolveArticleExtractModel`. */
  FEED_ENRICH_MODEL?: string;
  /** OpenRouter model for the large-body extraction tool-loop (issue #1536); empty
   *  → extraction stays on Anthropic AI SDK. Read by `resolveExtractAiSdkModel`. */
  EXTRACT_MODEL?: string;
  /** Single switch for the secondary AI lanes. Flagship-driven; var optional. */
  OPENROUTER_ENABLED?: string;
}

/**
 * Single, stable OpenRouter app name across every lane. App *identity* (rankings,
 * the app page) is keyed on `HTTP-Referer`, and the title is display-only — so a
 * lane-varying title would just flap the app's shown name without segmenting
 * anything. Per-lane breakdown lives in the Broadcast `generation_name` tag.
 */
const APP_TITLE = "Releases";

/**
 * Reasoning control for the summarize lanes (release + collection daily). These
 * lanes cap output at a few hundred tokens, so a reasoning model would spend the
 * whole budget thinking and return empty content (#1633). Disable reasoning
 * unconditionally — inert on non-reasoning models like gemini-flash-lite, correct
 * on DeepSeek V4. OpenRouter-only. The Anthropic Haiku 5.5 fallback thinks by
 * default; `aisdkTextModel` sends `thinking: { type: "disabled" }` so the small
 * output cap is not spent on reasoning.
 */
const SUMMARIZE_REASONING: OpenRouterReasoning = { enabled: false };

/**
 * Provider-routing preference for summarize lanes whose resolved model has no
 * entry in `openRouterProviderRouting`. The DeepSeek Flash Latest alias replaces
 * this object with its own routing; an overlaid id keeps this ignore list.
 * - `gmicloud`: latency outlier (#1633).
 * - `open-inference`: ~5 tokens/s vs. 29-120 for the rest, so a ~1.5K-token
 *   weekly digest takes ~300s. It is also the cheapest listing, so OpenRouter's
 *   price-weighted default routes to it often (2 of 10 digest calls in a
 *   2026-09-23 sample).
 * - `dekallm`: lowest uptime of the listed providers (~86%).
 * This composes with (does not replace) any account-level "Ignored Providers"
 * set in the OpenRouter dashboard — the union is excluded — so the exclusion can
 * also be managed dashboard-side without removing this line.
 */
const SUMMARIZE_PROVIDER: OpenRouterProviderPrefs = {
  ignore: ["gmicloud", "open-inference", "dekallm"],
};

/**
 * Per-call timeout for the weekly-digest lane. The transport otherwise waits
 * as long as the provider takes, and one stalled call held a whole backfill
 * request for 20+ minutes. A healthy provider returns a digest in 5-35s; a
 * timed-out attempt counts as a failed attempt and gets the lane's one retry.
 */
const WEEKLY_DIGEST_TIMEOUT_MS = 120_000;

/** Anthropic reports no cost; derive a list-price estimate. OpenRouter reports its own via usage.costUsd. */
function laneCost(provider: string, model: string, usage: TextModelUsage): number | undefined {
  if (provider !== "anthropic") return undefined;
  return estimateCost(
    {
      inputTokens: usage.input,
      outputTokens: usage.output,
      cacheWriteTokens: usage.cacheCreate,
      cacheReadTokens: usage.cacheRead,
    },
    model,
  )?.totalUsd;
}

/** Wrap a resolved model so each call emits an `ai_usage` event into the worker log stream. */
function withLaneUsageLogging(model: TextModel, lane: string, env: TextModelEnv): TextModel {
  return withUsageLogging(model, {
    lane,
    environment: env.ENVIRONMENT,
    deriveCost: laneCost,
    sink: (r) => logEvent("info", { component: "ai", event: "ai_usage", ...r }),
  });
}

/**
 * Shared resolver for the secondary cheap-call lanes. A single Flagship switch
 * (`openrouter-enabled`) picks the provider; `orModel` is the lane's OpenRouter
 * model id (empty → stay on Anthropic); `anthropicModel` is the Haiku fallback.
 * `generationName` tags the request for Broadcast trace grouping (inert until
 * Broadcast is configured) and is the axis that breaks usage/cost out per lane.
 */
async function resolveTextModel(
  env: TextModelEnv,
  opts: {
    lane: AiLane;
    orModel: string | undefined;
    anthropicModel: string;
    generationName: string;
    /** OpenRouter reasoning control for this lane (OpenRouter path only). */
    reasoning?: OpenRouterReasoning;
    /** OpenRouter provider-routing preferences for this lane (OpenRouter path only). */
    provider?: OpenRouterProviderPrefs;
    /**
     * Per-lane OpenRouter request timeout (ms). Omit to keep the transport
     * default (30s). Bumped only for lanes whose generation is genuinely larger
     * than a one-shot summary (e.g. org overviews read many release bodies).
     */
    timeoutMs?: number;
  },
  skipOpenRouter = false,
): Promise<TextModel | null> {
  // Register Cloudflare Agents AI-SDK telemetry (payload flag re-read each call).
  const [, useOpenRouter] = await Promise.all([
    ensureAgentTracing(env),
    !skipOpenRouter && flag(env.FLAGS, env.OPENROUTER_ENABLED, FLAGS.openrouterEnabled),
  ]);

  if (useOpenRouter) {
    const [orKey, laneModel] = await Promise.all([
      getSecret(env.OPENROUTER_API_KEY).catch(() => null),
      effectiveLaneModel(env, opts.lane),
    ]);
    const model = laneModel ?? opts.orModel?.trim();
    if (orKey && model) {
      const baseURL = env.OPENROUTER_BASE_URL?.trim();
      return withLaneUsageLogging(
        aisdkTextModel(
          buildLaneOpenRouterModel({
            apiKey: orKey,
            model,
            ...(baseURL ? { baseURL } : {}),
            ...(opts.reasoning ? { reasoning: opts.reasoning } : {}),
            ...(opts.provider ? { providerPrefs: opts.provider as Record<string, unknown> } : {}),
            referer: "https://releases.sh",
            title: APP_TITLE,
            sessionId: opts.generationName,
            trace: {
              generationName: opts.generationName,
              ...(env.ENVIRONMENT ? { environment: env.ENVIRONMENT } : {}),
            },
          }),
          `openrouter:${model}`,
          {
            functionId: opts.generationName,
            ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
          },
        ),
        opts.generationName,
        env,
      );
    }
    if (model && !orKey) {
      // Lane is configured (model var set) but OPENROUTER_API_KEY didn't resolve —
      // warn so this silent fail-open to Anthropic is diagnosable, mirroring
      // resolveExtractAiSdkModel's `openrouter-misconfigured`. An EMPTY model var
      // is the intentional per-lane off switch and stays quiet (falls through
      // without a warn). This is the only signal a misconfigured api-worker lane
      // leaves — the marketing/summarize path otherwise swallows the failure.
      logEvent("warn", {
        component: "text-model",
        event: "openrouter-misconfigured",
        lane: opts.generationName,
        reason: "OPENROUTER_API_KEY unresolved",
      });
    }
    // key/model not usable → fall through to Anthropic (fail open)
  }

  // Key + gateway opts are independent secret/var reads — resolve concurrently.
  const [apiKey, gatewayOpts] = await Promise.all([getAnthropicKey(env), resolveGatewayOpts(env)]);
  if (!apiKey) return null;
  return withLaneUsageLogging(
    aisdkTextModel(
      buildLaneAnthropicModel({
        apiKey,
        model: opts.anthropicModel,
        ...(gatewayOpts.baseURL ? { baseURL: gatewayOpts.baseURL } : {}),
        ...(gatewayOpts.gatewayToken ? { gatewayToken: gatewayOpts.gatewayToken } : {}),
      }),
      `anthropic:${opts.anthropicModel}`,
      {
        functionId: opts.generationName,
        ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      },
    ),
    opts.generationName,
    env,
  );
}

export async function resolveMarketingModel(env: TextModelEnv): Promise<MarketingModel | null> {
  const enabled = await flag(env.FLAGS, env.OPENROUTER_ENABLED, FLAGS.openrouterEnabled);
  const selected = enabled ? await effectiveLaneModel(env, "marketing") : undefined;
  if (selected === MARKETING_DECISION_MODEL) {
    const key = await getSecret(env.OPENROUTER_API_KEY).catch(() => null);
    if (key) {
      try {
        const decision = aisdkDecisionModel(
          buildLaneOpenRouterDecisionModel({
            apiKey: key,
            model: selected,
            baseURL: env.OPENROUTER_BASE_URL?.trim() || undefined,
            referer: "https://releases.sh",
            title: APP_TITLE,
            sessionId: "marketing-classifier",
            trace: { generationName: "marketing-classifier", environment: env.ENVIRONMENT },
          }),
          `openrouter:${selected}`,
        );
        return {
          id: decision.id,
          async decide(request) {
            const result = await decision.decide(request);
            logEvent("info", {
              component: "ai",
              event: "ai_usage",
              provider: "openrouter",
              model: selected,
              lane: "marketing-classifier",
              environment: env.ENVIRONMENT,
              input: result.usage.inputTokens ?? 0,
              output: result.usage.outputTokens ?? 0,
              cacheCreate: 0,
              cacheRead: 0,
              promptTokens: result.usage.inputTokens ?? 0,
              cacheHitRate: 0,
              costUsd: result.usage.costUsd,
              decision: decisionDiagnostics(result),
            });
            return result;
          },
        };
      } catch (err) {
        logEvent("warn", {
          component: "text-model",
          event: "openrouter-misconfigured",
          lane: "marketing-classifier",
          err,
        });
      }
    } else {
      logEvent("warn", {
        component: "text-model",
        event: "openrouter-misconfigured",
        lane: "marketing-classifier",
        reason: "OPENROUTER_API_KEY unresolved",
      });
    }
  }
  return resolveTextModel(
    env,
    {
      lane: "marketing",
      orModel: env.MARKETING_CLASSIFIER_MODEL,
      anthropicModel: resolveModel("marketing"),
      generationName: "marketing-classifier",
    },
    !enabled || selected === MARKETING_DECISION_MODEL,
  );
}

export function resolveSummarizeModel(env: TextModelEnv): Promise<TextModel | null> {
  return resolveTextModel(env, {
    lane: "summarize",
    orModel: env.SUMMARIZE_MODEL,
    anthropicModel: resolveModel("summarize"),
    generationName: "summarize-release",
    reasoning: SUMMARIZE_REASONING,
    provider: SUMMARIZE_PROVIDER,
  });
}

export function resolveArticleExtractModel(env: TextModelEnv): Promise<TextModel | null> {
  return resolveTextModel(env, {
    lane: "feed-enrich",
    orModel: env.FEED_ENRICH_MODEL,
    anthropicModel: resolveModel("articleExtract"),
    generationName: "feed-enrich",
  });
}

// Reuses the shared SUMMARIZE_MODEL lane var (and its Anthropic Haiku fallback) —
// a collection daily summary is the same "summarize content cheaply" task as a
// release summary, so it rides the same model config rather than defining its own.
// Only the generationName differs, to keep the two lanes separable in usage/cost.
export function resolveCollectionSummaryModel(env: TextModelEnv): Promise<TextModel | null> {
  return resolveTextModel(env, {
    lane: "summarize",
    orModel: env.SUMMARIZE_MODEL,
    anthropicModel: resolveModel("summarize"),
    generationName: "collection-daily-summary",
    reasoning: SUMMARIZE_REASONING,
    provider: SUMMARIZE_PROVIDER,
  });
}

// Same SUMMARIZE_MODEL lane as the daily summary above — a weekly digest is a
// longer-form version of the same "summarize collection activity cheaply"
// task, not a new task family (no new model env var). Only generationName
// differs, so weekly-digest spend/latency stays separable from daily-summary
// spend in usage logs.
export function resolveCollectionWeeklyDigestModel(env: TextModelEnv): Promise<TextModel | null> {
  return resolveTextModel(env, {
    lane: "summarize",
    orModel: env.SUMMARIZE_MODEL,
    anthropicModel: resolveModel("summarize"),
    generationName: "collection-weekly-digest",
    reasoning: SUMMARIZE_REASONING,
    provider: SUMMARIZE_PROVIDER,
    timeoutMs: WEEKLY_DIGEST_TIMEOUT_MS,
  });
}

/**
 * Org-overview generation lane. UNLIKE the other secondary lanes, this one runs
 * through the AI SDK structured-output path (`generateText` + `Output.object`) so
 * citations come back as a typed field, never a fenced JSON block scraped out of
 * the body (#1928). It therefore returns a `LanguageModel` (not a `TextModel`) and
 * cannot share `resolveTextModel`, but it reuses the SAME config: the
 * `openrouter-enabled` flag, `SUMMARIZE_MODEL` (same task family — no per-feature
 * var), the gmicloud provider-exclusion, and the Anthropic Haiku fail-open.
 *
 * Unlike the one-shot summary lanes, an overview reads many release bodies and
 * emits a longer completion, so a 30s ceiling sits right on the edge of the normal
 * latency band (issue #1793); give it a wider timeout, applied per model call in
 * `generateOverview`. The per-org retry in the regen loop covers the rarer stall.
 *
 * Reasoning is disabled on the OpenRouter path, like the summarize lanes: with it
 * on, DeepSeek spent 4-5K tokens thinking before any text and every Datadog call
 * hit the timeout (2026-11-03). 90s gives a normal 1-2K-token completion ample room.
 */
const OVERVIEW_TIMEOUT_MS = 90_000;
const OVERVIEW_LANE = "org-overview";

export interface ResolvedOverviewModel {
  model: LanguageModel;
  /** Per model-call usage logger — emits an `ai_usage` event, matching `withLaneUsageLogging`. */
  onUsage: (usage: OverviewCallUsage) => void;
  /** Per-call timeout (ms) the caller passes to `generateOverview`. */
  timeoutMs: number;
}

/** Build the overview lane's `ai_usage` sink, normalizing tokens/cost the same way `withLaneUsageLogging` does. */
function overviewUsageSink(
  provider: string,
  model: string,
  env: TextModelEnv,
): (usage: OverviewCallUsage) => void {
  return (u) => {
    // Mirror `cacheMetrics`: OpenRouter's input already includes cached tokens;
    // Anthropic reports them separately, so add them back for a comparable total.
    const promptTokens =
      provider === "openrouter"
        ? u.inputTokens
        : u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens;
    const cacheHitRate =
      promptTokens > 0 ? Math.min(1, Math.max(0, u.cacheReadTokens / promptTokens)) : 0;
    // OpenRouter reports its own cost; Anthropic reports none, so derive a list-price estimate.
    const costUsd =
      u.costUsd ??
      (provider === "anthropic"
        ? estimateCost(
            {
              inputTokens: u.inputTokens,
              outputTokens: u.outputTokens,
              cacheWriteTokens: u.cacheWriteTokens,
              cacheReadTokens: u.cacheReadTokens,
            },
            model,
          )?.totalUsd
        : undefined);
    logEvent("info", {
      component: "ai",
      event: "ai_usage",
      provider,
      model,
      lane: OVERVIEW_LANE,
      environment: env.ENVIRONMENT,
      input: u.inputTokens,
      output: u.outputTokens,
      cacheCreate: u.cacheWriteTokens,
      cacheRead: u.cacheReadTokens,
      promptTokens,
      cacheHitRate,
      costUsd,
    });
  };
}

export async function resolveOverviewModel(
  env: TextModelEnv,
): Promise<ResolvedOverviewModel | null> {
  // Overview uses generateText directly (not aisdkTextModel) — still needs the
  // global Agents telemetry registration for spans to land in the dashboard.
  const [, useOpenRouter] = await Promise.all([
    ensureAgentTracing(env),
    flag(env.FLAGS, env.OPENROUTER_ENABLED, FLAGS.openrouterEnabled),
  ]);

  if (useOpenRouter) {
    const [orKey, laneModel] = await Promise.all([
      getSecret(env.OPENROUTER_API_KEY).catch(() => null),
      effectiveLaneModel(env, "summarize"),
    ]);
    const model = laneModel ?? env.SUMMARIZE_MODEL?.trim();
    if (orKey && model) {
      const baseURL = env.OPENROUTER_BASE_URL?.trim();
      return {
        model: buildLaneOpenRouterModel({
          apiKey: orKey,
          model,
          ...(baseURL ? { baseURL } : {}),
          sessionId: OVERVIEW_LANE,
          referer: "https://releases.sh",
          title: APP_TITLE,
          providerPrefs: SUMMARIZE_PROVIDER as Record<string, unknown>,
          reasoning: SUMMARIZE_REASONING,
          trace: {
            generationName: OVERVIEW_LANE,
            ...(env.ENVIRONMENT ? { environment: env.ENVIRONMENT } : {}),
          },
        }),
        onUsage: overviewUsageSink("openrouter", model, env),
        timeoutMs: OVERVIEW_TIMEOUT_MS,
      };
    }
    if (model && !orKey) {
      logEvent("warn", {
        component: "text-model",
        event: "openrouter-misconfigured",
        lane: OVERVIEW_LANE,
        reason: "OPENROUTER_API_KEY unresolved",
      });
    }
    // key/model not usable → fall through to Anthropic (fail open)
  }

  const [apiKey, gatewayOpts] = await Promise.all([getAnthropicKey(env), resolveGatewayOpts(env)]);
  if (!apiKey) return null;
  const anthropicModel = resolveModel("summarize");
  return {
    model: buildLaneAnthropicModel({
      apiKey,
      model: anthropicModel,
      ...(gatewayOpts.baseURL ? { baseURL: gatewayOpts.baseURL } : {}),
      ...(gatewayOpts.gatewayToken ? { gatewayToken: gatewayOpts.gatewayToken } : {}),
    }),
    onUsage: overviewUsageSink("anthropic", anthropicModel, env),
    timeoutMs: OVERVIEW_TIMEOUT_MS,
  };
}
