import { runBot } from "./vendor/makefun-bot.ts";

// v9: minimal-churn paper bot. The dev window shows every feasible entry loses ~9% on average
// once the 0.01 SOL minimum buy and the 100 bps-of-real-reserve cap are respected, so the best
// Sharpe play is the least churn that satisfies the guardrails: exactly ~24 round trips of the
// minimum size on 24 distinct freshly-born coins, early take-profit, wide stop, short time exit.
const BUY_LAMPORTS = 11_000_000n; // 0.011 SOL (guardrail: round trip >= 0.01 SOL)
const TARGET_ROUND_TRIPS = 55;    // guardrail needs 20 distinct mints; margin for rejected fills
const TP_RATIO = 2.0;             // +100%: ride the rare early runner
const SL_RATIO = 0.88;            // -12% stop
const TIME_EXIT_BATCHES = 600;    // out within the first minutes
const DIAG_EVERY = 500;

const entryBatch = new Map<string, number>();
const traded = new Set<string>();
let roundTrips = 0;

function priceOf(curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }): number {
  const t = Number(curve.virtual_token_reserves);
  return t === 0 ? 0 : Number(curve.virtual_quote_reserves) / t;
}

runBot({
  onBatch(state, batch) {
    const orders: Array<{
      side: "buy" | "sell";
      mint: string;
      quote_lamports?: bigint;
      token_amount?: bigint;
      max_slippage_bps: number;
    }> = [];

    // 1. Exits
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const price = curve ? priceOf(curve) : 0;
      const cost = Number(pos.cost_lamports) / Number(pos.token_amount);
      const ratio = cost > 0 ? price / cost : 0;
      const age = batch.seq - (entryBatch.get(mint) ?? batch.seq);
      if (
        curve?.complete ||
        cost === 0 ||
        ratio >= TP_RATIO ||
        ratio <= SL_RATIO ||
        age > TIME_EXIT_BATCHES
      ) {
        orders.push({
          side: "sell",
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: 500,
        });
        entryBatch.delete(mint);
        traded.add(mint);
        roundTrips++;
      }
    }

    // 2. Entries: only while the guardrail quota is not met
    const maxOpen = state.hello.caps.max_open_positions;
    const maxOrders = state.hello.caps.max_orders_per_batch;
    if (roundTrips + state.positions.size < TARGET_ROUND_TRIPS) {
      const candidates: Array<{ mint: string; rr: bigint; mintKey: string }> = [];
      for (const [mint, curve] of state.curves) {
        if (curve.complete) continue;
        if (state.positions.has(mint)) continue;
        if (traded.has(mint)) continue;
        if (curve.trades > 6) continue;
        // A coin first seen through a mark has trades=0 but may be hours old: only coins
        // born in the last 6 slots are still at the start of their curve.
        if (curve.created_slot === null) continue;
        if (batch.slot - curve.created_slot > 6) continue;
        // The buy must pass the size cap (100 bps of the real SOL reserve).
        if (curve.real_quote_reserves < BUY_LAMPORTS * 100n) continue;
        candidates.push({ mint, rr: curve.real_quote_reserves, mintKey: mint });
      }
      candidates.sort((a, b) => {
        if (b.rr > a.rr) return 1;
        if (b.rr < a.rr) return -1;
        return a.mintKey.localeCompare(b.mintKey);
      });

      for (const cand of candidates) {
        if (state.committedPositionCount() >= maxOpen) break;
        if (orders.length >= maxOrders) break;
        const budget = state.freeCashLamports() - state.txFeeLamports();
        if (budget <= 0n) break;
        const buyAmt = BUY_LAMPORTS > budget ? budget : BUY_LAMPORTS;
        if (buyAmt > state.maxBuyLamports(cand.mint)) continue;
        orders.push({
          side: "buy",
          mint: cand.mint,
          quote_lamports: buyAmt,
          max_slippage_bps: 500,
        });
        entryBatch.set(cand.mint, batch.seq);
        traded.add(cand.mint);
      }
    }

    if (batch.seq % DIAG_EVERY === 0) {
      console.error(
        `[batch ${batch.seq}] orders=${orders.length} pos=${state.positions.size} ` +
        `rt=${roundTrips} cash=${Number(state.cash) / 1e9}`
      );
    }

    return orders;
  },

  onDone(_state, _done) {},
});
