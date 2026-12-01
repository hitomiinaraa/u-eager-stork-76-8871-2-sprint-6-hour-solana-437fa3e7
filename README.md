# u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7

[![make.fun](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![rank](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/hitomiinaraa/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/rank.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)
[![reward](https://make.fun/badge/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/hitomiinaraa/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7/reward.svg)](https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7)

A small paper-trading bot for the make.fun 6-hour Solana memecoin sprint at
https://make.fun/bounty/u-eager-stork-76-8871-2-sprint-6-hour-solana-437fa3e7

## Strategy

The bot watches bonding curves for short bursts of buying and rides them with
tiny tickets. A coin only qualifies when its curve already holds a few SOL of
real reserves, the price is up over the last ninety slots, recent flow is
mostly buys from several distinct wallets, and the coin has not already gone
vertical. Position size stays near a sixth of a SOL and never exceeds the
per-order reserve cap, with at most five positions open at once. Exits are
mechanical: a 12% stop-loss, a trailing stop once a trade is up 22%, a hard
take-profit at 75%, a time stop after 420 slots, and an early exit when recent
flow flips to sellers. Coins never traded before get a small ranking bonus so
the bot keeps its breadth across many mints. Everything is deterministic: no
clock reads, no randomness, no network.

## Run it

The grader runs the entrypoint directly on Node 22:

    node main.ts

The bot speaks the agent-fun/replay/v2 protocol on stdin and stdout through
the vendored shim in vendor/makefun-bot.ts.
