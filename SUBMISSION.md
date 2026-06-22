# Submission Checklist — Solana Smart Transaction Stack

Everything the bounty asks for, and exactly what to hand in. Fill the blanks,
tick the boxes, paste the blurb.

## Links to provide on Superteam

| Item | Link | Status |
| --- | --- | --- |
| Public GitHub repo (this project) | `https://github.com/____/____` | ☐ |
| Architecture document (public URL) | `https://____` (Notion / Google Doc / gist) | ☐ |
| Demo video (optional, recommended) | `https://____` (Loom / YouTube) | ☐ |

> The architecture doc must be hosted **separately from the repo** (bounty
> requirement). Paste `docs/architecture.md` into Notion or a public Google Doc
> — the Mermaid diagrams render in both — and link it here and in the README.

## Requirement → where it lives

- **Architecture design document** → `docs/architecture.md` (host it publicly).
- **The transaction stack** → `src/` (streaming, leader, tips, jito, lifecycle,
  failures, retry, agent).
- **Lifecycle log (10+ submissions, ≥2 failures)** → generate into `logs/`
  with `npm run run:campaign -- 10 2`; commit the resulting `*.jsonl` + `*.log`.
- **AI agent demonstration** → autonomous retry + fault injection
  (`src/agent/`, `src/faultinjection/`); show it with `npm run demo:fault`.
- **README questions (3)** → answered in `README.md`; fill the “From our run”
  callouts with your real numbers.
- **Open-source + setup + working prototype** → MIT `LICENSE`, README setup,
  runs on mainnet (or devnet).

## Before you submit — run this sequence

```bash
npm install
npm run self-test                 # 1) offline logic check (should be all green)
npm run typecheck                 # 2) compiles clean
# fill in .env (RPC, Yellowstone, wallet, ANTHROPIC_API_KEY), CLUSTER=mainnet-beta
npm run demo:fault                # 3) capture the AI recovery in logs/fault-demo.*
npm run run:campaign -- 10 2      # 4) produce the 10-submission lifecycle log
```

Then:

1. Open `viewer/index.html` in a browser, load your `logs/<run>.jsonl`, and
   spot-check that slot numbers link to the explorer and resolve. Screenshot it
   for the submission if you like.
2. Pick 2–3 landed transactions and click their **slot** and **signature**
   links to confirm they’re real on-chain — this is exactly what judges do.
3. Copy the median `processed→confirmed`, a blockhash age, and a fault-recovery
   slot pair into the README’s three “From our run” callouts.

## Pre-flight gotchas

- **Mainnet uses real SOL** — fund the wallet with ~0.1 SOL; there is no faucet.
  Keep `TIP_MAX_LAMPORTS` low to bound spend (see `.env.example`).
- Use a **throwaway wallet** for the signing key in `.env`; never a wallet with
  real holdings.
- Never commit `.env` or `keypair.json` (already in `.gitignore`).
- If `jito-ts` v4 APIs (e.g. `getNextScheduledLeader`, bundle result stream)
  behave differently live, note the error — small adapter tweaks may be needed.

## Demo video script (≈2 minutes)

1. `npm run self-test` — show all checks green (proves the logic).
2. `npm run demo:fault` — narrate the `Agent decision` / `Agent reasoning`
   lines: blockhash expiry detected → refresh → tip recalculated → resubmit →
   confirmed. Emphasise the reasoning is the model’s, not hardcoded.
3. `npm run run:campaign -- 10 2` (or replay a finished log) — open
   `viewer/index.html`, load the `.jsonl`, click a slot/signature into the
   explorer to prove it ran on real infrastructure.

## One-paragraph submission blurb (paste & edit)

> A production-shaped Solana transaction stack: it streams slots/leaders over
> Yellowstone gRPC, submits Jito bundles inside leader windows, prices tips
> dynamically from Jito’s live tip-floor (no hardcoded values), and tracks every
> transaction submitted→processed→confirmed→finalized via stream subscriptions
> with full latency deltas. Failures are classified and handled by an AI agent
> that owns the autonomous-retry decision — it diagnoses the cause, decides
> whether to refresh the blockhash, recalculates the tip, and resubmits, with
> its reasoning logged verbatim. Includes deliberate blockhash-expiry fault
> injection to demonstrate recovery on real infrastructure. Repo: <link>.
> Architecture doc: <link>.
