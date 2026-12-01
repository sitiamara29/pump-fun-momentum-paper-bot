import { runBot } from "./vendor/makefun-bot.ts";

// v18: momentum entry, 0.04 SOL stake, TP 2.2, longer time exit. Fresh pump.fun coins mostly bleed out; the few that pump show it
// as consecutive early buys that lift the real SOL reserve fast. Enter only coins whose
// reserve has grown sharply over their last few trades while still young, ride with a
// wide stop and high take-profit, and keep enough round trips flowing to clear the
// 20-coin guardrail. Deterministic: map iteration order comes from the event stream.
const BUY_LAMPORTS = 40_000_000n;
const TARGET_ROUND_TRIPS = 45;
const TP_RATIO = 2.2;
const SL_RATIO = 0.95;
const TIME_EXIT_BATCHES = 900;
const MAX_AGE_SLOTS = 120;
const GROWTH = 1.25; // reserve >= 1.25x its level 3 trades ago
const HISTORY = 4;
const DIAG_EVERY = 500;

/** Per mint: the last few real SOL reserves (oldest first) + age tracking. */
const hist = new Map<string, bigint[]>();
const firstSlot = new Map<string, number>();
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

    // Track reserve history and first-seen slots from this batch's events.
    for (const ev of batch.events) {
      if (ev.event === "CreateEvent") {
        if (!firstSlot.has(ev.mint)) firstSlot.set(ev.mint, batch.slot);
      } else if (ev.event === "TradeEvent") {
        const h = hist.get(ev.mint) ?? [];
        h.push(BigInt(ev.real_sol_reserves));
        if (h.length > HISTORY) h.shift();
        hist.set(ev.mint, h);
      }
    }

    // Exits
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

    // Entries
    const maxOpen = state.hello.caps.max_open_positions;
    const maxOrders = state.hello.caps.max_orders_per_batch;
    if (roundTrips + state.positions.size < TARGET_ROUND_TRIPS) {
      const candidates: Array<{ mint: string; mom: number; mintKey: string }> = [];
      for (const [mint, curve] of state.curves) {
        if (curve.complete) continue;
        if (state.positions.has(mint)) continue;
        if (traded.has(mint)) continue;
        if (curve.trades < 4) continue;
        const born = curve.created_slot ?? firstSlot.get(mint);
        if (born === null || born === undefined) continue;
        if (batch.slot - born > MAX_AGE_SLOTS) continue;
        const h = hist.get(mint);
        if (!h || h.length < HISTORY) continue;
        const base = h[0];
        if (base <= 0n) continue;
        const mom = Number(curve.real_quote_reserves) / Number(base);
        if (mom < GROWTH) continue;
        if (curve.real_quote_reserves < BUY_LAMPORTS * 100n) continue;
        candidates.push({ mint, mom, mintKey: mint });
      }
      // Strongest momentum first, then mint key for a total deterministic order.
      candidates.sort((a, b) => {
        if (b.mom > a.mom) return 1;
        if (b.mom < a.mom) return -1;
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
