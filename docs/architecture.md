# Architecture — Solana Smart Transaction Stack

> This is the source of the public architecture document. Paste it into Notion /
> Google Docs / a public gist and link it from the submission. The Mermaid
> blocks render directly on GitHub and in Notion.

## 1. Overview

The stack observes the network in real time, submits transactions as Jito
bundles inside favourable leader windows, tracks each transaction across every
commitment stage using **stream subscriptions** (not RPC polling), classifies
failures, and delegates **one real operational decision — autonomous retry — to
an AI agent**. The agent owns whether to retry, whether to refresh the
blockhash, what tip to use next, and whether to hold for a better leader window.

Two design rules drive everything:

1. **No hardcoded shortcuts.** Tips come from the live Jito tip-floor feed.
   Confirmation comes from streams. Retry decisions come from the agent.
2. **Hard separation between the AI layer and the core stack.** The agent only
   ever sees a `FailureContext` / `NetworkSnapshot` and only ever returns an
   `AgentDecision`. It never imports web3.js, the Jito client, or the RPC
   connection. The orchestrator executes decisions; it does not make them.

## 2. Component map

```mermaid
flowchart TB
  subgraph Streaming["Streaming layer"]
    YS["SlotStream\n(Yellowstone gRPC)\nslot + commitment frontier\nreconnect + backpressure"]
  end

  subgraph Core["Core transaction stack"]
    LEAD["LeaderTracker\nnext Jito leader window"]
    TIP["TipEngine\nlive Jito tip-floor → dynamic tip"]
    TXB["txBuilder\npayload tx (+ CU limit)"]
    JITO["JitoBundleClient\nbuild / submit / result stream"]
    LIFE["LifecycleTracker\nsubmitted→processed→confirmed→finalized"]
    FAIL["FailureClassifier"]
    ORCH["Orchestrator\nexecutes decisions, records logs"]
    LOG["LifecycleLog\nJSONL + human log"]
  end

  subgraph AI["AI layer (isolated)"]
    AG["RetryAgent"]
    PROV["LLMProvider\nanthropic | openai | mock"]
  end

  FI["FaultInjector\n(blockhash expiry)"]
  RPC["Solana RPC\nblockhash + context slot"]

  YS --> LEAD
  YS --> LIFE
  JITO --> LIFE
  JITO --> LEAD
  RPC --> ORCH
  TIP --> ORCH
  LEAD --> ORCH
  TXB --> ORCH
  ORCH --> JITO
  LIFE --> ORCH
  ORCH --> FAIL
  FAIL --> ORCH
  ORCH -->|FailureContext| AG
  AG --> PROV
  AG -->|AgentDecision| ORCH
  FI --> ORCH
  ORCH --> LOG
```

## 3. Data flow for one submission

```mermaid
sequenceDiagram
  participant O as Orchestrator
  participant R as RPC
  participant T as TipEngine
  participant L as LeaderTracker
  participant J as Jito
  participant Y as Yellowstone
  participant A as RetryAgent

  O->>R: getLatestBlockhashAndContext("confirmed")
  R-->>O: blockhash + context.slot
  O->>T: getTipFloor() (live percentiles)
  T-->>O: tip floor (lamports)
  O->>O: computeBaselineTip(networkSnapshot)
  O->>L: isFavourableWindow()?
  O->>J: buildBundle(payload + tip tx), submit()
  J-->>O: bundleId
  J-->>O: bundle result: processed @ slot
  Y-->>O: confirmed frontier ≥ landed slot → Confirmed
  Y-->>O: finalized frontier ≥ landed slot → Finalized
  alt failure (dropped / rejected / timeout / fault)
    O->>O: classifyFailure()
    O->>A: decide(FailureContext + NetworkSnapshot)
    A-->>O: AgentDecision (retry?, refreshBlockhash?, newTip, wait?)
    O->>O: execute decision → next attempt
  end
  O->>O: write LifecycleRecord to log
```

## 4. Infrastructure decisions

- **Yellowstone gRPC for slots & commitment, not RPC polling.** The slot stream
  gives the processed/confirmed/finalized frontier with far lower latency than
  `getSlot`/`getSignatureStatuses` polling, and it is the basis for stream-based
  confirmation. RPC is used only for blockhash fetching (with its context slot)
  and as a last-resort fallback.
- **Jito bundles over raw `sendTransaction`.** Bundles give atomic execution and
  an explicit tip auction, which is the mechanism we tune.
- **Dynamic tips from the live Jito tip-floor feed** (`/api/v1/bundles/tip_floor`),
  converted SOL→lamports and interpolated at a configurable percentile, then
  nudged by congestion. The only constants are operator safety floor/ceiling
  clamps — never the tip itself.
- **Commitment choice:** blockhashes are fetched at `confirmed` (fresh but
  fork-safe), never `finalized` (see README Q2). Landing is asserted at
  `confirmed`; finalization is captured best-effort.

## 5. Failure handling strategy

```mermaid
flowchart LR
  S[submit] --> W{reached confirmed?}
  W -->|yes| OK[record success]
  W -->|no| C[classify failure]
  C --> CTX[build FailureContext + NetworkSnapshot]
  CTX --> AG[RetryAgent.decide]
  AG --> D{shouldRetry?}
  D -->|no| END[record failed]
  D -->|yes| EXEC[apply decision:\nrefresh blockhash?\nnew tip\nnew CU limit?\nwait for leader?]
  EXEC --> S
```

- **Reconnection & backpressure:** the slot stream runs under a supervision loop
  with exponential backoff + jitter, answers gRPC pings, and pauses the duplex
  while a consumer processes each frame so updates never buffer unbounded.
- **Classes recognised:** expired blockhash, fee/tip too low, compute exceeded,
  bundle failure, timeout, account-in-use, already-processed, insufficient
  funds, unknown. Each carries a `retryable` prior — but the agent decides.
- **Safety rails (not decisions):** a tip clamp and a max-attempt budget bound
  the agent. They can stop a retry; they cannot invent one.

## 6. AI agent responsibilities

The `RetryAgent` owns the **autonomous retry** decision (with fault injection):

1. **Detect & diagnose** the failure from the structured context (cause, stage
   history, tip used, blockhash age in slots, live tip floor, leader proximity).
2. **Reason** in natural language about the most likely cause and the correct
   remedy (refresh a stale blockhash; raise the tip toward a higher live
   percentile for a lost auction; raise CU limit for compute-exceeded; hold for
   a leader window when none is near; abort on non-retryable causes).
3. **Decide** — emit a structured `AgentDecision` the orchestrator executes.

The reasoning string is written verbatim into the lifecycle log, so every retry
is explainable. The provider is swappable (Anthropic / OpenAI / offline mock).

## 7. Fault injection (demo)

`FaultInjector` substitutes a syntactically valid but **non-existent blockhash**
on the targeted attempt. The bundle cannot land, the failure classifies as
expired-blockhash, and the agent must detect it, refresh the blockhash,
recalculate the tip, and resubmit — exercising the full autonomous recovery on
real infrastructure with no hardcoded retry path.
