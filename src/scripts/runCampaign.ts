import { FaultInjector, FaultKind } from "../faultinjection/faults.js";
import { SmartTransactionStack } from "../index.js";
import { logger } from "../util/logger.js";
import { sleep } from "../util/time.js";

/**
 * runCampaign — produces the lifecycle log required by the bounty:
 * N real bundle submissions (default 10), of which a configurable number
 * deliberately inject a blockhash-expiry fault so the agent's autonomous
 * recovery is exercised and at least two failure cases are captured.
 *
 * Usage:
 *   tsx src/scripts/runCampaign.ts [count] [faultCount]
 *   npm run run:campaign -- 10 2
 */
async function main(): Promise<void> {
  const count = Number(process.argv[2] ?? 10);
  const faultCount = Number(process.argv[3] ?? 2);
  // Inject faults on the last `faultCount` submissions so the earlier ones
  // establish a clean baseline first.
  const faultIndices = new Set<number>();
  for (let i = 0; i < faultCount; i++) faultIndices.add(count - 1 - i);

  const stack = SmartTransactionStack.build();
  await stack.start();

  logger.info({ count, faultCount }, "Starting submission campaign");

  for (let i = 0; i < count; i++) {
    const inject = faultIndices.has(i);
    const fault = inject ? new FaultInjector(1) : undefined;
    if (fault) fault.arm(FaultKind.ExpiredBlockhash);

    logger.info({ i: i + 1, of: count, faultInjected: inject }, "── submission ──");
    try {
      const rec = await stack.orchestrator.submit({
        memo: `smart-tx-stack campaign ${i + 1}/${count}`,
        ...(fault ? { fault } : {}),
      });
      logger.info(
        { txId: rec.txId, finalStage: rec.finalStage, attempts: rec.totalAttempts, landedSlot: rec.landedSlot },
        "submission settled",
      );
    } catch (err) {
      logger.error({ err: String(err) }, "submission threw");
    }

    // Small spacing so we sample different leaders / conditions.
    await sleep(1_500);
  }

  const summary = stack.log.summarise();
  // eslint-disable-next-line no-console
  console.log(summary);
  await stack.stop();
  process.exit(0);
}

main().catch((err) => {
  logger.error({ err: String(err) }, "campaign failed");
  process.exit(1);
});
