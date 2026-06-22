# Solana Smart Transaction Stack

A production-shaped transaction infrastructure stack for Solana. It observes the
network in real time over **Yellowstone gRPC**, submits transactions as **Jito
bundles** inside favourable leader windows, prices tips **dynamically from live
data**, tracks every transaction across **all commitment stages using stream
subscriptions**, classifies failures, and hands **one real operational decision —
autonomous retry — to an AI agent** that reasons about each failure and decides
what to change before resubmitting.

- **No hardcoded tips** — tips come from Jito's live tip-floor feed.
- **No RPC-polling-only confirmation** — landing is detected from the Jito
  bundle-result stream and the Yellowstone commitment frontier.
- **No hardcoded retry flow** — the agent decides whether/how to retry.
- **Clean separation** — the AI layer only sees `FailureContext` and returns
  `AgentDecision`; it never touches web3.js, Jito, or RPC directly.

See [`docs/architecture.md`](docs/architecture.md) for the architecture document
and diagrams.

## Architecture at a glance

```
streaming/    Yellowstone gRPC slot stream (reconnect + backpressure)
leader/       next Jito leader-window detection
tips/         live Jito tip-floor → dynamic tip (no hardcoded values)
jito/         bundle construction, submission, result stream, tx builder
lifecycle/    submitted→processed→confirmed→finalized via streams + latency deltas
failures/     failure classifier (expired blockhash / fee / compute / bundle / …)
agent/        RetryAgent + swappable LLM provider  ← the isolated AI layer
faultinjection/ deliberate blockhash-expiry fault for the demo
retry/        orchestrator (executes agent decisions; contains no retry policy)
logging/      JSONL + human-readable lifecycle log
```

## Setup

### Prerequisites
- Node.js ≥ 20
- A Solana RPC endpoint (SolInfra / Helius / Triton / QuickNode …)
- A Yellowstone gRPC endpoint (+ token if your provider requires one)
- A funded wallet (devnet is free via the faucet; mainnet for real conditions)
- An Anthropic or OpenAI API key for the agent (or run with the offline mock)

### Install
```bash
npm install
cp .env.example .env       # then fill in your endpoints, wallet, and API key
```

### Configure
Edit `.env`. The important ones:
- `RPC_HTTP_URL`, `YELLOWSTONE_GRPC_URL` (+ `YELLOWSTONE_X_TOKEN`)
- `JITO_BLOCK_ENGINE_URL` (pick your region)
- `WALLET_SECRET_KEY` (base58) **or** `WALLET_KEYPAIR_PATH`
- `AGENT_PROVIDER=anthropic` + `ANTHROPIC_API_KEY` (or `openai`, or set `AGENT_MOCK=true`)
- `CLUSTER=devnet` to start safely, `mainnet-beta` for real conditions

### Devnet wallet (free)
```bash
solana-keygen new -o keypair.json
solana airdrop 2 $(solana-keygen pubkey keypair.json) --url devnet
```

## Running

**Offline logic self-test (no network, no keys):**
```bash
npm run self-test
```

**The AI fault-injection demo (single, verbose case):**
```bash
npm run demo:fault
```
Arms a blockhash-expiry fault on attempt #1, then watch the `Agent decision` and
`Agent reasoning` log lines as the agent detects the expiry, refreshes the
blockhash, recalculates the tip, and resubmits autonomously.

**Full lifecycle campaign (produces the required log):**
```bash
npm run run:campaign -- 10 2     # 10 submissions, last 2 with injected faults
```
Writes `logs/<run>.jsonl` (machine-verifiable) and `logs/<run>.log`
(human-readable). The slot numbers in those logs can be cross-referenced on any
Solana explorer.

> A clearly-labelled illustrative sample of the output format is checked in at
> `logs/SAMPLE_FORMAT.log` so reviewers can see the shape before running live.

## Lifecycle log format

Each settled transaction is one JSON line plus a human block containing: every
stage with its **timestamp, slot, and observation source**; **latency deltas**
between stages; the **tip** used per attempt; the **failure classification** when
applicable; and the **agent's decision and verbatim reasoning** on every retry.

## Viewing the logs

Open [`viewer/index.html`](viewer/index.html) in any browser (it's a single
static, offline file — no build, no server). Click **Load sample** to preview
the format, or open one of your own `logs/*.jsonl` files. Each slot number and
transaction signature becomes a clickable link to a Solana explorer
(Explorer / Solscan / SolanaFM), so the on-chain evidence can be verified in one
click — exactly what judges do.

## Submitting

See [`SUBMISSION.md`](SUBMISSION.md) for the full checklist: what to run, the
links to provide, a pre-flight list, and a short demo-video script.

