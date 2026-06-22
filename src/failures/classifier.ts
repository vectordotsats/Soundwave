import { FailureClass, type ClassifiedFailure } from "../types/index.js";
import { now } from "../util/time.js";

/**
 * Failure classification.
 *
 * Solana surfaces failures in several shapes: RPC simulation errors, on-chain
 * transaction errors (InstructionError / logs), and Jito bundle-level rejection
 * reasons. We normalise all of them into a small, stable set of `FailureClass`
 * values so the retry orchestrator and the AI agent can reason about *causes*
 * rather than raw strings.
 *
 * `retryable` encodes whether the class is even worth retrying in principle.
 * The AI agent still owns the actual decision; this is just a prior.
 */
interface Rule {
  cls: FailureClass;
  retryable: boolean;
  patterns: RegExp[];
}

const RULES: Rule[] = [
  {
    cls: FailureClass.ExpiredBlockhash,
    retryable: true,
    patterns: [
      /blockhash\s*not\s*found/i,
      /block\s*height\s*exceeded/i,
      /TransactionExpiredBlockheight/i,
      /BlockhashExpired/i,
      /blockhash.*expired/i,
    ],
  },
  {
    cls: FailureClass.ComputeExceeded,
    retryable: true,
    patterns: [
      /exceeded\s*CUs/i,
      /compute\s*budget\s*exceeded/i,
      /ComputationalBudgetExceeded/i,
      /exceeded\s*maximum\s*number\s*of\s*instructions/i,
      /WouldExceedMaxBlockCostLimit/i,
      /ProgramFailedToComplete/i,
    ],
  },
  {
    cls: FailureClass.FeeTooLow,
    retryable: true,
    patterns: [
      /fee\s*too\s*low/i,
      /priority\s*fee/i,
      /bid.*rejected/i,
      /BidRejected/i,
      /tip.*too\s*low/i,
      /auction/i,
    ],
  },
  {
    cls: FailureClass.InsufficientFunds,
    retryable: false,
    patterns: [
      /insufficient\s*funds/i,
      /insufficient\s*lamports/i,
      /debit\s*an\s*account.*no\s*record/i,
    ],
  },
  {
    cls: FailureClass.AccountInUse,
    retryable: true,
    patterns: [/account\s*in\s*use/i, /AccountInUse/i],
  },
  {
    cls: FailureClass.AlreadyProcessed,
    retryable: false,
    patterns: [/already\s*been\s*processed/i, /AlreadyProcessed/i],
  },
  {
    cls: FailureClass.BundleFailure,
    retryable: true,
    patterns: [
      /simulationFailure/i,
      /internalError/i,
      /droppedBundle/i,
      /PartiallyProcessed/i,
      /NotFinalized/i,
      /bundle.*(dropped|rejected|failed)/i,
    ],
  },
  {
    cls: FailureClass.Timeout,
    retryable: true,
    patterns: [/\btime(d)?\s*out\b/i, /timeout/i, /deadline\s*exceeded/i],
  },
];

/** Classify an arbitrary error value (string, Error, or object) into a class. */
export function classifyFailure(input: unknown, slot?: number): ClassifiedFailure {
  const raw = toMessage(input);
  for (const rule of RULES) {
    if (rule.patterns.some((p) => p.test(raw))) {
      return { class: rule.cls, raw, retryable: rule.retryable, slot, at: now() };
    }
  }
  return { class: FailureClass.Unknown, raw, retryable: true, slot, at: now() };
}

function toMessage(input: unknown): string {
  if (input == null) return "";
  if (typeof input === "string") return input;
  if (input instanceof Error) return `${input.name}: ${input.message}`;
  try {
    return JSON.stringify(input);
  } catch {
    return String(input);
  }
}

/** Convenience: is this class worth retrying at all? */
export function isRetryable(cls: FailureClass): boolean {
  return RULES.find((r) => r.cls === cls)?.retryable ?? true;
}
