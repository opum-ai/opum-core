#!/usr/bin/env node
"use strict";

// The published `opum` bin: plain Node CommonJS, no dependencies, no Bun APIs.
// Its whole job is to load the built CLI and pass the exit code through. It is
// kept deliberately tiny so `npm install -g @opum-ai/core` works on a machine
// with Node and nothing else (ADR section 2; the module launchers' pattern).
const { join } = require("node:path");

const { main, runUpdate, setupFolderGone } = require("../dist/cli.js");

const failed = (error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`opum: ${message}\n`);
  process.exitCode = 1;
};
const argv = process.argv.slice(2);

// setup waits for answers and downloads, so it answers later; its code is loaded for it alone.
async function setup(args) {
  if (setupFolderGone(args)) return 1;
  const { runSetup, realSetupDeps } = require("../dist/setup/run.js");
  const { stdin, stdout, stderr } = process;
  const terminal = Boolean(stdin.isTTY && stdout.isTTY);
  return runSetup(args, { stdin, stdout, stderr, terminal }, realSetupDeps(join(__dirname, "..")));
}

try {
  // update waits for npm after Ctrl-C, so it answers later.
  if (argv[0] === "update") runUpdate(argv.slice(1)).then((code) => (process.exitCode = code), failed);
  else if (argv[0] === "setup") setup(argv.slice(1)).then((code) => (process.exitCode = code), failed);
  else process.exitCode = main(argv);
} catch (error) {
  failed(error);
}
