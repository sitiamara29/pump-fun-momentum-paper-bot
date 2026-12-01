import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Bot, BotState, Batch, OrdersResult, OrderInput } from './vendor/makefun-bot.ts';

interface MintData {
  birthSlot: number;
  reserves: bigint[];
}

class PfumpMomentumBot implements Bot {
  private mints = new Map<string, MintData>();
  private entrySlot = new Map<string, number>();
  private entryPrice = new Map<string, number>();
  private traded = new Set<string>();
  private roundTrips = 0;

  onBatch(state: BotState, batch: Batch): OrdersResult {
    const slot = batch.slot;
    const orders: OrderInput[] = [];

    // Track creation and trade events
    for (const ev of batch.events) {
      if (ev.event === 'CreateEvent') {
        if (!this.mints.has(ev.mint)) {
          this.mints.set(ev.mint, { birthSlot: ev.slot, reserves: [] });
        }
      } else if (ev.event === 'TradeEvent') {
        let data = this.mints.get(ev.mint);
        if (!data) {
          data = { birthSlot: ev.slot, reserves: [] };
          this.mints.set(ev.mint, data);
        }
        data.reserves.push(BigInt(ev.real_quote_reserves));
        if (data.reserves.length > 8) {
          data.reserves.shift();
        }
      }
    }

    // 1. Check exits for existing positions
    for (const [mint, pos] of state.positions.entries()) {
      const curve = state.curves.get(mint);
      const entS = this.entrySlot.get(mint) ?? (slot - 1);
      const age = slot - entS;
      let exit = false;

      if (!curve || curve.complete || age > 600) {
        exit = true;
      } else {
        const vq = BigInt(curve.virtual_quote_reserves);
        const vt = BigInt(curve.virtual_token_reserves);
        if (vt > 0n) {
          const curPrice = Number(vq) / Number(vt);
          const entPrice = this.entryPrice.get(mint) ?? curPrice;
          const ratio = curPrice / (entPrice > 0 ? entPrice : curPrice);
          if (ratio >= 2.2 || ratio <= 0.95) {
            exit = true;
          }
        }
      }

      if (exit && pos.token_amount > 0n) {
        if (!(curve && curve.complete && pos.token_amount === 0n)) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: pos.token_amount,
            max_slippage_bps: 500,
          });
          this.roundTrips++;
          this.traded.add(mint);
        }
      }
    }

    // 2. Check entries
    const maxOpen = state.hello.caps.max_open_positions;
    const committed = state.committedPositionCount();
    const availableSlots = maxOpen - committed;

    if (availableSlots > 0 && this.roundTrips < 45) {
      const txFee = state.txFeeLamports();
      const freeCash = state.freeCashLamports();
      const buySize = 40_000_000n; // 0.04 SOL

      if (freeCash > txFee + buySize) {
        const candidates: Array<{ mint: string; score: number }> = [];

        for (const [mint, data] of this.mints.entries()) {
          if (this.traded.has(mint)) continue;
          if (state.positions.has(mint)) continue;
          let pendingBuy = false;
          for (const p of state.pending.values()) {
            if (p.order.side === 'buy' && p.order.mint === mint) {
              pendingBuy = true;
              break;
            }
          }
          if (pendingBuy) continue;

          const age = slot - data.birthSlot;
          if (age > 120 || data.reserves.length < 4) continue;

          const len = data.reserves.length;
          const oldest = data.reserves[len - 4];
          const latest = data.reserves[len - 1];

          // >= 4 SOL (4e9 lamports) and real_quote_reserves >= 1.25x oldest of last 4
          if (latest >= 4_000_000_000n && oldest > 0n && latest >= (oldest * 125n) / 100n) {
            const score = Number(latest - oldest) / Number(oldest);
            candidates.push({ mint, score });
          }
        }

        // Strongest momentum first, tie-break by mint localeCompare ascending
        candidates.sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          return a.mint.localeCompare(b.mint);
        });

        for (const cand of candidates) {
          if (orders.filter(o => o.side === 'buy').length >= availableSlots) break;
          if (state.committedPositionCount() + orders.filter(o => o.side === 'buy').length >= maxOpen) break;

          if (state.maxBuyLamports(cand.mint) < 40_000_000n) continue;

          let quoteLamports = buySize;
          const maxBuy = state.maxBuyLamports(cand.mint);
          if (quoteLamports > maxBuy) quoteLamports = maxBuy;
          if (quoteLamports <= 0n) continue;

          if (state.freeCashLamports() - state.txFeeLamports() < quoteLamports) continue;

          orders.push({
            side: 'buy',
            mint: cand.mint,
            quote_lamports: quoteLamports,
            max_slippage_bps: 500,
          });

          this.entrySlot.set(cand.mint, slot);
          const curve = state.curves.get(cand.mint);
          if (curve && curve.virtual_token_reserves > 0n) {
            this.entryPrice.set(cand.mint, Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves));
          } else {
            this.entryPrice.set(cand.mint, 1.0);
          }
        }
      }
    }

    return orders;
  }
}

async function main() {
  await runBot(new PfumpMomentumBot());
}

main().catch((err) => {
  console.error('[bot] error:', err);
  process.exit(1);
});
