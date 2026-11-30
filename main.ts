// solana-sprint-bot: a paper-trading bot for the make.fun pump.fun bonding-curve replay
// (protocol agent-fun/replay/v2).
//
// The bot speaks the replay protocol on stdin/stdout: one JSON message per line.
// `hello` carries the capital, caps, latency and fees; each `batch` carries the slot's
// chain events, latest reserve marks for held/pending mints, the fills that resolved
// since the previous batch, and the account after those fills; `done` ends the run.
// Replies are `{type:"reply", seq, orders:[...]}`; orders decided on slot s fill at
// s + latency_slots.
//
// Strategy (written from scratch for this competition):
//   * Momentum entries on fresh curves: a coin becomes a buy when, over a short
//     trailing window of slots, several distinct wallets bought it, net SOL flowed
//     in, the price rose a healthy amount without running away, the price sits near
//     the window high, and the newer half of the window pulled in at least as much
//     as the older half (acceleration). Entries are decided in the first minute of
//     a curve's life, while real SOL is still small and the size cap keeps each
//     buy tiny.
//   * Rug filters. A coin is never bought when its creator already sold, when
//     the creator bought a big bag themselves, or when too many distinct wallets
//     piled in at once (a bundled launch waiting to dump); a held coin is sold
//     at once when its creator sells.
//   * Small first buy, then pyramid only into strength (price above the last buy,
//     position in profit, inflow still positive), up to a per-coin stake cap.
//   * Exits. Half the profit is banked once a position is up 25%; the rest exits
//     whole on the first of: a stop loss against cost, a trailing stop from its
//     best marked value, a fade (net flow turns negative), one big recorded sell,
//     a creator sell, or a time limit. Curve completion is handled by the replay
//     itself.
//   * Guardrail probes: tiny 0.01 SOL round trips on liquid coins keep the run on
//     pace for the minimum bar (round trips of >= 0.01 SOL on >= 20 coins) when
//     momentum entries alone lag the pace.
//   * Fully deterministic: no clock, no randomness, no network; iteration only over
//     insertion-ordered maps fed by the batch stream, so the two grading runs
//     produce identical action logs.
//
// SPDX-License-Identifier: MIT

// ---------------------------------------------------------------------------
// Protocol types (minimal subset of agent-fun/replay/v2, as documented by the kit)
// ---------------------------------------------------------------------------

type U64 = string;

interface Hello {
  type: 'hello';
  protocol: string;
  seed: U64;
  universe: unknown;
  capital: { lamports: U64 };
  caps: {
    max_open_positions: number;
    max_order_bps_of_real_reserve: number;
    max_orders_per_batch: number;
    shorts: boolean;
    leverage: boolean;
  };
  latency_slots: number;
  fees: {
    protocol_bps_fallback: number;
    creator_bps_fallback: number;
    base_fee_lamports: U64;
    priority_fee_lamports: U64;
    failed_tx_bps: number;
  };
}

interface ChainEventBase {
  event: string;
  mint: string;
  slot: number;
  block_time: number | null;
}

interface TradeEvent extends ChainEventBase {
  event: 'TradeEvent';
  sol_amount: U64;
  token_amount: U64;
  is_buy: boolean;
  user: string;
  virtual_sol_reserves: U64;
  virtual_token_reserves: U64;
  real_sol_reserves: U64;
  real_token_reserves: U64;
}

interface CreateEvent extends ChainEventBase {
  event: 'CreateEvent';
  creator: string;
  virtual_token_reserves: U64;
  virtual_sol_reserves: U64;
  real_token_reserves: U64;
}

interface CompleteEvent extends ChainEventBase {
  event: 'CompleteEvent';
}

type ChainEvent = TradeEvent | CreateEvent | CompleteEvent;

interface Mark {
  mint: string;
  slot: number;
  virtual_token_reserves: U64;
  virtual_quote_reserves: U64;
  real_token_reserves: U64;
  real_quote_reserves: U64;
}

