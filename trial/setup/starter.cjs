#!/usr/bin/env node
"use strict";
// TRIAL ONLY, in place of bin/opum.cjs: `setup` isn't wired into the command yet.
const { join } = require("node:path");
const argv = process.argv.slice(2);
if (argv[0] === "setup") {
  const { runSetup, realSetupDeps } = require("../dist/setup/run.js");
  const io = { stdout: process.stdout, stderr: process.stderr, terminal: Boolean(process.stdin.isTTY && process.stdout.isTTY) };
  runSetup(argv.slice(1), io, realSetupDeps(join(__dirname, ".."))).then((code) => { process.exitCode = code; });
} else {
  process.exitCode = require("../dist/cli.js").main(argv);
}
