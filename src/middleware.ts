import type {
  BotContext,
  TelegramUpdate,
  UpdateMiddleware,
  UpdateMiddlewareDecision,
} from "./types.js";

export type UpdatePredicate = (
  update: TelegramUpdate,
  context: BotContext,
) => boolean | Promise<boolean>;
export type UpdateTransform = (
  update: TelegramUpdate,
  context: BotContext,
) => TelegramUpdate | Promise<TelegramUpdate>;

export interface PolicyHookDecision {
  allow?: boolean;
  reason?: string;
  tags?: string[];
}
export type BeforeUpdateHook = (
  update: TelegramUpdate,
  context: BotContext,
) =>
  | boolean
  | PolicyHookDecision
  | void
  | Promise<boolean | PolicyHookDecision | void>;
export interface PolicyRateDecision {
  allow?: boolean;
  /** Selects a configured, process-local token bucket. */
  bucket?: string;
  /** Positive safe-integer tokens consumed when the decision is allowed. */
  cost?: number;
}
export type PolicyRateHook = (
  update: TelegramUpdate,
  context: BotContext,
) => PolicyRateDecision | Promise<PolicyRateDecision>;
export interface TokenBucketConfig {
  capacity: number;
  refillPerSecond: number;
}

export interface UpdatePipelineOptions {
  transform?: UpdateTransform;
  beforeUpdate?: BeforeUpdateHook;
  authorize?: UpdatePredicate;
  /** Select a configured named bucket and cost for this update. */
  rate?: PolicyRateHook;
  /** Named process-local token buckets selected by `rate`. */
  rateBuckets?: Readonly<Record<string, TokenBucketConfig>>;
  /** Legacy fixed-window limiter retained for existing callers. */
  rateLimit?: {
    /** Selects a per-principal bucket, e.g. a sender ID or chat ID. */
    key: (update: TelegramUpdate) => string;
    limit: number;
    windowMs: number;
  };
  featureGate?: UpdatePredicate;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
}

type TokenBucketState = { tokens: number; updatedAt: number };

/**
 * Build a fail-closed policy decision API. Hooks run in a stable order:
 * transform, beforeUpdate, authorize, rate, legacy rateLimit, featureGate.
 * Named rate buckets are process-local and are not distributed quotas.
 */