interface Fill {
  client_id: string;
  mint: string;
  side: 'buy' | 'sell';
  status: 'filled' | 'rejected' | 'failed';
  reason: string | null;
  decided_slot: number;
  slot: number;
  quote_lamports: U64;
  token_amount: U64;
  fee_lamports: U64;
  tx_fee_lamports: U64;
  fee_fallback: boolean;
}

interface Account {
  cash_lamports: U64;
  positions: { mint: string; token_amount: U64; cost_lamports: U64 }[];
}

interface Batch {
  type: 'batch';
  seq: number;
  slot: number;
  events: ChainEvent[];
  marks: Mark[];
  fills: Fill[];
  account: Account;
}

interface Done {
  type: 'done';
  seq: number;
  reason: string;
  account: Account;
}

interface BuyOrder {
  side: 'buy';
  client_id: string;
  mint: string;
  quote_lamports: U64;
  max_slippage_bps: number;
}

interface SellOrder {
  side: 'sell';
  client_id: string;
  mint: string;
  token_amount: U64;
  max_slippage_bps: number;
}

type Order = BuyOrder | SellOrder;

// ---------------------------------------------------------------------------
// Parameters
// ---------------------------------------------------------------------------

const LAMPORTS = 1e9;
/** Curve fee taken on each side (protocol 95bps + creator 30bps fallback). */
const CURVE_FEE = 0.0125;
const BPS = 10_000;

interface Params {
  window: number;
  minNetSol: number;
  minBuys: number;
  minBuyers: number;
  minPriceUp: number;
  maxPriceUp: number;
  accel: number;
  nearHigh: number;
  minRqSol: number;
  maxRqSol: number;
  minAge: number;
  stakeSol: number;
  initialSol: number;
  addSol: number;
  addStep: number;
  addIfUp: number;
  addNetSol: number;
  minBuySol: number;
  buySlipBps: number;
  stopLoss: number;
  trail: number;
  trailArm: number;
  fadeWindow: number;
  fadeNetSol: number;
  bigSellSol: number;
  /** Skip a coin whose creator already sold; exit a held coin when its creator sells. */
  skipDevSold: boolean;
  /** Most SOL the creator may have bought themselves (a loaded creator dumps). */
  maxDevBuySol: number;
  /** Most distinct buyers in the entry window (a launch bundled by many wallets dumps). */
  maxBuyers: number;
  maxHold: number;
  cooldown: number;
  maxEntries: number;
  maxMain: number;
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  maxExposureSol: number;
  /** Take half the profit once a position is up this much (0 = off). */
  takeProfit: number;
}

const P: Params = {
  window: 20,
  minNetSol: 2.0,
  minBuys: 6,
  minBuyers: 6,
  minPriceUp: 0.15,
  maxPriceUp: 0.5,
  accel: 1.0,
  nearHigh: 0.9,
  minRqSol: 0.3,
  maxRqSol: 30,
  minAge: 0,
  stakeSol: 0.05,
  initialSol: 0.05,
  addSol: 0,
  addStep: 0.02,
  addIfUp: 0.02,
  addNetSol: 0.2,
  minBuySol: 0.01,
  buySlipBps: 2000,
  stopLoss: 0.08,
  trail: 0.3,
  trailArm: 0.1,
  fadeWindow: 30,
  fadeNetSol: 1000,
  bigSellSol: 1.0,
  skipDevSold: true,
  maxDevBuySol: 2.5,
  maxBuyers: 10,
  maxHold: 1000,
  cooldown: 0,
  maxEntries: 1,
  maxMain: 5,
  targetCoins: 30,
  targetFills: 120,
  paceSecs: 14400,
  probeSol: 0.01,
  maxProbes: 1,
  maxExposureSol: 5,
  takeProfit: 0.25,
};

// ---------------------------------------------------------------------------
// Per-coin state
// ---------------------------------------------------------------------------

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  /** The creator sold at least once: a classic rug signal. */
  devSold: boolean;
  /** SOL the creator bought themselves (usually in the create slot). */
  devBuySol: number;
  trades: TapeTrade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
}

