// GENERATED from data/model-matrix.yaml by `npm run gen:matrix` (scripts/gen-model-matrix.ts). Do not edit by hand.
export const GENERATED_MODEL_MATRIX = {
  "version": 1,
  "classes": {
    "report": {
      "codex": "gpt-6-luna/medium",
      "claude": "claude-haiku-5-5/low",
      "kimi": "k3-256k/low",
      "glm": "glm-5.3-flash/low",
      "agy": "gemini-4-hydrogen/medium"
    },
    "simple": {
      "codex": "gpt-6-luna/medium",
      "claude": "claude-sonnet-5-5/medium",
      "kimi": "k3-256k/low",
      "glm": "glm-5.3-flash/medium",
      "agy": "gemini-4-hydrogen/medium"
    },
    "gate": {
      "codex": "gpt-6-luna/medium",
      "claude": "claude-sonnet-5-5/medium",
      "kimi": "k3-256k/low",
      "glm": "glm-5.3-flash/medium",
      "agy": "gemini-4-hydrogen/medium"
    },
    "smoke": {
      "codex": "gpt-6-luna/medium",
      "claude": "claude-sonnet-5-5/medium",
      "kimi": "k3/high",
      "glm": "glm-5.3-flash/medium",
      "agy": "gemini-4-hydrogen/medium"
    },
    "feature": {
      "codex": "gpt-6.1-sol/medium",
      "claude": "claude-sonnet-5-5/medium",
      "kimi": "k3/high",
      "glm": "glm-5.3/medium",
      "agy": "gemini-4-hydrogen/high"
    },
    "bugfix": {
      "codex": "gpt-6.1-sol/medium",
      "claude": "claude-sonnet-5-5/high",
      "kimi": "k3/high",
      "glm": "glm-5.3/high",
      "agy": "gemini-4-hydrogen/high"
    },
    "review": {
      "codex": "gpt-6.1-sol/medium",
      "claude": "claude-sonnet-5-5/medium",
      "kimi": "k3/high",
      "glm": "glm-5.3/medium",
      "agy": "gemini-4-hydrogen/high"
    },
    "merge": {
      "codex": "gpt-6.1-sol/medium",
      "claude": "claude-sonnet-5-5/medium",
      "kimi": "k3/high",
      "glm": "glm-5.3/medium",
      "agy": "gemini-4-hydrogen/high"
    },
    "hard": {
      "codex": "gpt-6.1-sol/high",
      "claude": "claude-opus-5-5/high",
      "kimi": "k3/max",
      "glm": "glm-5.3/high",
      "agy": "gemini-4-hydrogen/high"
    },
    "sim": {
      "codex": "gpt-6.1-sol/high",
      "claude": "claude-opus-5-5/high",
      "kimi": "k3/max",
      "glm": "glm-5.3/high",
      "agy": "gemini-4-hydrogen/high"
    },
    "visual": {
      "explicit": true,
      "codex": "gpt-6.1-sol/high",
      "claude": "claude-sonnet-5-5/high",
      "kimi": "k3.1-pro/high",
      "glm": "glm-5.3/high",
      "agy": "gemini-4-hydrogen/high"
    },
    "visual-compare": {
      "codex": "gpt-6.1-sol/medium",
      "claude": "claude-sonnet-5-5/medium",
      "kimi": "k3/high",
      "glm": "glm-5.3/medium",
      "agy": "gemini-4-hydrogen/high"
    },
    "design": {
      "codex": "gpt-6.1-sol/medium",
      "claude": "claude-opus-5-5/medium",
      "kimi": "k3/high",
      "glm": "glm-5.3/medium",
      "agy": "gemini-4-hydrogen/high"
    },
    "creative": {
      "codex": "gpt-6.1-sol/medium",
      "claude": "claude-opus-5-5/medium",
      "kimi": "none",
      "glm": "glm-5.3/medium",
      "agy": "gemini-4-hydrogen/high"
    },
    "escalate": {
      "explicit": true,
      "codex": "gpt-6.3-astra/high",
      "claude": "claude-fable-5-1/medium",
      "kimi": "k3.1-pro/max",
      "glm": "glm-5.3/max",
      "agy": "gemini-4-hydrogen/high"
    }
  }
} as const;
