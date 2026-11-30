# Solana Sprint Bot

[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![Rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/heruruben-hub/solana-sprint-bot-20261130/rank.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![Reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/heruruben-hub/solana-sprint-bot-20261130/reward.svg)](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A paper-trading bot for the make.fun competition
["$2 Sprint: 6-Hour Solana Memecoin Paper-Trading Bot"](https://make.fun/c/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7).
It trades 10 SOL of paper money on a replay of Solana pump.fun bonding-curve
events. Places go by net PnL in SOL, best first.

## Strategy

Conservative momentum on fresh launches, written from scratch in `main.ts`
(Node 22, no dependencies, no network):

- **Momentum entries.** A coin becomes a buy when, over a short trailing
  window of slots, several distinct wallets bought it, net SOL flowed in, the
  price rose a healthy amount without running away, the price sits near the
  window high, and the newer half of the window pulled in at least as much as
  the older half (acceleration). Curves younger than 300 slots are skipped —
  the first seconds after creation are mostly bundle dumps.
- **Small first buy, pyramid into strength only.** The first buy is 0.04 SOL;
  adds of 0.06 SOL follow only while the price is above the last buy, the
  position is in profit, and inflow is still positive, up to 0.25 SOL per coin.
  At most 4 momentum positions open at once, 5 SOL total exposure.
- **Quick exits.** Every position sells whole on the first of: an 18% stop
  loss against cost, a 25% trailing stop from its best marked value (armed at
  +8%), fading net flow, one big recorded sell, or a 2000-slot time limit.
- **Guardrail probes.** Tiny 0.01 SOL round trips on liquid coins keep the run
  on pace for the minimum bar (round trips of at least 0.01 SOL on at least 20
  coins) when momentum entries alone lag the pace.
- **Deterministic.** No clock, no randomness, no network; the two grading runs
  produce identical action logs.

## Run

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout: `hello`,
then one `batch` per slot, then `done`.

## License

MIT — see [LICENSE](LICENSE).