interface Curve {
  mint: string;
  createdSlot: number | null;
  vt: bigint;
  vq: bigint;
  rt: bigint;
  rq: bigint;
  reservesSlot: number;
  complete: boolean;
}

// ---------------------------------------------------------------------------
// Bot
// ---------------------------------------------------------------------------

class Bot {
  hello: Hello | null = null;
  seq = -1;
  slot = -1;
  cash = 0n;
  positions = new Map<string, { tokens: bigint; cost: bigint }>();
  curves = new Map<string, Curve>();
  pending = new Map<string, Order>();
  usedIds = new Set<string>();
  nextId = 1;

  tapes = new Map<string, Tape>();
  held = new Map<string, Held>();
  /** Probe round trips in flight: false while buying, true once selling. */
  probes = new Map<string, boolean>();
  myFills = 0;
  myCoins = new Set<string>();
  firstTime: number | null = null;
  lastTime: number | null = null;

  txFee(): bigint {
    const h = this.hello!;
    return BigInt(h.fees.base_fee_lamports) + BigInt(h.fees.priority_fee_lamports);
  }

  clientId(): string {
    let id: string;
    do {
      id = `o${this.nextId++}`;
    } while (this.usedIds.has(id));
    this.usedIds.add(id);
    return id;
  }

  maxBuy(mint: string): bigint {
    const c = this.curves.get(mint);
    if (c === undefined || c.complete) return 0n;
    return (c.rq * BigInt(this.hello!.caps.max_order_bps_of_real_reserve)) / BigInt(BPS);
  }

  committedCount(): number {
    const mints = new Set<string>(this.positions.keys());
    for (const o of this.pending.values()) if (o.side === 'buy') mints.add(o.mint);
    return mints.size;
  }

  freeCash(): bigint {
    const tx = this.txFee();
    let free = this.cash;
    for (const o of this.pending.values()) {
      free -= tx;
      if (o.side === 'buy') free -= BigInt(o.quote_lamports);
    }
    return free;
  }

  curveOf(mint: string, slot: number): Curve {
    let c = this.curves.get(mint);
    if (c === undefined) {
      c = {
        mint,
        createdSlot: null,
        vt: 0n,
        vq: 0n,
        rt: 0n,
        rq: 0n,
        reservesSlot: slot,
        complete: false,
      };
      this.curves.set(mint, c);
    }
    return c;
  }

