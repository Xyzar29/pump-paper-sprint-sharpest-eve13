// Pump paper sprint bot: hello -> batch (events, marks, fills, account) -> orders per slot.
// Two sleeves on a 10 SOL paper account, max 5 open positions, deterministic:
//  - early probe: young mint, small real reserve, several distinct buyers and net buy
//    flow, price not yet far above its create price; tiny size (the 1%-of-reserve cap
//    binds anyway), wider stop, partial take-profit, trailing exit, time exit.
//  - established dip: reserve >= 15 SOL, down over 30m but stabilising over 3m with
//    buy flow at least matching sells; larger size, tighter stop, quicker profit take.
// Winners may be added to (pyramiding only into strength, capped total cost); losers
// are never averaged down. A pace filler relaxes entry filters if distinct mints
// traded are behind the pace needed for the 20-mint round-trip guardrail.
// Fees are ~125bps per side plus a fixed tx fee, so entries demand flow confirmation
// and exits are decisive rather than frequent small churn. No clock, no randomness:
// time comes from event timestamps, ties break on mint address.

const LAMPORTS = 1_000_000_000;

// Strategy knobs (see README for rationale; tuned on dev subwindows, kept round).
const P = {
  sizeFracOfReal: 0.009, // just under the 100bps-of-real-reserve order cap
  earlyCapSol: 0.03,
  valueCapSol: 0.4,
  addCapSol: 0.25,
  posCapSol: 0.9,
  maxAdds: 2,
  addGapSec: 240,
  addRatio: 1.8,
  earlyAgeSec: 600,
  earlyRealLo: 2,
  earlyRealHi: 6,
  earlyTrades: 10,
  earlyBuyers: 6,
  earlyNetSol: 0.8,
  earlyMaxUp: 0.4,
  earlyGapSec: 180,
  valueRealLo: 15,
  valueDipLo: 0.15,
  valueDipHi: 0.45,
  valueStab: -0.03,
  valueBuyers: 3,
  stopEarly: 0.2,
  stopValue: 0.15,
  tpEarly: 2.0,
  tpValue: 1.3,
  tpFrac: 0.5,
  trailArm: 1.45,
  trailDrop: 0.2,
  holdEarlySec: 1800,
  holdValueSec: 2700,
  staleSec: 900,
  staleRatio: 1.05,
  cooldownSec: 900,
};

type Order =
  | { side: "buy"; client_id: string; mint: string; quote_lamports: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; mint: string; token_amount: string; max_slippage_bps: number };

interface MintState {
  createdTs: number | null;
  initPrice: number;
  price: number;
  realSol: number;
  trades: number;
  complete: boolean;
  coolUntil: number;
  lastTs: number;
  hist: { ts: number; price: number }[];
  flow: { ts: number; sol: number; user: string; isBuy: boolean }[];
}

interface PosMeta {
  entryTs: number;
  entryReal: number;
  peakPrice: number;
  adds: number;
  lastAddTs: number;
  tookProfit: boolean;
}

const mints = new Map<string, MintState>();
const meta = new Map<string, PosMeta>();
const pending = new Map<string, { side: string; mint: string }>();
const boughtMints = new Set<string>();
let cashSol = 10;
let positions = new Map<string, { tokens: number; costSol: number }>();
let nowTs = 0;
let startTs = 0;
let orderSeq = 0;
let maxOpen = 5;
let maxOrders = 16;
let lastEarlyEntryTs = -999999;

function getMint(mint: string): MintState {
  let d = mints.get(mint);
  if (!d) {
    d = {
      createdTs: null, initPrice: 0, price: 0, realSol: 0, trades: 0,
      complete: false, coolUntil: 0, lastTs: 0, hist: [], flow: [],
    };
    mints.set(mint, d);
  }
  return d;
}

function priceOf(vq: string, vt: string): number {
  const q = Number(vq) / LAMPORTS;
  const t = Number(vt) / 1_000_000;
  return t > 0 ? q / t : 0;
}

function priceAgo(d: MintState, sec: number): number {
  const target = nowTs - sec;
  let best = 0;
  for (const h of d.hist) {
    if (h.ts <= target) best = h.price;
    else break;
  }
  return best;
}

function flowStats(d: MintState, sec: number) {
  let net = 0, buys = 0, sells = 0;
  const buyers = new Set<string>();
  for (const f of d.flow) {
    if (f.ts < nowTs - sec) continue;
    net += f.sol;
    if (f.isBuy) { buys += f.sol; buyers.add(f.user); }
    else sells -= f.sol;
  }
  return { net, buys, sells, buyers: buyers.size };
}

function equitySol(): number {
  let eq = cashSol;
  for (const [mint, pos] of positions) {
    const d = mints.get(mint);
    if (d) eq += (pos.tokens / 1_000_000) * d.price;
  }
  return eq;
}

function pendingFor(mint: string, side?: string): boolean {
  for (const p of pending.values()) {
    if (p.mint === mint && (side === undefined || p.side === side)) return true;
  }
  return false;
}

