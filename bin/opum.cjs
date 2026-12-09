#!/usr/bin/env node
"use strict";

// The published `opum` bin: plain Node CommonJS, no dependencies, no Bun APIs.
// Its whole job is to load the built CLI and pass the exit code through. It is
// kept deliberately tiny so `npm install -g @opum-ai/core` works on a machine
// with Node and nothing else (ADR section 2; the module launchers' pattern).
const { main } = require("../dist/cli.js");

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`opum: ${message}\n`);
  process.exitCode = 1;
}
