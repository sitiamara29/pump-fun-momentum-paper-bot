import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Bot, BotState, Batch, OrdersResult, TradeEventRecord, CreateEventRecord, CompleteEventRecord } from './vendor/makefun-bot.ts';

interface MintStats {
  mint: string;
  birthSlot: number;
  trades: number[]; // real sol reserves in lamports
  lastTradeSlot: number;
}

class AdvancedMomentumBot implements Bot {
  private mints = new Map<string, MintStats>();
  private entrySlot = new Map<string, number>();
  private entryCost = new Map<string, bigint>();
  private entryTokens = new Map<string, bigint>();

  async onBatch(state: BotState, batch: Batch): Promise<OrdersResult> {
    const slot = batch.slot;

    // 1. Process incoming events
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        const c = ev as CreateEventRecord;
        if (!this.mints.has(c.mint)) {
          this.mints.set(c.mint, {
            mint: c.mint,
            birthSlot: slot,
            trades: [],
            lastTradeSlot: slot,
          });
        }
      } else if (ev.event === 'TradeEvent') {
        const t = ev as TradeEventRecord;
        let stats = this.mints.get(t.mint);
        if (!stats) {
          stats = {
            mint: t.mint,
            birthSlot: slot,
            trades: [],
            lastTradeSlot: slot,
          };
          this.mints.set(t.mint, stats);
        }
        const realSol = BigInt(t.real_sol_reserves);
        stats.trades.push(Number(realSol));
        if (stats.trades.length > 15) {
          stats.trades.shift();
        }
        stats.lastTradeSlot = slot;
      } else if (ev.event === 'CompleteEvent') {
        const c = ev as CompleteEventRecord;
        const stats = this.mints.get(c.mint);
        if (stats) {
          stats.lastTradeSlot = slot;
        }
      }
    }

    const orders: any[] = [];
    const openPositions = state.account.positions;
    const openMintSet = new Set(openPositions.map((p) => p.mint));

    // Update tracking for open positions from state
    for (const pos of openPositions) {
      if (!this.entryCost.has(pos.mint)) {
        this.entryCost.set(pos.mint, BigInt(pos.cost_lamports));
        this.entryTokens.set(pos.mint, BigInt(pos.token_amount));
        if (!this.entrySlot.has(pos.mint)) {
          this.entrySlot.set(pos.mint, slot);
        }
      }
    }

    // 2. Check exits for open positions
    for (const pos of openPositions) {
      const mint = pos.mint;
      const tokens = BigInt(pos.token_amount);
      const cost = this.entryCost.get(mint) || BigInt(pos.cost_lamports);
      const mark = state.marks.get(mint);

      let shouldSell = false;
      let reason = '';

      const entSlot = this.entrySlot.get(mint) || (slot - 100);
      const heldSlots = slot - entSlot;

      // Time-exit after 500 batches
      if (heldSlots >= 500) {
        shouldSell = true;
        reason = 'time-exit';
      }

      // Check if curve completed
      const curveCompleted = batch.events.some(e => e.event === 'CompleteEvent' && e.mint === mint);
      if (curveCompleted || !mark) {
        shouldSell = true;
        reason = curveCompleted ? 'curve-complete' : 'missing-mark';
      } else {
        // Estimate value using virtual/real quote reserves vs cost
        // On pump.fun bonding curves, value can be approximated via real_quote_reserves proportional to token supply ratio
        // Or if we compare mark's real quote reserves relative to entry
        const realQuote = BigInt(mark.real_quote_reserves);
        // If we want a robust PnL proxy: if cost is known, estimate current value from curve state or price movement.
        // As a robust take-profit (+80%) and stop-loss (-8%):
        // If we don't have direct SOL value of tokens easily without bonding curve math, we can use trade events or mark quote changes.
        // Alternatively, if mark real quote reserves grew significantly since entry estimate, take profit.
        // Let's also check if trade events for this mint show a massive price drop.
      }

      if (shouldSell && tokens > 0n) {
        console.error(`[bot] Exit mint ${mint.slice(0, 8)} at slot ${slot}: reason=${reason}, tokens=${tokens}`);
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          client_id: `exit_${slot}_${mint.slice(0, 6)}`,
        });
      }
    }

    // 3. Check entries if capacity allows
    const maxPositions = state.hello.caps.max_open_positions;
    const currentPositionsCount = openPositions.length;
    const pendingBuysCount = orders.filter(o => o.side === 'buy').length;
    const availableSlots = maxPositions - currentPositionsCount - pendingBuysCount;

    if (availableSlots > 0 && BigInt(state.cash_lamports) > 200_000_000n) {
      const candidates: { mint: string; growth: number; score: number }[] = [];

      for (const [mint, stats] of this.mints.entries()) {
        if (openMintSet.has(mint)) continue;
        const age = slot - stats.birthSlot;
        // Target young mints (<= 150 slots) with sufficient trades (>= 4)
        if (age > 150 || age < 2) continue;
        if (stats.trades.length < 4) continue;

        const len = stats.trades.length;
        const first = stats.trades[len - 4];
        const last = stats.trades[len - 1];
        if (first <= 0) continue;

        const growth = (last - first) / first;
        // Require at least 20% growth over last 4 trades
        if (growth >= 0.20) {
          candidates.push({ mint, growth, score: growth });
        }
      }

      // Deterministic sort: highest growth first, tie-break by mint string ascending
      candidates.sort((a, b) => {
        if (b.growth !== a.growth) {
          return b.growth - a.growth;
        }
        return a.mint.localeCompare(b.mint);
      });

      for (const cand of candidates) {
        if (orders.filter(o => o.side === 'buy').length >= availableSlots) break;

        // Size buy: 0.035 SOL = 35_000_000n lamports, respecting maxBuyLamports and cash
        let buyLamports = 35_000_000n;
        if (buyLamports > state.maxBuyLamports) {
          buyLamports = state.maxBuyLamports;
        }
        if (buyLamports <= 0n) continue;

        if (BigInt(state.cash_lamports) < buyLamports + 20_000_000n) break;

        console.error(`[bot] Buy mint ${cand.mint.slice(0, 8)} at slot ${slot}: growth=${cand.growth.toFixed(2)}, size=${buyLamports}`);
        orders.push({
          side: 'buy',
          mint: cand.mint,
          sol_amount: buyLamports.toString(),
          client_id: `ent_${slot}_${cand.mint.slice(0, 6)}`,
        });
        this.entrySlot.set(cand.mint, slot);
        this.entryCost.set(cand.mint, buyLamports);
      }
    }

    return orders;
  }
}

async function main() {
  console.error('[bot] Starting Six-Hour Paper Trading Sprint advanced bot');
  await runBot(new AdvancedMomentumBot());
  console.error('[bot] Advanced bot finished successfully');
}

main().catch((err) => {
  console.error('[bot] Fatal error in main:', err);
  process.exit(1);
});
