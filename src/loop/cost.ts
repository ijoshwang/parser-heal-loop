export interface TokenUsage {
  uncachedInputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

export interface ModelRate {
  inputPerMillionUsd: number;
  cachedInputPerMillionUsd: number;
  outputPerMillionUsd: number;
}

export interface CostCalculation {
  costUsd: number | null;
  rate: ModelRate | null;
  rateKey: string | null;
}

export interface ModelCallMetrics {
  model: string | null;
  usage: TokenUsage | null;
  costUsd: number | null;
  rateKey: string | null;
  rate: ModelRate | null;
}

export interface ModelCallRecord extends ModelCallMetrics {
  role: "repair-agent" | "patch-judge";
  provider: string;
}

export interface CostSummary {
  totalCostUsd: number | null;
  knownCostUsd: number;
  costKnown: boolean;
  totalUsage: TokenUsage;
  modelsUsed: string[];
  calls: ModelCallRecord[];
}

/**
 * Transparent per-million-token rate table (USD).
 * Unknown models return `costUsd: null` ("unknown") rather than guessing.
 */
export const MODEL_RATES_USD_PER_MILLION: Record<string, ModelRate> = {
  "gpt-5.4": { inputPerMillionUsd: 2.5, cachedInputPerMillionUsd: 0.25, outputPerMillionUsd: 15.0 },
  "gpt-5.3-codex": {
    inputPerMillionUsd: 1.75,
    cachedInputPerMillionUsd: 0.175,
    outputPerMillionUsd: 14.0,
  },
  "gpt-5.2-codex": {
    inputPerMillionUsd: 1.75,
    cachedInputPerMillionUsd: 0.175,
    outputPerMillionUsd: 14.0,
  },
  "gpt-5.2": {
    inputPerMillionUsd: 1.75,
    cachedInputPerMillionUsd: 0.175,
    outputPerMillionUsd: 14.0,
  },
  "gpt-5.1-codex": {
    inputPerMillionUsd: 1.25,
    cachedInputPerMillionUsd: 0.125,
    outputPerMillionUsd: 10.0,
  },
  "gpt-5.1-codex-mini": {
    inputPerMillionUsd: 0.25,
    cachedInputPerMillionUsd: 0.025,
    outputPerMillionUsd: 2.0,
  },
  "gpt-5": { inputPerMillionUsd: 1.25, cachedInputPerMillionUsd: 0.125, outputPerMillionUsd: 10.0 },
  "gpt-5-mini": {
    inputPerMillionUsd: 0.25,
    cachedInputPerMillionUsd: 0.025,
    outputPerMillionUsd: 2.0,
  },
  o3: { inputPerMillionUsd: 2.0, cachedInputPerMillionUsd: 0.5, outputPerMillionUsd: 8.0 },
  "o4-mini": { inputPerMillionUsd: 1.1, cachedInputPerMillionUsd: 0.275, outputPerMillionUsd: 4.4 },
  "claude-opus-4-6": {
    inputPerMillionUsd: 15.0,
    cachedInputPerMillionUsd: 1.5,
    outputPerMillionUsd: 75.0,
  },
  "claude-opus-4-5": {
    inputPerMillionUsd: 15.0,
    cachedInputPerMillionUsd: 1.5,
    outputPerMillionUsd: 75.0,
  },
  "claude-sonnet-4-6": {
    inputPerMillionUsd: 3.0,
    cachedInputPerMillionUsd: 0.3,
    outputPerMillionUsd: 15.0,
  },
  "claude-sonnet-4-5": {
    inputPerMillionUsd: 3.0,
    cachedInputPerMillionUsd: 0.3,
    outputPerMillionUsd: 15.0,
  },
  "claude-haiku-4-5": {
    inputPerMillionUsd: 0.8,
    cachedInputPerMillionUsd: 0.08,
    outputPerMillionUsd: 4.0,
  },
};

export function lookupModelRate(
  model: string | null,
  rateTable: Record<string, ModelRate> = MODEL_RATES_USD_PER_MILLION,
): { rate: ModelRate; rateKey: string } | null {
  if (!model) {
    return null;
  }
  const normalized = model.trim().toLowerCase();
  if (!normalized) {
    return null;
  }

  if (rateTable[normalized]) {
    return { rate: rateTable[normalized], rateKey: normalized };
  }

  // Match versioned/dated model snapshots by longest prefix (e.g. claude-sonnet-4-5-20250929).
  const keys = Object.keys(rateTable).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    if (normalized.startsWith(`${key}-`) || normalized.startsWith(`${key}@`)) {
      const rate = rateTable[key];
      if (rate) {
        return { rate, rateKey: key };
      }
    }
  }
  return null;
}

export function calculateUsageCostUsd(
  model: string | null,
  usage: TokenUsage | null,
  rateTable: Record<string, ModelRate> = MODEL_RATES_USD_PER_MILLION,
): CostCalculation {
  const matched = lookupModelRate(model, rateTable);
  if (!usage || !matched) {
    return {
      costUsd: null,
      rate: matched?.rate ?? null,
      rateKey: matched?.rateKey ?? null,
    };
  }
  const { rate, rateKey } = matched;
  const cost =
    (usage.uncachedInputTokens * rate.inputPerMillionUsd +
      usage.cachedInputTokens * rate.cachedInputPerMillionUsd +
      usage.outputTokens * rate.outputPerMillionUsd) /
    1_000_000;

  return {
    costUsd: Number(cost.toFixed(6)),
    rate,
    rateKey,
  };
}

export function aggregateModelCalls(calls: ModelCallRecord[]): CostSummary {
  if (calls.length === 0) {
    return {
      totalCostUsd: 0,
      knownCostUsd: 0,
      costKnown: true,
      totalUsage: { uncachedInputTokens: 0, cachedInputTokens: 0, outputTokens: 0 },
      modelsUsed: [],
      calls: [],
    };
  }

  let knownCostUsd = 0;
  let costKnown = true;
  const totalUsage: TokenUsage = {
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
  };
  const models = new Set<string>();

  for (const call of calls) {
    if (call.model) {
      models.add(call.model);
    }
    if (call.usage) {
      totalUsage.uncachedInputTokens += call.usage.uncachedInputTokens;
      totalUsage.cachedInputTokens += call.usage.cachedInputTokens;
      totalUsage.outputTokens += call.usage.outputTokens;
    }
    if (call.costUsd === null) {
      costKnown = false;
    } else {
      knownCostUsd += call.costUsd;
    }
  }

  knownCostUsd = Number(knownCostUsd.toFixed(6));
  return {
    totalCostUsd: costKnown ? knownCostUsd : null,
    knownCostUsd,
    costKnown,
    totalUsage,
    modelsUsed: Array.from(models),
    calls,
  };
}

export function formatCostUsd(costUsd: number | null): string {
  if (costUsd === null) {
    return "unknown";
  }
  if (costUsd === 0) {
    return "$0.00";
  }
  if (costUsd < 0.01) {
    return `$${costUsd.toFixed(4)}`;
  }
  return `$${costUsd.toFixed(2)}`;
}
