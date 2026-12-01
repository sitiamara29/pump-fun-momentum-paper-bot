import { runBot } from "./vendor/makefun-bot.ts";

// v10: tighter risk control around the v9 chassis. Fees dominate on this replay, so
// the goal is few round trips that each lose as little as possible while keeping
// enough winners: tighter stop (-4%), lower take-profit (+60%), faster time exit.
const BUY_LAMPORTS = 11_000_000n;
const TARGET_ROUND_TRIPS = 34;
const TP_RATIO = 1.6;
const SL_RATIO = 0.96;
const TIME_EXIT_BATCHES = 300;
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
        orders.push({ side: "sell", mint, token_amount: pos.token_amount, max_slippage_bps: 500 });
        entryBatch.delete(mint);
        traded.add(mint);
        roundTrips++;
      }
    }

    const maxOpen = state.hello.caps.max_open_positions;
    const maxOrders = state.hello.caps.max_orders_per_batch;
    if (roundTrips + state.positions.size < TARGET_ROUND_TRIPS) {
      const candidates: Array<{ mint: string; rr: bigint; mintKey: string }> = [];
      for (const [mint, curve] of state.curves) {
        if (curve.complete) continue;
        if (state.positions.has(mint)) continue;
        if (traded.has(mint)) continue;
        if (curve.trades > 6) continue;
        if (curve.created_slot === null) continue;
        if (batch.slot - curve.created_slot > 6) continue;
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
        orders.push({ side: "buy", mint: cand.mint, quote_lamports: buyAmt, max_slippage_bps: 500 });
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
