#!/usr/bin/env node
"use strict";

const { Command } = require("commander");
const { execa } = require("execa");
const prompts = require("prompts");
const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const DEFAULT_MONAD_RPC = "https://testnet-rpc.monad.xyz/";

function readConstructorArgs(options) {
  // Precedence: --args-file > --args-json > repeated --arg flags > []
  if (options.argsFile) {
    const resolved = path.isAbsolute(options.argsFile)
      ? options.argsFile
      : path.join(process.cwd(), options.argsFile);
    if (!fs.existsSync(resolved)) {
      throw new Error(`Constructor args file not found at ${resolved}`);
    }
    if (resolved.endsWith(".js") || resolved.endsWith(".cjs")) {
      // eslint-disable-next-line import/no-dynamic-require, global-require
      const mod = require(resolved);
      if (!Array.isArray(mod)) {
        throw new Error("Constructor args JS module must export an array");
      }
      return mod;
    }
    const raw = fs.readFileSync(resolved, "utf8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error("Constructor args JSON must be an array");
    }
    return parsed;
  }
  if (options.argsJson) {
    const parsed = JSON.parse(options.argsJson);
    if (!Array.isArray(parsed)) {
      throw new Error("--args-json must be a JSON array");
    }
    return parsed;
  }
  if (options.arg && options.arg.length > 0) {
    return options.arg;
  }
  return [];
}

function isSkippableDir(name) {
  return name === 'node_modules' || name === '.git' || name === 'artifacts' || name === 'cache';
}

function discoverContractFQNs(projectCwd) {
  const contractsDir = path.join(projectCwd, 'contracts');
  const results = new Set();
  if (!fs.existsSync(contractsDir)) return [];

  const stack = [contractsDir];
  while (stack.length) {
    const current = stack.pop();
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!isSkippableDir(entry.name)) stack.push(path.join(current, entry.name));
        continue;
      }
      if (entry.isFile() && entry.name.endsWith('.sol')) {
        const filePath = path.join(current, entry.name);
        let content = '';
        try { content = fs.readFileSync(filePath, 'utf8'); } catch { continue; }
        const rel = path.relative(projectCwd, filePath).split(path.sep).join('/');
        const regex = /^(?:\s*(?:abstract\s+)?(contract|interface|library)\s+([A-Za-z0-9_]+))/gm;
        let m;
        while ((m = regex.exec(content)) !== null) {
          const kind = m[1];
          const name = m[2];
          if (kind === 'contract') {
            const fqn = `${rel}:${name}`;
            results.add(fqn);
          }
        }
      }
    }
  }
  return Array.from(results).sort((a, b) => a.localeCompare(b));
}