function committedCount(): number {
  const set = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === "buy") set.add(p.mint);
  return set.size;
}

function decide(candidateMints: string[]): Order[] {
  const orders: Order[] = [];
  const push = (o: Order) => { if (orders.length < maxOrders) orders.push(o); };

  // ---- exits and adds, held mints in address order for determinism
  for (const mint of [...positions.keys()].sort()) {
    const pos = positions.get(mint)!;
    const d = mints.get(mint);
    const m = meta.get(mint);
    if (!d || !m || d.price <= 0 || pos.costSol <= 0) continue;
    if (pendingFor(mint, "sell")) continue;
    m.peakPrice = Math.max(m.peakPrice, d.price);
    const valueSol = (pos.tokens / 1_000_000) * d.price;
    const ratio = valueSol / pos.costSol;
    const held = nowTs - m.entryTs;
    const early = m.entryReal < 8;
    let sellFrac = 0;
    if (ratio <= 1 - (early ? P.stopEarly : P.stopValue)) sellFrac = 1;
    else if (m.peakPrice * (pos.tokens / 1_000_000) / pos.costSol >= P.trailArm &&
             d.price <= m.peakPrice * (1 - P.trailDrop)) sellFrac = 1;
    else if (ratio >= (early ? P.tpEarly : P.tpValue) && !m.tookProfit) sellFrac = P.tpFrac;
    else if (held > (early ? P.holdEarlySec : P.holdValueSec)) sellFrac = 1;
    else if (held > P.staleSec && ratio < P.staleRatio) sellFrac = 1;
    if (sellFrac > 0) {
      const toks = sellFrac >= 1 ? pos.tokens : Math.floor(pos.tokens * sellFrac);
      if (toks > 0) {
        push({
          side: "sell", client_id: `o${++orderSeq}`, mint,
          token_amount: String(Math.floor(toks)), max_slippage_bps: 3000,
        });
        if (sellFrac < 1) m.tookProfit = true;
      }
      continue;
    }
    // pyramid only into proven strength, never average down
    if (m.adds < P.maxAdds && nowTs - m.lastAddTs > P.addGapSec &&
        ratio >= P.addRatio && d.realSol >= 3 && !d.complete && !pendingFor(mint, "buy")) {
      const amt = Math.min(P.sizeFracOfReal * d.realSol, P.addCapSol, cashSol * 0.15);
      if (amt >= 0.02 && pos.costSol + amt <= P.posCapSol) {
        push({
          side: "buy", client_id: `o${++orderSeq}`, mint,
          quote_lamports: String(Math.floor(amt * LAMPORTS)), max_slippage_bps: 600,
        });
      }
    }
  }

  // ---- entries
  const eq = equitySol();
  if (cashSol <= 2 || eq < 7.8) return orders;
  const elapsedH = startTs > 0 ? (nowTs - startTs) / 3600 : 0;
  const behindPace = elapsedH > 1 && boughtMints.size < 4 + elapsedH * 3.5;
  const scored: { mint: string; amt: number; score: number; early: boolean }[] = [];
  for (const mint of candidateMints) {
    if (positions.has(mint) || pendingFor(mint)) continue;
    const d = mints.get(mint);
    if (!d || d.complete || nowTs < d.coolUntil || d.price <= 0) continue;
    const age = d.createdTs === null ? 999999 : nowTs - d.createdTs;
    const fs = flowStats(d, 180);
    let amt = 0;
    let score = 0;
    let early = false;
    if (age <= P.earlyAgeSec && d.realSol >= P.earlyRealLo && d.realSol <= P.earlyRealHi &&
        d.trades >= P.earlyTrades && fs.buyers >= P.earlyBuyers && fs.net >= P.earlyNetSol &&
        fs.buys >= 0.6 * (fs.buys + fs.sells) && d.initPrice > 0 &&
        d.price / d.initPrice - 1 <= P.earlyMaxUp &&
        nowTs - lastEarlyEntryTs >= P.earlyGapSec) {
      amt = Math.min(P.sizeFracOfReal * d.realSol, P.earlyCapSol);
      score = fs.buyers * 2 + fs.net + d.realSol * 0.1;
      early = true;
    } else if (d.realSol >= P.valueRealLo && age >= 1800 && eq >= 8.8) {
      const p30 = priceAgo(d, 1800);
      const p3 = priceAgo(d, 180);
      if (p30 > 0 && p3 > 0) {
        const dip = d.price / p30 - 1;
        const stab = d.price / p3 - 1;
        if (dip <= -P.valueDipLo && dip >= -P.valueDipHi && stab >= P.valueStab &&
            fs.buys >= fs.sells * 0.8 && fs.buyers >= P.valueBuyers) {
          amt = Math.min(P.sizeFracOfReal * d.realSol, P.valueCapSol, cashSol * 0.15);
          score = 10 - dip * 20 + fs.buyers;
        }
      }
    }
    if (amt === 0 && behindPace && d.realSol >= 2 && d.realSol <= 30 &&
        d.trades >= 8 && fs.buyers >= 3 && fs.net > 0) {
      amt = Math.min(P.sizeFracOfReal * d.realSol, 0.04);
      score = fs.buyers;
    }
    if (amt >= 0.011) scored.push({ mint, amt, score, early });
  }
  scored.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  for (const c of scored) {
    if (committedCount() + orders.filter((o) => o.side === "buy" && !positions.has(o.mint)).length >= maxOpen) break;
    if (orders.length >= maxOrders) break;
    push({
      side: "buy", client_id: `o${++orderSeq}`, mint: c.mint,
      quote_lamports: String(Math.floor(c.amt * LAMPORTS)), max_slippage_bps: 600,
    });
    if (c.early) lastEarlyEntryTs = nowTs;
  }
  return orders;
}