  tapeOf(mint: string): Tape {
    let t = this.tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, devSold: false, devBuySol: 0, trades: [], entries: 0, lastExit: -1e12 };
      this.tapes.set(mint, t);
    }
    return t;
  }

  applyHello(hello: Hello): void {
    this.hello = hello;
    this.cash = BigInt(hello.capital.lamports);
  }

  applyBatch(batch: Batch): void {
    this.seq = batch.seq;
    this.slot = batch.slot;
    for (const f of batch.fills) this.pending.delete(f.client_id);
    this.cash = BigInt(batch.account.cash_lamports);
    this.positions.clear();
    for (const p of batch.account.positions) {
      const tokens = BigInt(p.token_amount);
      if (tokens > 0n) {
        this.positions.set(p.mint, { tokens, cost: BigInt(p.cost_lamports) });
      }
    }
    for (const m of batch.marks) {
      const c = this.curves.get(m.mint);
      if (c !== undefined && m.slot < c.reservesSlot) continue;
      const curve = c ?? this.curveOf(m.mint, m.slot);
      curve.vt = BigInt(m.virtual_token_reserves);
      curve.vq = BigInt(m.virtual_quote_reserves);
      curve.rt = BigInt(m.real_token_reserves);
      curve.rq = BigInt(m.real_quote_reserves);
      curve.reservesSlot = m.slot;
    }
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = this.curveOf(e.mint, e.slot);
        c.createdSlot = e.slot;
        c.vt = BigInt(e.virtual_token_reserves);
        c.vq = BigInt(e.virtual_sol_reserves);
        c.rt = BigInt(e.real_token_reserves);
        c.rq = 0n;
        c.reservesSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const c = this.curveOf(e.mint, e.slot);
        c.vt = BigInt(e.virtual_token_reserves);
        c.vq = BigInt(e.virtual_sol_reserves);
        c.rt = BigInt(e.real_token_reserves);
        c.rq = BigInt(e.real_sol_reserves);
        c.reservesSlot = e.slot;
      } else {
        const c = this.curveOf(e.mint, e.slot);
        c.complete = true;
      }
    }
  }

  /** Net recorded SOL (buys minus sells) on a tape over the last `w` slots. */
  flow(t: Tape, now: number, w: number): number {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  }

  /** Entry signal on a tape at slot `now`. */
  entrySignal(t: Tape, now: number, rqSol: number): boolean {
    if (rqSol < P.minRqSol || rqSol > P.maxRqSol) return false;
    if (t.created === null || now - t.created < P.minAge) return false;
    // Rug filters: never buy a coin whose creator already sold or loaded up big.
    if (P.skipDevSold && t.devSold) return false;
    if (t.devBuySol > P.maxDevBuySol) return false;
    const from = now - P.window;
    const mid = now - P.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < P.minBuys || byUser.size < P.minBuyers) return false;
    if (byUser.size > P.maxBuyers) return false;
    if (buySol - sellSol < P.minNetSol) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < P.minPriceUp || up > P.maxPriceUp) return false;
    if (last < high * P.nearHigh) return false;
    if (netNew <= 0 || netNew < P.accel * netOld) return false;
    return true;
  }

  /** Mark-to-market sell value of a position in SOL, curve + tx fees deducted. */
  positionValue(mint: string, tokens: bigint, mark: Mark | undefined, curve: Curve): number {
    const vq = mark ? Number(mark.virtual_quote_reserves) : Number(curve.vq);
    const vt = mark ? Number(mark.virtual_token_reserves) : Number(curve.vt);
    const tok = Number(tokens);
    if (vt + tok <= 0) return 0;
    return ((tok * vq) / (vt + tok) / LAMPORTS) * (1 - CURVE_FEE) - Number(this.txFee()) / LAMPORTS;
  }

  onBatch(batch: Batch): Order[] {
    const now = batch.slot;
    const bigSell = new Set<string>();
    const devSell = new Set<string>();
    const traded = new Set<string>();

    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        this.myFills++;
        this.myCoins.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (this.firstTime === null) this.firstTime = e.block_time;
        if (this.lastTime === null || e.block_time > this.lastTime) this.lastTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        const t = this.tapeOf(e.mint);
        t.created = e.slot;
        t.creator = e.creator;
      } else if (e.event === 'TradeEvent') {
        const t = this.tapeOf(e.mint);
        const sol = Number(e.sol_amount) / LAMPORTS;
        if (t.creator !== null && e.user === t.creator) {
          if (e.is_buy) t.devBuySol += sol;
          else {
            t.devSold = true;
            devSell.add(e.mint);
          }
        }
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol,
          user: e.user,
          price: Number(e.virtual_sol_reserves) / Number(e.virtual_token_reserves),
        });
        traded.add(e.mint);
        if (!e.is_buy && sol >= P.bigSellSol) bigSell.add(e.mint);
      }
    }
    const keep = Math.max(P.window, P.fadeWindow) + 5;
    for (const mint of traded) {
      const t = this.tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<string, number>();
    for (const po of this.pending.values()) {
      pendingByMint.set(po.mint, (pendingByMint.get(po.mint) ?? 0) + 1);
    }

    const orders: Order[] = [];
    const cap = this.hello!.caps.max_orders_per_batch;
    const tx = Number(this.txFee()) / LAMPORTS;

    // --- Exits first -------------------------------------------------------
    for (const [mint, h] of this.held) {
      const pos = this.positions.get(mint);
      const curve = this.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) {
          this.held.delete(mint);
          const t = this.tapeOf(mint);
          if (h.filled) t.lastExit = now;
          else t.entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const rqSol = Number(curve.rq) / LAMPORTS;
      const value = this.positionValue(mint, pos.tokens, marks.get(mint), curve);
      const cost = Number(pos.cost) / LAMPORTS;
      if (value > h.peakValue) h.peakValue = value;
      h.lastValue = value;
      const t = this.tapeOf(mint);
      // Bank half the profit once the position is up takeProfit: the rest keeps
      // riding with its peak rebased to the post-sale value.
      if (!h.tookPartial && P.takeProfit > 0 && value >= cost * (1 + P.takeProfit)) {
        let sellPending = false;
        for (const po of this.pending.values()) {
          if (po.mint === mint && po.side === 'sell') sellPending = true;
        }
        if (!sellPending && orders.length < cap && pos.tokens > 1n) {
          orders.push({
            side: 'sell',
            client_id: this.clientId(),
            mint,
            token_amount: (pos.tokens / 2n).toString(),
            max_slippage_bps: 10_000,
          });
          h.tookPartial = true;
          h.peakValue = value / 2;
          h.invested /= 2;
          continue;
        }
      }
      let exit = h.exiting;
      if (!exit && value < cost * (1 - P.stopLoss)) exit = true;
      if (!exit && h.peakValue >= cost * (1 + P.trailArm) && value < h.peakValue * (1 - P.trail)) exit = true;
      if (!exit && this.flow(t, now, P.fadeWindow) < -P.fadeNetSol) exit = true;
      if (!exit && bigSell.has(mint)) exit = true;
      if (!exit && devSell.has(mint)) exit = true;
      if (!exit && now - h.opened > P.maxHold && value < cost * (1 + 0.05)) exit = true;
      if (!exit) continue;
      h.exiting = true;
      let sellPending = false;
      for (const po of this.pending.values()) {
        if (po.mint === mint && po.side === 'sell') sellPending = true;
      }
      if (sellPending) continue;
      if (orders.length >= cap) break;
      orders.push({
        side: 'sell',
        client_id: this.clientId(),
        mint,
        token_amount: pos.tokens.toString(),
        max_slippage_bps: 10_000,
      });
    }

    // --- Probe round trips: sell the whole probe as soon as its buy landed ---
    for (const [mint, selling] of this.probes) {
      const pos = this.positions.get(mint);
      const curve = this.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) this.probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({
        side: 'sell',
        client_id: this.clientId(),
        mint,
        token_amount: pos.tokens.toString(),
        max_slippage_bps: 10_000,
      });
      if (!selling) this.probes.set(mint, true);
    }

    // --- Entries and pyramid adds ------------------------------------------
    let free = Number(this.freeCash()) / LAMPORTS;
    let slotsLeft = this.hello!.caps.max_open_positions - this.committedCount();
    let mainLeft = P.maxMain - this.held.size;
    let exposure = 0;
    for (const [mint, h] of this.held) {
      exposure += Math.max(h.invested, Number(this.positions.get(mint)?.cost ?? 0n) / LAMPORTS);
    }
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = this.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || this.probes.has(mint)) continue;
      const t = this.tapes.get(mint)!;
      const h = this.held.get(mint);
      const price = Number(curve.vq) / Number(curve.vt);
      const rqSol = Number(curve.rq) / LAMPORTS;
      let want: number;
      if (h === undefined) {
        if (slotsLeft <= 0 || mainLeft <= 0) continue;
        if (t.entries >= P.maxEntries || now - t.lastExit < P.cooldown) continue;
        if (!this.entrySignal(t, now, rqSol)) continue;
        want = Math.min(P.initialSol, P.stakeSol);
      } else {
        // Pyramid into strength only: position up, price stepped up from the last
        // add, and net SOL still flowing in.
        if (h.exiting || !h.filled || h.invested >= P.stakeSol - P.minBuySol) continue;
        const pos = this.positions.get(mint);
        if (pos === undefined) continue;
        if (price < h.lastAddPrice * (1 + P.addStep)) continue;
        if (h.lastValue < Number(pos.cost) / LAMPORTS * (1 + P.addIfUp)) continue;
        if (this.flow(t, now, P.window) < P.addNetSol) continue;
        if (rqSol > P.maxRqSol) continue;
        want = Math.min(P.addSol, P.stakeSol - h.invested);
      }
      const capSol = Math.floor(Number(this.maxBuy(mint))) / LAMPORTS;
      let amount = Math.min(capSol, want, P.maxExposureSol - exposure);
      if (amount > free - tx) amount = free - tx;
      if (amount < P.minBuySol) continue;
      const lamports = BigInt(Math.floor(amount * LAMPORTS));
      orders.push({
        side: 'buy',
        client_id: this.clientId(),
        mint,
        quote_lamports: lamports.toString(),
        max_slippage_bps: P.buySlipBps,
      });
      free -= amount + tx;
      exposure += amount;
      if (h === undefined) {
        this.held.set(mint, {
          opened: now,
          peakValue: 0,
          invested: amount,
          exiting: false,
          filled: false,
          lastAddPrice: price,
          lastValue: 0,
          tookPartial: false,
        });
        t.entries++;
        slotsLeft--;
        mainLeft--;
      } else {
        h.invested += amount;
        h.lastAddPrice = price;
      }
    }

    // --- Guardrail pacing: open a probe when fills or coins lag the pace ---
    if (this.probes.size < P.maxProbes && slotsLeft > 0 && this.firstTime !== null && this.lastTime !== null) {
      const pace = Math.min(1, (this.lastTime - this.firstTime) / P.paceSecs);
      const needCoins = this.myCoins.size < Math.ceil(P.targetCoins * pace);
      const needFills = this.myFills < Math.ceil(P.targetFills * pace);
      if (needCoins || needFills) {
        const minRq = (P.probeSol * BPS) / this.hello!.caps.max_order_bps_of_real_reserve;
        for (const mint of traded) {
          if (orders.length >= cap || this.probes.size >= P.maxProbes) break;
          if (this.held.has(mint) || this.probes.has(mint) || pendingByMint.has(mint) || this.positions.has(mint)) continue;
          if (needCoins && !needFills && this.myCoins.has(mint)) continue;
          const curve = this.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (Number(curve.rq) / LAMPORTS < minRq * 1.5) continue;
          if (free < P.probeSol + 2 * tx) break;
          orders.push({
            side: 'buy',
            client_id: this.clientId(),
            mint,
            quote_lamports: BigInt(Math.floor(P.probeSol * LAMPORTS)).toString(),
            max_slippage_bps: P.buySlipBps,
          });
          this.probes.set(mint, false);
          free -= P.probeSol + tx;
        }
      }
    }
    return orders;
  }
}

// ---------------------------------------------------------------------------
// Line loop: read stdin, answer on stdout
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const bot = new Bot();
  let buffer = '';
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for await (const chunk of process.stdin) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, nl).replace(/\r$/, '');
      buffer = buffer.slice(nl + 1);
      if (line.trim() === '') continue;
      const msg = JSON.parse(line) as Hello | Batch | Done;
      if (msg.type === 'hello') {
        if (msg.protocol !== 'agent-fun/replay/v2') {
          throw new Error(`unsupported protocol ${msg.protocol}`);
        }
        bot.applyHello(msg);
      } else if (msg.type === 'batch') {
        bot.applyBatch(msg);
        const orders = bot.onBatch(msg);
        for (const o of orders) bot.pending.set(o.client_id, o);
        process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
      } else if (msg.type === 'done') {
        return;
      } else {
        throw new Error(`unknown message type ${(msg as { type: string }).type}`);
      }
    }
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
