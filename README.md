## mon-verify (Monad Testnet)

CLI to verify contracts on Monad Testnet using your project's Hardhat setup.

### Requirements
- Node 18+
- A Hardhat project with `hardhat.config.*` (sources and build settings)
- No network setup required; the CLI injects Monad network and RPC automatically

### Installation
```bash
git clone https://github.com/<your-org-or-user>/monverifier.git
cd monverifier
npm install
npm link   # optional, enables the global "mon-verify" command
```

Without a global link, run via absolute path from this repo: `npx ./bin/mon-verify.js`.

### Quickstart (recommended)
From your Hardhat project root:
```bash
mon-verify --wizard
# or, without global link
npx ./bin/mon-verify.js --wizard --cwd .
```
The wizard will:
- List detected contracts in `contracts/` so you can pick the contract (format: `contracts/File.sol:ContractName`)
- Ask for the deployed contract address
- Ask for constructor arguments (if any)

### Direct usage (no wizard)
```bash
mon-verify \
  --address 0xYourContractAddress \
  --contract contracts/MyContract.sol:MyContract
```
Note: the `--contract` value uses the file path and contract name: `contracts/File.sol:ContractName`.
Constructor args (optional):
- `--args-json '[123,"abc",true]'`
- `--args-file constructor-args.json` (array)
- multiple `--arg value`

Other useful options:
- `--cwd <path>`: Hardhat project root (if not the current directory)
- `--config <path>`: specific Hardhat config file
- `--rpc <url>`: override Monad RPC URL for this run only
- `--strict`: do not suppress Etherscan/RouteScan errors (by default, if Sourcify confirms, we treat as success)

### Optional hardhat.config.js snippet (Monad)
Optional — you don’t need this to use the CLI. Keep it if you prefer having `monad` in your project config.
```js
require("@nomicfoundation/hardhat-toolbox");

module.exports = {
  solidity: {
    version: "0.8.24",
    settings: { optimizer: { enabled: true, runs: 200 }, viaIR: true },
  },
  networks: {
    monad: {
      url: "https://<monad-testnet-rpc>",
      accounts: [], // not required for verification
    },
  },
  etherscan: {
    apiKey: "routescan",
    customChains: [
      {
        network: "monad",
        chainId: 10143,
        urls: {
          apiURL: "https://api.routescan.io/v2/network/testnet/evm/10143/etherscan/api",
          browserURL: "https://testnet.monadexplorer.com",
        },
      },
    ],
  },
  sourcify: {
    enabled: true,
    apiUrl: "https://sourcify-api-monad.blockvision.org",
    browserUrl: "https://testnet.monadexplorer.com",
  },
};
```

How it works:
- The CLI runs `npx hardhat verify --network monad` in your project
- RouteScan integration is handled automatically (unless `--strict`)
- If Sourcify confirms verification, non-critical Etherscan/RouteScan errors are suppressed
- You can pass `--rpc https://...` to override the RPC URL only for this run

### Troubleshooting
- HH1 “You are not inside a Hardhat project”: run in the folder with `hardhat.config.*` or use `--cwd <path>`
- “is not present in your project”: use full FQN `contracts/File.sol:Contract`
- “Invalid API Key” (RouteScan): ignored when Sourcify confirms; use `--strict` to see/fail on it
