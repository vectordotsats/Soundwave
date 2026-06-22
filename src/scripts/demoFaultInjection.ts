import { FaultInjector, FaultKind } from "../faultinjection/faults.js";
import { SmartTransactionStack } from "../index.js";
import { logger } from "../util/logger.js";

/**
 * demoFaultInjection — the headline AI demo, run as a single, verbose case.
 *
 * Arms a blockhash-expiry fault on attempt #1. The first bundle is therefore
 * built with a non-existent blockhash and cannot land. The agent must:
 *   1. detect the failure and classify the cause,
 *   2. reason that the blockhash must be refreshed (same hash can never land),
 *   3. recalculate the tip from the live floor,
 *   4. resubmit autonomously — with no hardcoded retry path.
 *
 * Watch the "Agent decision" and "Agent reasoning" log lines, then read the
 * generated logs/*.log file for the full lifecycle of both attempts.
 */
async function main(): Promise<void> {
  const stack = SmartTransactionStack.build("fault-demo");
  await stack.start();

  const fault = new FaultInjector(1);
  fault.arm(FaultKind.ExpiredBlockhash);

  logger.info("=== FAULT INJECTION DEMO: forcing blockhash expiry on attempt #1 ===");
  const rec = await stack.orchestrator.submit({
    memo: "fault-injection demo: forced blockhash expiry",
    fault,
  });

  logger.info(
    {
      txId: rec.txId,
      finalStage: rec.finalStage,
      attempts: rec.totalAttempts,
      landedSlot: rec.landedSlot,
    },
    "=== DEMO COMPLETE ===",
  );
  // eslint-disable-next-line no-console
  console.log(JSON.stringify(rec, null, 2));
  await stack.stop();
  process.exit(0);
}

main().catch((err) => {
  logger.error({ err: String(err) }, "demo failed");
  process.exit(1);
});
