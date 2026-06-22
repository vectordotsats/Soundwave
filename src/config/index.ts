import "dotenv/config";
import { z } from "zod";

/**
 * Centralised, validated configuration. Everything that reads the environment
 * goes through here so the rest of the codebase deals with typed values only.
 */

const boolish = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined ? def : v.toLowerCase() === "true"));

const intish = (def: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === "" ? def : Number(v)))
    .pipe(z.number().finite());

const ConfigSchema = z.object({
  cluster: z.enum(["devnet", "mainnet-beta"]).default("mainnet-beta"),

  rpcHttpUrl: z.string().url(),
  rpcWsUrl: z.string().optional(),

  yellowstoneUrl: z.string().min(1),
  yellowstoneToken: z.string().optional(),

  jitoBlockEngineUrl: z.string().url(),
  jitoAuthKeypair: z.string().optional(),

  walletSecretKey: z.string().optional(),
  walletKeypairPath: z.string().optional(),

  agentProvider: z.enum(["anthropic", "openai", "mock"]).default("anthropic"),
  anthropicApiKey: z.string().optional(),
  anthropicModel: z.string().default("claude-sonnet-4-6"),
  openaiApiKey: z.string().optional(),
  openaiModel: z.string().default("gpt-4o"),
  agentMock: z.boolean().default(false),

  tipBaselinePercentile: z.number().min(0).max(100).default(50),
  tipMaxLamports: z.number().int().positive().default(2_000_000),
  tipMinLamports: z.number().int().positive().default(1_000),

  maxRetries: z.number().int().min(0).default(3),
  stageTimeoutMs: z.number().int().positive().default(45_000),
  logDir: z.string().default("./logs"),
  logPretty: z.boolean().default(true),
});

export type AppConfig = z.infer<typeof ConfigSchema>;

let cached: AppConfig | undefined;

export function loadConfig(): AppConfig {
  if (cached) return cached;
  const raw = {
    cluster: process.env.CLUSTER,
    rpcHttpUrl: process.env.RPC_HTTP_URL,
    rpcWsUrl: process.env.RPC_WS_URL,
    yellowstoneUrl: process.env.YELLOWSTONE_GRPC_URL,
    yellowstoneToken: process.env.YELLOWSTONE_X_TOKEN,
    jitoBlockEngineUrl: process.env.JITO_BLOCK_ENGINE_URL,
    jitoAuthKeypair: process.env.JITO_AUTH_KEYPAIR,
    walletSecretKey: process.env.WALLET_SECRET_KEY,
    walletKeypairPath: process.env.WALLET_KEYPAIR_PATH,
    agentProvider: process.env.AGENT_PROVIDER,
    anthropicApiKey: process.env.ANTHROPIC_API_KEY,
    anthropicModel: process.env.ANTHROPIC_MODEL,
    openaiApiKey: process.env.OPENAI_API_KEY,
    openaiModel: process.env.OPENAI_MODEL,
    agentMock: boolish(false).parse(process.env.AGENT_MOCK),
    tipBaselinePercentile: intish(50).parse(process.env.TIP_BASELINE_PERCENTILE),
    tipMaxLamports: intish(2_000_000).parse(process.env.TIP_MAX_LAMPORTS),
    tipMinLamports: intish(1_000).parse(process.env.TIP_MIN_LAMPORTS),
    maxRetries: intish(3).parse(process.env.MAX_RETRIES),
    stageTimeoutMs: intish(45_000).parse(process.env.STAGE_TIMEOUT_MS),
    logDir: process.env.LOG_DIR,
    logPretty: boolish(true).parse(process.env.LOG_PRETTY),
  };
  // Drop undefineds so schema defaults apply.
  const cleaned = Object.fromEntries(
    Object.entries(raw).filter(([, v]) => v !== undefined && v !== ""),
  );
  cached = ConfigSchema.parse(cleaned);
  return cached;
}

export function isMainnet(cfg: AppConfig): boolean {
  return cfg.cluster === "mainnet-beta";
}
