# Clearbook

Brokerage statements for tokenized stocks on Solana.

Paste a wallet or connect one. Clearbook reads its xStocks, Ondo Global Markets and PreStocks balances, rebuilds the tax lots from on-chain history, marks every position against a reference price, reads dividends and splits from the Token-2022 multiplier and produces a statement that exports to CSV and PDF and can be notarized on chain.

Live at https://clearbook.bond. Built for the Stocklana hackathon, September 2026. Main track, Pyth bounty and PreStocks bounty.

Clearbook has no database and no server of its own. The ledger engine runs in the visitor's browser and keeps its records there. The site is static files plus one small function that forwards price and chain reads. No key is required to run or deploy it.

![Clearbook landing page](docs/images/landing.png)

## What it does

- Positions per issuer with quantity, raw token units, multiplier, mark, market value and weight
- Tax lots with FIFO by default and LIFO or HIFO on a toggle, long or short term flag per lot
- Realized and unrealized P/L, year to date realized P/L and fees paid in the cash asset
- Mark to market with a source label per position, premium or discount to the reference price and the session state of the underlying market
- Corporate actions read from the token itself: multiplier increases on Ondo and xStocks mints are recorded as income or split events and labeled best effort
- Statements for any period with a SHA-256 hash, opening and closing value, holdings, activity, closed lots, corporate actions and written assumptions
- CSV and PDF export
- Tax lot export per tax year in the Form 1099-B column layout, with estimated and unknown basis labeled and a wash sale check on losses
- Notarization: a memo transaction that writes the statement hash to Solana signed by the visitor's wallet or a clearly labeled simulated proof when no wallet is connected
- One sell action through Jupiter that relieves lots and updates the ledger, with a simulated path that does the same bookkeeping without a transaction
- Three demo ledgers so the product can be reviewed without holding any tokenized stock. The landing page opens them and every demo page says it is scripted. They work from a price snapshot even when no outside source answers

Unknown or estimated figures are always shown as such. Transfers with no known cost are excluded from the totals and listed in the statement assumptions.

![A live wallet in Clearbook](docs/images/wallet.png)

## Try it with your wallet

1. Open https://clearbook.bond and connect a Solana wallet or paste an address to read it without connecting. Connect lists the wallets installed in the browser. The chosen wallet approves the connection and signs a sign in message, which costs nothing and proves the account is yours. The session is kept for seven days and ends when you disconnect from the address menu.
2. Indexing runs in the open page. The status line counts signatures and events as they are read. A typical wallet takes about ten seconds through a dedicated RPC and up to two minutes through the public endpoint. A wallet with a very long history gets a partial ledger with a note about what was left out.
3. Open Statements, pick a period and generate one. The document hash, the CSV and the PDF are built from the same rows.
4. Click Sign on chain. Your wallet signs one memo transaction that carries the hash and costs only the network fee. The proof shows the slot and the signer once the network confirms it, usually within a few seconds.
5. Check the proof anywhere: the memo is visible on any explorer and `verifier/` recomputes the hash from the JSON export and compares it with the transaction.

Two public wallets with real xStocks positions can be opened by address without connecting anything: `89eKgf8u2B5yjU46N1gNQnE4a6Zu7PTCyWBoxZmYghw3` indexes to a complete ledger and `m7VmSjdSN6isudY6PVRa7GuZbG8rPBpB2X2DGHR5awz` to a partial one. Both belong to market makers and their balances change.

## Repository layout

```
artifacts/clearbook      React and Vite frontend
artifacts/gateway        The one function behind `/api`: forwards price, quote and chain reads, stores nothing
lib/engine               The API answered inside the page: indexer, pricing, statements, trades, browser storage
lib/ledger               Accounting engine: lots, relief methods, multipliers, statement maths, demo scenarios, asset registry
lib/api-spec             OpenAPI contract (source of truth for the API)
lib/api-client-react     Generated React Query hooks
lib/api-zod              Generated Zod schemas the engine validates with
indexer/                 Rust command that builds wallet history from Solana
verifier/                Rust command that recomputes a statement hash and checks the memo transaction
audit/                   Python replay of the ledger that cross checks lots against the API
docs/                    Demo script and status notes
```

The API contract lives in `lib/api-spec/openapi.yaml`. After a change run `pnpm --filter @workspace/api-spec run codegen`.

## How it runs

The React app calls its API through generated hooks. `lib/api-client-react` hands every request to `handleApiRequest` from `lib/engine` instead of the network, so the routes in `openapi.yaml` are answered inside the page.

- **Records** live in IndexedDB: wallets, ledgers, simulated sales, statements and quotes. Without IndexedDB they last for the page. Clearing site data removes them.
- **Index runs** hold a browser lock. Two tabs on the same wallet share one run and a run lost to a closed tab starts again when the wallet is opened.
- **The gateway** exists because the sources allow no cross origin requests or need a key. It accepts only the reads the ledger makes, answers posts from its own pages only, limits each visitor and keeps keys on its side.
- **Fallbacks** are labeled. A provider RPC that stops answering gives way to the public endpoint. Pyth gives way to Jupiter and PreStocks. Demo ledgers give way to a price snapshot.

A statement opens only in the browser that generated it. Share the CSV or the PDF.

