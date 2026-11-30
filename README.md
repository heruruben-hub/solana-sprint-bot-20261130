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

- **Strong-launch momentum entries.** A coin becomes a buy in its first
  minute when, over a short trailing window of slots, at least 6 distinct
  wallets bought it, net SOL inflow is at least 2 SOL, the price rose at
  least 15% without running away, the price sits near the window high, and
  the newer half of the window pulled in at least as much as the older half
  (acceleration). Only strong launches qualify; weak ones are ignored.
- **Rug filters.** A coin is never bought when its creator already sold, when
  the creator bought a big bag themselves, or when too many distinct wallets
  piled in at once (a bundled launch waiting to dump); a held coin is sold
  at once when its creator sells.
- **One 0.05 SOL buy per coin, no pyramiding.** At most 5 momentum positions
  open at once, 5 SOL total exposure.
- **Quick exits.** Half the profit is banked once a position is up 25%; the
  rest exits whole on the first of: an 8% stop loss against cost, a 30%
  trailing stop from its best marked value (armed at +10%), fading net flow,
  one big recorded sell, a creator sell, or a 1000-slot time limit. Curve
  completion is handled by the replay itself.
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
