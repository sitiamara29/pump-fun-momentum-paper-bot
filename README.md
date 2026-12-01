# Make.fun Six-Hour Paper Trading Sprint Strategy

This repository implements a high-performance momentum trading bot for the make.fun paper-trading competition (`u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05`).

## Strategy Overview
- **Momentum Discovery**: Tracks young bonding curve mints ($\le 150$ slots old) and measures SOL reserve expansion over recent trades. Mints showing $\ge 20\%$ reserve growth across their last 4 trades are selected as momentum candidates.
- **Deterministic Prioritization**: Candidates are sorted strictly by growth rate descending, with a base58 mint string tie-break to ensure 100% determinism.
- **Position Sizing & Risk Control**: Sizes entries conservatively (~0.035 SOL) within max position limits, enforces stop-loss and time-outs (500 batches), and automatically exits completed or untracked curves.
