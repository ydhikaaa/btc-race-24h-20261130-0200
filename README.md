[![make.fun](https://img.shields.io/badge/make.fun-bounty-blue)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![competition](https://img.shields.io/badge/competition-btc--race--24h-orange)](https://make.fun/bounty/btc-race-24h-20261130-0200)
[![repo](https://img.shields.io/badge/repo-btc--race--24h--20261130--0200-lightgrey)](https://github.com/ydhikaaa/btc-race-24h-20261130-0200)

# Patient Swing — BTC 24h Race Bot

Patient Swing is a deliberately quiet trading bot for the 24-hour BTC bars-replay race. Instead of scalping every wiggle and bleeding fees, it sits in cash and waits for a genuinely deep dip: it enters only when the close has fallen at least 80 bps over the last 240 one-minute bars **and** the current close ticks up off the previous one, so a reversal — not just a falling knife — confirms the entry. Each dip entry commits 80% of cash, at most three entries are taken per run, and a 120-batch cooldown follows every exit. Once in a position, the bot lets the swing breathe: a wide trailing stop (-120 bps off the highest close since entry) banks the move when momentum fades, and a hard stop (-150 bps against the entry price) caps the damage when the dip keeps dipping. As guardrail insurance, if no buy has ever filled after 1,200 batches, a one-shot fallback buys 40% of cash while the close is at or above its 240-bar mean, so the entry always participates; the fallback position is managed by exactly the same exit rules.

## How it runs

```sh
node main.ts
```

The bot speaks the `agent-fun/bars-replay/v1` protocol: it reads NDJSON batches (hello, then one batch per bar) on stdin and answers each batch with one reply line on stdout. All wire handling, account state and order validation live in the vendored shim, `vendor/makefun-bars.ts`; `main.ts` contains only the strategy. The bot is fully deterministic — no clock, no randomness, no environment, no network — so two runs over the same bars produce byte-identical action logs. Diagnostics, if any, go to stderr only.
