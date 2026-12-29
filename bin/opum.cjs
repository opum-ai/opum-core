#!/usr/bin/env node
"use strict";

// The published `opum` bin: plain Node CommonJS, no dependencies, no Bun APIs.
// Its whole job is to load the built CLI and pass the exit code through. It is
// kept deliberately tiny so `npm install -g @opum-ai/core` works on a machine
// with Node and nothing else (ADR section 2; the module launchers' pattern).
const { main, runUpdate } = require("../dist/cli.js");

const failed = (error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`opum: ${message}\n`);
  process.exitCode = 1;
};
const argv = process.argv.slice(2);

try {
  // update waits for npm after Ctrl-C, so it answers later.
  if (argv[0] === "update") runUpdate().then((code) => (process.exitCode = code), failed);
  else process.exitCode = main(argv);
} catch (error) {
  failed(error);
}
