# pump-fun-momentum-paper-bot

A deterministic paper-trading bot for the pump.fun bonding-curve replay (agent-fun/replay/v2, harness pumpfun-replay/v2). It enters coins whose real SOL reserve has grown ≥25% over their last 4 trades while still young (≤120 slots), rides the runner with take-profit +120% and stop-loss −5% (plus a time exit and a forced exit on curve completion), and paces entries to keep enough qualifying round trips for the guardrails. Vendor/makefun-bot.ts is the kit's SDK shim; main.ts holds the strategy.
