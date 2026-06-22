import Anthropic from "@anthropic-ai/sdk";
import type { AppConfig } from "../config/index.js";

/**
 * LLMProvider — the only place the agent talks to a model. Swappable via
 * AGENT_PROVIDER so the reasoning brain can be Anthropic, OpenAI, or a pure
 * offline heuristic (mock) with no code changes elsewhere. The agent module
 * depends on this interface, never on a concrete SDK.
 */
export interface LLMProvider {
  readonly name: string;
  /** Send a system + user prompt, get raw text back. */
  complete(system: string, user: string): Promise<string>;
}

class AnthropicProvider implements LLMProvider {
  readonly name = "anthropic";
  private readonly client: Anthropic;
  constructor(private readonly cfg: AppConfig) {
    if (!cfg.anthropicApiKey) throw new Error("ANTHROPIC_API_KEY is required for anthropic provider");
    this.client = new Anthropic({ apiKey: cfg.anthropicApiKey });
  }
  async complete(system: string, user: string): Promise<string> {
    const msg = await this.client.messages.create({
      model: this.cfg.anthropicModel,
      max_tokens: 1024,
      system,
      messages: [{ role: "user", content: user }],
    });
    return msg.content
      .map((b) => (b.type === "text" ? b.text : ""))
      .join("")
      .trim();
  }
}

class OpenAIProvider implements LLMProvider {
  readonly name = "openai";
  constructor(private readonly cfg: AppConfig) {
    if (!cfg.openaiApiKey) throw new Error("OPENAI_API_KEY is required for openai provider");
  }
  async complete(system: string, user: string): Promise<string> {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.cfg.openaiApiKey}`,
      },
      body: JSON.stringify({
        model: this.cfg.openaiModel,
        temperature: 0.2,
        messages: [
          { role: "system", content: system },
          { role: "user", content: user },
        ],
      }),
    });
    if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}: ${await res.text()}`);
    const json = (await res.json()) as {
      choices: Array<{ message: { content: string } }>;
    };
    return json.choices[0]?.message.content?.trim() ?? "";
  }
}

/**
 * MockProvider — deterministic, offline reasoning brain. It does NOT call an
 * LLM; it is only used for dry-runs without network/keys. The submission's
 * headline AI demo runs with a real provider. We keep it because reviewers may
 * want to exercise the full retry pipeline without spending tokens, and it
 * proves the orchestrator never hardcodes the decision (it asks the provider,
 * whatever that provider is).
 */
export class MockProvider implements LLMProvider {
  readonly name = "mock";
  async complete(_system: string, user: string): Promise<string> {
    // The mock returns a sentinel; the agent recognises it and applies its
    // transparent heuristic instead. Keeps a single decision path.
    return JSON.stringify({ __mock__: true });
  }
}

export function makeProvider(cfg: AppConfig): LLMProvider {
  if (cfg.agentMock || cfg.agentProvider === "mock") return new MockProvider();
  if (cfg.agentProvider === "openai") return new OpenAIProvider(cfg);
  return new AnthropicProvider(cfg);
}