export function createPolicyDecisionApi(
  options: UpdatePipelineOptions,
): UpdateMiddleware {
  if (options.rateLimit) {
    if (
      !Number.isSafeInteger(options.rateLimit.limit) ||
      options.rateLimit.limit < 1
    )
      throw new RangeError("rateLimit.limit must be a positive safe integer");
    if (
      !Number.isFinite(options.rateLimit.windowMs) ||
      options.rateLimit.windowMs <= 0
    )
      throw new RangeError("rateLimit.windowMs must be positive");
  }
  for (const [name, config] of Object.entries(options.rateBuckets ?? {})) {
    if (!name.trim())
      throw new RangeError("rate bucket name must not be empty");
    if (!Number.isFinite(config.capacity) || config.capacity <= 0)
      throw new RangeError(`rate bucket ${name} capacity must be positive`);
    if (!Number.isFinite(config.refillPerSecond) || config.refillPerSecond <= 0)
      throw new RangeError(
        `rate bucket ${name} refillPerSecond must be positive`,
      );
  }
  if (options.rateBuckets && !options.rate)
    throw new TypeError("rateBuckets requires a rate policy hook");

  const rateConfigs = new Map(Object.entries(options.rateBuckets ?? {}));
  const buckets = new Map<string, TokenBucketState>();
  const legacyBuckets = new Map<string, { start: number; count: number }>();
  const now = options.now ?? Date.now;

  return async (original, context): Promise<UpdateMiddlewareDecision> => {
    let transformed: TelegramUpdate;
    try {
      transformed = options.transform
        ? await options.transform(original, context)
        : original;
    } catch {
      return { allow: false, reason: "transform failed" };
    }
    if (
      !transformed ||
      typeof transformed !== "object" ||
      Array.isArray(transformed)
    )
      return { allow: false, reason: "invalid transformed update" };
    if (transformed.update_id !== original.update_id)
      return { allow: false, reason: "transform changed update_id" };

    const tags: string[] = [];
    if (options.beforeUpdate) {
      let result: boolean | PolicyHookDecision | void;
      try {
        result = await options.beforeUpdate(transformed, context);
      } catch {
        return {
          allow: false,
          reason: "before_update failed",
          update: transformed,
        };
      }
      if (result === false || (isDecision(result) && result.allow === false))
        return {
          allow: false,
          reason: isDecision(result)
            ? boundedReason(result.reason, "before_update denied")
            : "before_update denied",
          tags: isDecision(result) ? boundedTags(result.tags) : undefined,
          update: transformed,
        };
      if (isDecision(result)) tags.push(...boundedTags(result.tags));
    }

    if (options.authorize) {
      try {
        if (!(await options.authorize(transformed, context)))
          return {
            allow: false,
            reason: "unauthorized",
            tags,
            update: transformed,
          };
      } catch {
        return {
          allow: false,
          reason: "authorization failed",
          tags,
          update: transformed,
        };
      }
    }

    if (options.rate) {
      let decision: PolicyRateDecision;
      try {
        decision = await options.rate(transformed, context);
      } catch {
        return {
          allow: false,
          reason: "rate policy failed",
          tags,
          update: transformed,
        };
      }
      if (!decision || typeof decision !== "object" || Array.isArray(decision))
        return {
          allow: false,
          reason: "invalid rate decision",
          tags,
          update: transformed,
        };
      if (decision.allow === false)
        return {
          allow: false,
          reason: "rate policy denied",
          tags,
          update: transformed,
        };
      const bucketName = decision.bucket;
      const cost = decision.cost ?? 1;
      if (
        typeof bucketName !== "string" ||
        !bucketName.trim() ||
        !Number.isSafeInteger(cost) ||
        cost <= 0
      )
        return {
          allow: false,
          reason: "invalid rate bucket or cost",
          tags,
          update: transformed,
        };
      const config = rateConfigs.get(bucketName);
      if (!config)
        return {
          allow: false,
          reason: "unknown rate bucket",
          tags,
          update: transformed,
        };
      const current = now();
      if (!Number.isFinite(current))
        return {
          allow: false,
          reason: "invalid rate clock",
          tags,
          update: transformed,
        };
      let bucket = buckets.get(bucketName);
      if (!bucket) {
        bucket = { tokens: config.capacity, updatedAt: current };
        buckets.set(bucketName, bucket);
      } else {
        const elapsedMs = Math.max(0, current - bucket.updatedAt);
        bucket.tokens = Math.min(
          config.capacity,
          bucket.tokens + (elapsedMs / 1000) * config.refillPerSecond,
        );
        bucket.updatedAt = Math.max(bucket.updatedAt, current);
      }
      if (bucket.tokens < cost)
        return {
          allow: false,
          reason: "rate limited",
          tags,
          update: transformed,
        };
      bucket.tokens -= cost;
    }

    const limit = options.rateLimit;
    if (limit) {
      let key: string;
      try {
        key = String(limit.key(transformed));
      } catch {
        return {
          allow: false,
          reason: "rate key failed",
          tags,
          update: transformed,
        };
      }
      const current = now();
      if (!Number.isFinite(current))
        return {
          allow: false,
          reason: "invalid rate clock",
          tags,
          update: transformed,
        };
      let bucket = legacyBuckets.get(key);
      if (!bucket || current - bucket.start >= limit.windowMs) {
        bucket = { start: current, count: 0 };
        legacyBuckets.set(key, bucket);
      }
      if (bucket.count >= limit.limit)
        return {
          allow: false,
          reason: "rate limited",
          tags,
          update: transformed,
        };
      bucket.count++;
    }

    if (options.featureGate) {
      try {
        if (!(await options.featureGate(transformed, context)))
          return {
            allow: false,
            reason: "feature disabled",
            tags,
            update: transformed,
          };
      } catch {
        return {
          allow: false,
          reason: "feature gate failed",
          tags,
          update: transformed,
        };
      }
    }
    const acceptedTags = boundedTags(tags);
    return {
      allow: true,
      update: transformed,
      ...(acceptedTags.length ? { tags: acceptedTags } : {}),
    };
  };
}

/** Backwards-compatible name for the native policy decision API. */
export const createUpdatePipeline = createPolicyDecisionApi;

function isDecision(value: unknown): value is PolicyHookDecision {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function boundedReason(value: unknown, fallback: string): string {
  return typeof value === "string" && value.length > 0
    ? value.slice(0, 256)
    : fallback;
}
function boundedTags(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return values
    .slice(0, 16)
    .map((tag) => String(tag).slice(0, 64))
    .filter(Boolean);
}