---

## README questions

> The conceptual answers below are correct as written. The **"From our run"**
> callouts are where you drop the actual numbers/slots from your `logs/` output
> so the answers are grounded in your real infrastructure (judges weight this).

### Q1. What does the delta between `processed_at` and `confirmed_at` tell you about network health at the time of submission?

`processed` means *one* node has seen the transaction's block at the tip of its
fork; `confirmed` means the cluster has gathered an optimistic **supermajority
(≥66% of stake) of votes** on that block. The gap between the two is therefore
not inclusion latency — it is **consensus/vote-propagation latency**: how long it
took votes to flow across the validator set and aggregate to a supermajority for
the slot your transaction landed in.

- A **small, stable** delta (typically ~1–2 slots, a few hundred ms) means a
  healthy network: shreds and votes are propagating quickly and there is little
  fork contention.
- A **large or growing** delta means the block landed but the cluster is slow to
  reach the 2/3 vote threshold — a signal of congestion, heavy fork-switching, a
  rise in skipped slots, or vote-transaction backlog around that slot. In other
  words, the block is there but consensus is struggling to keep up.

Because we record `submit→processed` separately, comparing the two deltas
localises the problem: a healthy `submit→processed` with a bloated
`processed→confirmed` points specifically at **voting/consensus** stress rather
than inclusion/leader stress.

> **From our run:** median `processed→confirmed` was `____ ms` over `__`
> submissions; it widened to `____ ms` during `<window/slot range>`, which
> coincided with `<observation>`.

### Q2. Why should you never use `finalized` commitment when fetching a blockhash for a time-sensitive transaction?

A blockhash is only valid for **~150 slots (~60–90s)**. Once the chain advances
more than 151 blocks past the block the blockhash came from, the transaction is
rejected as expired (`BlockhashNotFound` / block-height-exceeded). The
`finalized` tag trails the chain tip by roughly **32 slots (~13 s)**. So if you
fetch a blockhash at `finalized`, you receive one that is **already ~32 slots
old** — you have thrown away about a fifth of the validity window before you even
sign, and far more once retries and congestion eat into it. `finalized` also
**adds latency to the fetch itself**.

For time-sensitive transactions you want the **freshest** blockhash that is still
safe. Use **`confirmed`**: it is backed by a supermajority-voted block (so a
minor fork won't orphan it and drop your tx), yet it sits right behind the tip,
giving you nearly the full ~150-slot window. (`processed` is even fresher but can
sit on a fork that gets dropped.) That is exactly why this stack fetches
blockhashes with `getLatestBlockhashAndContext("confirmed")` and records the
context slot so the agent can reason about blockhash age.

> **From our run:** fetching at `confirmed` gave a starting blockhash age of
> `__` slots vs `~32` at `finalized`, leaving `~___` slots of headroom for the
> agent's retries before expiry.

### Q3. What happens to your bundle if the Jito leader skips their slot?

Jito bundles can only execute when a **Jito-Solana (block-engine-connected)
validator is the leader**. The block engine forwards your bundle to the upcoming
Jito leader for their 4-slot window. If that leader **skips its slot** (offline,
delinquent, or too slow to produce a block), the bundle is simply **not included
— it never lands in that slot**, and it does not reliably roll forward to the
next leader.

Consequences:
- The bundle is reported as **dropped** on the result stream (e.g. a
  `Dropped` / `NotFinalized` outcome). Our `LifecycleTracker` sees this and marks
  the attempt failed.
- **No tip is charged.** A bundle executes atomically, and the tip transfer is
  part of that atomic unit — if nothing landed, nothing was paid. You are never
  charged for a bundle that didn't execute.
- Meanwhile your **blockhash keeps aging**, so a skipped slot eats into the
  validity window for any resubmission.

The correct response — which the agent performs — is to **detect the drop and
resubmit toward the next Jito leader window**, refreshing the blockhash if enough
time has passed and re-evaluating the tip for current conditions. If the next
leader is not Jito-connected, the bundle cannot land there at all and must wait
for the next Jito leader slot.

> **From our run:** in `<txId>` the bundle was dropped at slot `____`
> (`reason=____`); the agent resubmitted and it landed at slot `____`, with no
> tip charged for the dropped attempt.

## Notes on honesty & safety
- The offline `self-test` and `AGENT_MOCK=true` paths exist for development; the
  headline AI demo and the submitted lifecycle log must be produced with a real
  LLM provider and live endpoints.
- Tips are clamped to `TIP_MIN_LAMPORTS`/`TIP_MAX_LAMPORTS` so a bad reading or a
  model hallucination can never drain the wallet.

## License
MIT
