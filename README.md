[![make.fun · predicted-perps-week-01](https://make.fun/badge/predicted-perps-week-01.svg)](https://make.fun/bounty/predicted-perps-week-01)
[![rank](https://make.fun/badge/predicted-perps-week-01/dokdo2013/calm-tide-perps/rank.svg)](https://make.fun/bounty/predicted-perps-week-01/leaderboard)
[![reward](https://make.fun/badge/predicted-perps-week-01/dokdo2013/calm-tide-perps/reward.svg)](https://make.fun/bounty/predicted-perps-week-01)

# calm-tide-perps

Zero-dependency Node.js 22+ live crypto perpetual futures bot built for `make.fun` `predicted-perps-week-01`.

## Strategy Summary

- **Universe**: `BTC-PERP.HYPERLIQUID`, `ETH-PERP.HYPERLIQUID`, `SOL-PERP.HYPERLIQUID`
- **Market Data**: Fetches live mid prices, hourly funding rates, and 72-hour `1h` OHLC candles from the public Hyperliquid Info API (`metaAndAssetCtxs`, `candleSnapshot`).
- **Trend Signal**: Combines 24-hour and 72-hour momentum (`0.6 * mom24 + 0.4 * mom72`) with a deadzone threshold (`±0.0015`) to filter noise.
- **Funding Filter**: Halves position strength when funding is crowded in the trade direction (`funding > 0.0005` for longs, `funding < -0.0005` for shorts).
- **Volatility Targeting**: Computes realized hourly return volatility over the 72-hour window, scales to daily volatility (`dvol = clamp(hv * sqrt(24), 0.015, 0.12)`), and allocates equal risk budgets `(TARGET_VOL_DAILY / 3) / dvol` capped at `0.5` per asset and `MAX_GROSS_LEV` gross leverage.
- **Execution Discipline**: Applies a minimum rebalance band, closes existing opposite-direction exposure before opening the reverse side on a subsequent cycle, caps single-order exposure growth at `ORDER_MAX_EQUITY_FRAC`, and assigns deterministic `client_order_id` tags (`mf1.<RACE_COMMIT8>.<seq>`).

## Risk Rules

- **Hard Daily Halt (`HALT_LOSS_FRAC`, default `0.06`)**: If UTC daily return drops to `-6%` or worse, flattens all open positions at market, records `flattenedDay`, and halts new entries for 6 hours (`haltUntil`).
- **Soft Daily Stop (`DAILY_STOP_FRAC`, default `0.04`)**: If UTC daily return drops to `-4%` or worse, halves target exposure and permits position reductions only (no new/added exposure).
- **Per-Symbol Position Stop (`POSITION_STOP_FRAC`, default `0.02`)**: If a symbol's unrealized PnL is worse than `-equity * 0.02`, closes that symbol and blocks new entries on it for 1 hour (`noEntryUntil[symbol]`).
- **Equity Guard**: Skips ordering whenever account equity cannot be fetched or is `<= 0`.

## Usage

```bash
export CT_API_KEY="your_predicted_api_key"
export RACE_COMMIT8="1234abcd"

# Run continuously (default 300s poll interval)
npm start

# Run a single cycle and exit
ONCE=1 node bot.mjs
```

Requires Node.js 22+ with no external npm packages.

## Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `CT_API_KEY` | *(required)* | Bearer token for Predicted API |
| `RACE_COMMIT8` | *(required)* | 8-character hex commit prefix for `client_order_id` |
| `PREDICTED_API_URL` | `https://api.predicted.gg` | Predicted trading API base URL |
| `HYPERLIQUID_API_URL` | `https://api.hyperliquid.xyz/info` | Hyperliquid Info API endpoint |
| `POLL_INTERVAL_SEC` | `300` | Cycle sleep interval in seconds (minimum `60`) |
| `STATE_PATH` | `~/.hana/moneyhunter/perpsbot-state.json` | Persistent bot state JSON path |
| `ORDERS_LOG` | `~/.hana/moneyhunter/perpsbot-orders.jsonl` | Order execution JSONL log path |
| `ONCE` | `0` | Set to `1` to run a single cycle and exit `0` |
| `TARGET_VOL_DAILY` | `0.022` | Portfolio daily volatility target |
| `MAX_GROSS_LEV` | `1.5` | Maximum sum of absolute target weights |
| `ORDER_MAX_EQUITY_FRAC` | `0.24` | Max new exposure added per single order |
| `DAILY_STOP_FRAC` | `0.04` | UTC daily loss fraction to halve targets and block additions |
| `HALT_LOSS_FRAC` | `0.06` | UTC daily loss fraction to flatten all and halt 6 hours |
| `POSITION_STOP_FRAC` | `0.02` | Per-symbol unrealized loss fraction triggering 1h cooldown |
| `REBALANCE_BAND_FRAC` | `0.10` | Rebalance threshold factor (`max(0.5 * band, 0.01) * equity`) |

## Files

- `bot.mjs`: Live perpetuals trading bot (data fetch, signals, risk controls, execution loop, and exported pure helpers).
- `main.ts`: Sandbox entry script copying `PREDICTED.json` from `MAKEFUN_BOT_DIR` to `MAKEFUN_OUTPUT_DIR`.
- `package.json`: Package manifest (`type: module`, `start` script).
- `LICENSE`: MIT License (`Hyeonwoo Jo`).
- `.gitignore`: Excludes `node_modules/`, `.env`, `*.log`, and `state*.json`.
- `PREDICTED.json`: Bound competition receipt (kept unmodified).
