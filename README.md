# Bulla — tokens since 3500 BC

Long before coins existed, Mesopotamian merchants recorded what was owed with small clay tokens and sealed them inside a hollow clay ball, a **bulla**. These were among the first tokens in history. Bulla carries the idea onchain.

Bulla is a small, static token launchpad on **GIWA Sepolia (testnet)**, built on [`@ammora-protocol/sdk`](https://www.npmjs.com/package/@ammora-protocol/sdk):

1. **Launch a token.** Enter a name, symbol, description and image. The token and its bonding curve are created in one transaction through Ammora's reviewed V4 `LaunchFactory`, using an existing enabled Config (default: reviewed template **#6**).
2. **Trade on the curve.** Quote and buy (WETH → token) or sell (token → WETH). Each trade gets a 1% minimum-output guard, an exact-amount approval and a simulation before signing.
3. **Graduate.** When a buy fills the curve, it becomes *Ready to graduate*. Anyone can then send the permissionless `migrate()` transaction, which moves the liquidity into a concentrated AMM pool.
4. **Sealed tokens.** Recent launches come from the Ammora Data API. Click one to trade it.

There is no backend and no private key. Every write is signed by the visitor's own wallet.

## SDK surface used

| Step | SDK |
| --- | --- |
| Deployment & chain | `giwaSepoliaAutoRouteDeployment`, `giwaSepoliaAutoRoute.finality`, `resolveAmmoraFinalizedHead` |
| Config read | `verifyAmmoraV4CoreAtBlock`, `getAmmoraV4ConfigAtBlock` |
| Token + curve creation | `buildCreateAmmoraV4Launch`, `parseAmmoraV4LaunchCreatedReceipt` |
| Curve state / quotes | `AmmoraV4LaunchCurveClient` (`getStateAtBlock`, `quoteExactInputAtBlock`, `getMigrationProgressAtBlock`), `classifyAmmoraV4ExactInputFill` |
| Swap calldata | `ammoraLaunchPoolV4Abi.swapExactInput` (authenticated against `ammoraLaunchFactoryV4Abi.tokenForCurve`) |
| Graduation | `AmmoraV4LaunchCurveClient.planMigrateAtBlock` |
| Feed | `AmmoraDataApiClient.getLaunches` |

## Run locally

```bash
npm install
npm run dev        # http://localhost:5173
npm run build      # static site in dist/
```

You need a browser wallet (MetaMask, Rabby…). The site asks it to add GIWA Sepolia automatically (chain ID 91342, RPC `https://sepolia-rpc.giwa.io`).
Gas is paid in testnet ETH on GIWA Sepolia. Curve buys spend **WETH**, and the "Wrap 0.002 ETH → WETH" button converts some ETH to WETH.

## Deploy

Push to a GitHub repo, then go to **Settings → Pages → Source: GitHub Actions**. The included workflow builds and publishes the site. Vercel and Netlify also work: build command `npm run build`, output directory `dist`.

> Testnet software. Ammora has not announced a mainnet deployment or completed an independent audit. Tokens launched here have no value.