## Running it

Requirements: Node 22.12 or later and pnpm 10.

```
pnpm install
PORT=5173 BASE_PATH=/ pnpm --filter @workspace/clearbook run dev
```

Open http://localhost:5173. The dev server answers `/api` with the same gateway code the deployment runs.

`PORT=8080 pnpm --filter @workspace/gateway run serve` runs the whole API as a local HTTP server on 127.0.0.1 for `audit/`, `verifier/` and curl. Its records last as long as the process.

Checks:

```
pnpm run typecheck                          # every package
pnpm --filter @workspace/ledger run test    # accounting engine
pnpm --filter @workspace/engine run test    # API routes, demo ledgers, indexing
pnpm --filter @workspace/gateway run test   # gateway rules and fallbacks
python3 -m unittest discover -s audit       # replay engine
cargo test --manifest-path indexer/Cargo.toml
cargo test --manifest-path verifier/Cargo.toml
```

## Deploying

Import the repository into Vercel. `vercel.json` points at `vercel-build.mjs`, which builds the web app and the gateway and writes the Vercel build output, so the project needs no framework settings and no environment variables.

The build log names the pnpm version. Should it pick pnpm 9 for the lockfile, set `ENABLE_EXPERIMENTAL_COREPACK` to `1` in the project so the pinned version from `package.json` is used.

## Environment variables

All optional. They are read by the gateway and never reach the browser.

| Variable | Purpose |
| --- | --- |
| `SOLANA_RPC_URL` | RPC of your own. Falls back to the public mainnet endpoint |
| `HELIUS_API_KEY` | Builds a Helius RPC URL when `SOLANA_RPC_URL` is not set |
| `RPC_REQUESTS_PER_SECOND` | Pace for that RPC, counting each row of a batch. Default 5, which the Helius free plan sustains |
| `PYTH_API_KEY` | Pyth Pro access token. Feeds the plan covers are used for marks and reference prices, the rest fall back to Jupiter and PreStocks |
| `PYTH_LAZER_URL` | Alternative Pyth Pro base URL |

## Demo ledgers

| Id | What it shows |
| --- | --- |
| `demo-holder` | Long term holder of xStocks and Ondo positions with multiplier income and one transfer with unknown basis |
| `demo-trader` | Twelve months of buys and sells across xStocks, Ondo and PreStocks with realized gains and losses, a wrapper swap and pre IPO exposure |
| `demo-empty` | Wallet with no tokenized stock history |

Demo ledgers are scripted but priced with the same live pricing pipeline as real wallets. Each comes with one statement already generated. Clear beside the simulated sales count removes them.

## How the numbers are built

- Quantities are kept as raw token units. Shares of exposure are raw units divided by decimals and multiplied by the current Token-2022 multiplier, so a multiplier increase grows the shares in a lot without changing its cost.
- Buys, sells, transfers in and out, wrapper swaps and opening balances are ledger events. Each event carries the counter asset, the fee and the reference price when one is known.
- The cash value of a swap is the stablecoin amount the wallet paid or received. A swap paid in SOL is valued from the stablecoin leg the stock pool settled in the same transaction, since routers fill the stock against a stablecoin pool on the last hop. When no such leg covers the whole order the cost basis is marked unknown.
- Lots are opened by buys and transfers and relieved by sells in the chosen order. Realized P/L is proceeds net of fees minus the cost of the relieved lots.
- Marks come from the first available source in this order: Pyth Pro when a key is set and answers, Jupiter, PreStocks, demo snapshot. Every position shows its source and the age of the price.
- Statement hashes cover the statement body without its id. A notarized statement stores the memo transaction signature and the confirmed slot.

The methodology page in the app describes the same rules for end users.

## Independent verification

Two commands outside the application rebuild its results from public data. The Python replay ties them together.

- `indexer/` reads the tokenized stock history of a wallet straight from a Solana RPC endpoint and writes a history document in the ledger event shape. It shares no code with the application.
- `verifier/` recomputes a statement hash from its JSON export or the API and checks the memo transaction that notarized it.
- `audit/` replays either the application's own activity or an indexer document through an independent lot engine and compares the lots with the API.

```
PORT=8080 pnpm --filter @workspace/gateway run serve   # in another terminal
cargo build --manifest-path indexer/Cargo.toml --release
indexer/target/release/clearbook-index <address> --out history.json
python3 audit/audit.py --events history.json --api http://localhost:8080/api --wallet <address>
cargo run --manifest-path verifier/Cargo.toml -- --api http://localhost:8080/api --id <statement-id>
```

Each directory has a README with the details.

## Status

See `docs/status.md` for what is live, what is simulated and what still needs work before this is more than a hackathon build. The short version: indexing, pricing through Jupiter and PreStocks, multiplier reads, statements, exports and simulated flows are live today. Pyth Pro and a dedicated RPC are wired and optional. Wallet signed notarization has been exercised on mainnet from a Phantom wallet against the hosted site. Jupiter execution is implemented but has only been exercised with the simulated path.

## Demo

`docs/demo-script.md` walks through a three minute demo.

## License

MIT. See `LICENSE`.

## Author

Built by [Vaibhav](https://vaibhav0xq.com).