function findHardhatConfigPath(projectCwd) {
  const candidates = [
    "hardhat.config.js",
    "hardhat.config.ts",
    "hardhat.config.cjs",
    "hardhat.config.mjs",
  ];
  for (const name of candidates) {
    const p = path.join(projectCwd, name);
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

function detectEsmProject(projectCwd, baseConfigPath) {
  try {
    const pkgPath = path.join(projectCwd, 'package.json');
    if (fs.existsSync(pkgPath)) {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg && pkg.type === 'module') return true;
    }
  } catch (_) {}
  if (baseConfigPath && (baseConfigPath.endsWith('.mjs') || baseConfigPath.endsWith('.ts'))) {
    return true;
  }
  return false;
}

function detectHardhatV3(projectCwd) {
  try {
    const pkgPath = path.join(projectCwd, 'package.json');
    if (!fs.existsSync(pkgPath)) return false;
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    const ver = (pkg.dependencies && pkg.dependencies.hardhat) || (pkg.devDependencies && pkg.devDependencies.hardhat) || '';
    if (typeof ver === 'string') {
      // crude check for major 3
      return /(^|\D)3\./.test(ver) || /^\^?3\b/.test(ver) || /^~?3\b/.test(ver);
    }
  } catch (_) {}
  return false;
}

function createOverrideHardhatConfig(projectCwd, baseConfigPath) {
  // Place override in project root so Hardhat keeps the correct project root
  const overridePath = path.join(projectCwd, ".mon-verify.config.js");
  const relBase = baseConfigPath ? path.relative(projectCwd, baseConfigPath).split(path.sep).join("/") : null;
  const isEsm = detectEsmProject(projectCwd, baseConfigPath);
  const isHH3 = detectHardhatV3(projectCwd);
  let src;
  if (relBase) {
    if (isEsm) {
      src = `import baseImport from './${relBase}';
const base = (baseImport && baseImport.default) ? baseImport.default : baseImport;
const { etherscan, ...rest } = base || {};
export default {
  ...rest,
  networks: {
    ...(rest && rest.networks ? rest.networks : {}),
    monad: {
      ...((rest && rest.networks && rest.networks.monad) ? rest.networks.monad : {}),
      ${isHH3 ? "type: 'http'," : ''}
      url: process.env.MONAD_RPC_OVERRIDE || '${DEFAULT_MONAD_RPC}',
    },
  },
};
`;
    } else {
      src = `let base = require('./${relBase}');
base = base && base.default ? base.default : base;
const { etherscan, ...rest } = base || {};
module.exports = {
  ...rest,
  networks: {
    ...(rest && rest.networks ? rest.networks : {}),
    monad: {
      ...((rest && rest.networks && rest.networks.monad) ? rest.networks.monad : {}),
      ${isHH3 ? "type: 'http'," : ''}
      url: process.env.MONAD_RPC_OVERRIDE || '${DEFAULT_MONAD_RPC}',
    },
  },
};
`;
    }
  } else {
    if (isEsm) {
      src = `export default {
  solidity: { version: '0.8.24' },
  networks: {
    monad: { ${isHH3 ? "type: 'http', " : ''}url: process.env.MONAD_RPC_OVERRIDE || '${DEFAULT_MONAD_RPC}' },
  },
};
`;
    } else {
      src = `module.exports = {
  solidity: { version: '0.8.24' },
  networks: {
    monad: { ${isHH3 ? "type: 'http', " : ''}url: process.env.MONAD_RPC_OVERRIDE || '${DEFAULT_MONAD_RPC}' },
  },
};
`;
    }
  }
  fs.writeFileSync(overridePath, src, { encoding: "utf8" });
  return overridePath;
}

async function run() {
  const program = new Command();
  program
    .name("mon-verify")
    .description("Monad Testnet contract verification via Hardhat verify:verify")
    .option("-w, --wizard", "Interactive wizard to guide verification")
    .option("--strict", "Fail on any explorer error (do not suppress Etherscan errors)")
    .option("--rpc <url>", "Override Monad RPC URL for this run")
    .option("-a, --address <address>", "Deployed contract address")
    .option(
      "-c, --contract <fqname>",
      "Fully qualified contract name, e.g. contracts/File.sol:ContractName"
    )
    .option("--args-file <path>", "Path to constructor args file (.js or .json)")
    .option("--args-json <json>", "Constructor args as JSON array string")
    .option("--arg <value>", "Repeatable constructor arg", (val, prev) => {
      return [...(prev || []), val];
    })
    .option("--cwd <path>", "Project directory containing hardhat.config.*", process.cwd())
    .option("--config <path>", "Optional explicit hardhat config file path")
    .option("--no-compile", "Skip compilation before verify")
    .parse(process.argv);

  const opts = program.opts();
  const projectCwd = path.isAbsolute(opts.cwd) ? opts.cwd : path.join(process.cwd(), opts.cwd);

  // Wizard mode to collect missing info
  // Pre-discover possible FQNs for wizard assistance
  const discoveredFQNs = discoverContractFQNs(projectCwd);

  if (opts.wizard) {
    const responses = await prompts([
      {
        type: (prev) => (opts.address ? null : 'text'),
        name: 'address',
        message: 'Contract address:',
        validate: (v) => /^0x[a-fA-F0-9]{40}$/.test(v) || 'Enter a valid 0x-address',
      },
      {
        type: (prev) => (opts.contract ? null : (discoveredFQNs.length ? 'select' : 'text')),
        name: 'contractChoice',
        message: 'Fully qualified contract name (path.sol:Name) [optional]:',
        choices: discoveredFQNs.map((fqn) => ({ title: fqn, value: fqn })).concat([
          { title: 'Manual input', value: '__manual__' },
          { title: 'None', value: '' },
        ]),
      },
      {
        type: (prev, values) => (opts.contract ? null : (values.contractChoice === '__manual__' ? 'text' : null)),
        name: 'contractManual',
        message: 'Enter FQN (contracts/File.sol:ContractName):',
      },
      {
        type: (prev) => (opts.argsFile || opts.argsJson || (opts.arg && opts.arg.length) ? null : 'select'),
        name: 'argsMode',
        message: 'Constructor args input:',
        choices: [
          { title: 'None', value: 'none' },
          { title: 'Provide JSON array now', value: 'json' },
          { title: 'Path to args file (.js or .json)', value: 'file' },
        ],
        initial: 0,
      },
      {
        type: (prev, values) => (values.argsMode === 'json' ? 'text' : null),
        name: 'argsJson',
        message: 'Constructor args as JSON array:',
        initial: '[]',
        validate: (v) => {
          try { const parsed = JSON.parse(v); return Array.isArray(parsed) || 'Must be a JSON array'; } catch { return 'Invalid JSON'; }
        },
      },
      {
        type: (prev, values) => (values.argsMode === 'file' ? 'text' : null),
        name: 'argsFile',
        message: 'Path to constructor args file (.js/.json):',
      },
    ], { onCancel: () => { process.exit(1); } });

    opts.address = opts.address || responses.address;
    if (!opts.contract) {
      const choice = responses.contractChoice;
      if (choice === '__manual__') {
        opts.contract = responses.contractManual || undefined;
      } else if (typeof choice === 'string') {
        opts.contract = choice || undefined;
      }
    }
    opts.argsJson = opts.argsJson || responses.argsJson;
    opts.argsFile = opts.argsFile || responses.argsFile;
    // Always allow compile by default; local-only and safe
  }

  const address = opts.address || process.env.CONTRACT_ADDRESS;
  if (!address) {
    console.error("Missing --address or env CONTRACT_ADDRESS");
    process.exit(1);
  }
  // Monad-only: no network selection required

  const constructorArgs = readConstructorArgs(opts);

  // Build hardhat verify command directly to avoid requiring hardhat from a temp script
  // If user provided --args-file we pass it through; otherwise we create a temp JS file in projectCwd exporting the array
  let constructorArgsFile = undefined;
  if (opts.argsFile) {
    constructorArgsFile = path.isAbsolute(opts.argsFile)
      ? opts.argsFile
      : path.join(projectCwd, opts.argsFile);
  } else if (constructorArgs && constructorArgs.length > 0) {
    const tempArgsDir = path.join(projectCwd, ".mon-verify-temp");
    if (!fs.existsSync(tempArgsDir)) fs.mkdirSync(tempArgsDir, { recursive: true });
    const argsModulePath = path.join(
      tempArgsDir,
      `args-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.js`
    );
    fs.writeFileSync(argsModulePath, `module.exports = ${JSON.stringify(constructorArgs, null, 2)};\n`);
    constructorArgsFile = argsModulePath;
  }

  let resolvedConfigPath = undefined;
  if (opts.config) {
    resolvedConfigPath = path.isAbsolute(opts.config)
      ? opts.config
      : path.join(projectCwd, opts.config);
  }

  const args = ["hardhat"];
  // Always prefer using an override config that enforces our Monad RPC
  const baseConfigPath = resolvedConfigPath || findHardhatConfigPath(projectCwd);
  const overrideConfigPath = createOverrideHardhatConfig(projectCwd, baseConfigPath);
  if (overrideConfigPath) {
    args.push("--config", overrideConfigPath);
  }
  // Monad-only network
  args.push("verify", "--network", "monad");
  // We default to compiling; advanced users can add --no-compile manually via their own Hardhat if desired
  if (opts.contract) {
    args.push("--contract", opts.contract);
  }
  if (constructorArgsFile) {
    args.push("--constructor-args", constructorArgsFile);
  }
  args.push(address);

  // Prepare env; for Monad, default to a valid RouteScan key unless strict
  const childEnv = { ...process.env };
  childEnv.MONAD_RPC_OVERRIDE = opts.rpc || DEFAULT_MONAD_RPC;
  // Monad-only: force routescan key unless strict
  if (!opts.strict) {
    childEnv.ETHERSCAN_API_KEY = 'routescan';
  }

  // Run, buffer combined output to optionally filter noisy Etherscan errors
  let combined = '';
  try {
    const { all } = await execa("npx", args, { cwd: projectCwd, env: childEnv, all: true });
    combined = all || '';
    if (combined) process.stdout.write(combined);
  } catch (e) {
    combined = e.all || '';
    const sourcifySuccess = /verified on Sourcify/i.test(combined);
    const etherscanInvalidKey = /Invalid API Key/i.test(combined);
    const etherscanNotPresent = /is not present in your project/i.test(combined);
    if (!opts.strict && sourcifySuccess && (etherscanInvalidKey || etherscanNotPresent)) {
      let filtered = combined
        .replace(/hardhat-verify found[\s\S]*?Etherscan:[\s\S]*?(\n\n|$)/i, '')
        .replace(/Etherscan:[\s\S]*?(\n\n|$)/i, '')
        .replace(/Invalid API Key.*\n?/i, '')
        .replace(/is not present in your project.*\n?/i, '');
      filtered = filtered.trimEnd() + '\n';
      if (filtered) process.stdout.write(filtered);
      process.exit(0);
      return;
    }
    if (combined) process.stdout.write(combined);
    process.exit(e.exitCode || 1);
  } finally {
    // Cleanup the override config file
    try { fs.rmSync(path.join(projectCwd, ".mon-verify.config.js"), { force: true }); } catch (_) {}
  }
}

run();