function handleBatch(batch: any): Order[] {
  // fills first: resolve pending, learn entries/exits
  for (const f of batch.fills ?? []) {
    pending.delete(f.client_id);
    if (f.status !== "filled") continue;
    const d = getMint(f.mint);
    if (f.side === "buy") {
      boughtMints.add(f.mint);
      if (!meta.has(f.mint)) {
        meta.set(f.mint, {
          entryTs: nowTs, entryReal: d.realSol, peakPrice: d.price,
          adds: 0, lastAddTs: nowTs, tookProfit: false,
        });
      } else {
        const m = meta.get(f.mint)!;
        m.adds += 1;
        m.lastAddTs = nowTs;
      }
    } else if (!String(f.client_id).startsWith("_")) {
      // full exit is recognised once the account below drops the position
    }
  }
  cashSol = Number(batch.account.cash_lamports) / LAMPORTS;
  const nextPositions = new Map<string, { tokens: number; costSol: number }>();
  for (const p of batch.account.positions ?? []) {
    const tokens = Number(p.token_amount);
    if (tokens > 0) nextPositions.set(p.mint, { tokens, costSol: Number(p.cost_lamports) / LAMPORTS });
  }
  for (const mint of positions.keys()) {
    if (!nextPositions.has(mint)) {
      meta.delete(mint);
      const d = mints.get(mint);
      if (d) d.coolUntil = nowTs + P.cooldownSec;
    }
  }
  positions = nextPositions;
  for (const mint of positions.keys()) {
    if (!meta.has(mint)) {
      const d = getMint(mint);
      meta.set(mint, {
        entryTs: nowTs, entryReal: d.realSol, peakPrice: d.price,
        adds: 0, lastAddTs: nowTs, tookProfit: false,
      });
    }
  }
  // marks keep held curves fresh even in quiet slots
  for (const mk of batch.marks ?? []) {
    const d = getMint(mk.mint);
    d.price = priceOf(mk.virtual_quote_reserves, mk.virtual_token_reserves) || d.price;
    d.realSol = Number(mk.real_quote_reserves) / LAMPORTS;
  }
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const e of batch.events ?? []) {
    const ts = Number(e.timestamp ?? 0);
    if (ts > 0) {
      nowTs = Math.max(nowTs, ts);
      if (startTs === 0) startTs = ts;
    }
    const d = getMint(e.mint);
    d.lastTs = nowTs;
    if (e.event === "CreateEvent") {
      d.createdTs = ts;
      d.price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
      d.initPrice = d.price;
      d.realSol = 0;
    } else if (e.event === "TradeEvent") {
      d.trades += 1;
      d.price = priceOf(e.virtual_quote_reserves, e.virtual_token_reserves);
      d.realSol = Number(e.real_quote_reserves) / LAMPORTS;
      d.hist.push({ ts, price: d.price });
      while (d.hist.length && d.hist[0].ts < ts - 3600) d.hist.shift();
      const sol = Number(e.sol_amount) / LAMPORTS;
      d.flow.push({ ts, sol: e.is_buy ? sol : -sol, user: e.user, isBuy: !!e.is_buy });
      while (d.flow.length && d.flow[0].ts < ts - 600) d.flow.shift();
      if (e.is_buy && !seen.has(e.mint)) {
        seen.add(e.mint);
        candidates.push(e.mint);
      }
    } else if (e.event === "CompleteEvent") {
      d.complete = true;
    }
  }
  const orders = decide(candidates);
  for (const o of orders) pending.set(o.client_id, { side: o.side, mint: o.mint });
  // bound memory: forget long-quiet mints we neither hold nor await
  if (mints.size > 4000) {
    for (const [mint, d] of mints) {
      if (!positions.has(mint) && !pendingFor(mint) && nowTs - d.lastTs > 7200) mints.delete(mint);
    }
  }
  return orders;
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx: number;
  while ((idx = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === "hello") {
      cashSol = Number(msg.capital.lamports) / LAMPORTS;
      maxOpen = msg.caps.max_open_positions;
      maxOrders = msg.caps.max_orders_per_batch;
    } else if (msg.type === "batch") {
      const orders = handleBatch(msg);
      process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    } else if (msg.type === "done") {
      process.exit(0);
    }
  }
});
