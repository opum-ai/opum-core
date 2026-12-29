// Measurement only, never merges. The built questions of dev in a real console window.
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const dist = path.join(process.env.CORE, "dist");
const { openQuestions } = require(path.join(dist, "setup", "questions.js"));
const { startProgramAsync } = require(path.join(dist, "launcher", "start-program.js"));
const T = require(path.join(dist, "setup", "texts.js"));
const [mode, out] = process.argv.slice(2);
const note = (line) => { if (out) fs.appendFileSync(out, line + "\n"); };
const say = (line) => { console.log(line); note(line); };
const sleep = (ms) => new Promise((later) => setTimeout(later, ms));
const items = ["opum-output-styles", "proof-skills", "test-skills", "yaml-lsp"].map((name) => ({ name, installed: false }));
const list = T.skillList(items.map(({ name }) => ({ name, text: "About " + name, needs: null, only: null, notes: [], installed: false })));

(async () => {
  const q = openQuestions(process.stdin, process.stdout);
  const ask = () => q.confirm(T.PRODUCT_QUESTIONS.tasks);
  const stopped = (value) => { if (value === null) { process.exitCode = 130; say("STOPPED close=" + q.close()); return true; } return false; };
  if (mode === "answers") {
    const a = await ask(); if (stopped(a)) return;
    const b = await q.confirm(T.PRODUCT_QUESTIONS.context); if (stopped(b)) return;
    const c = await q.pick(list, items); if (stopped(c)) return;
    say("R=" + JSON.stringify([a, b, c]) + " close=" + q.close());
  } else if (mode === "one") {
    note("ASKING");
    const a = await ask();
    note("answer=" + a);
    if (a === true) note("WOULD-INSTALL");
    if (stopped(a)) return;
    say("R=" + a + " close=" + q.close());
  } else if (mode === "late") {
    say("SLEEPING"); await sleep(4000);
    const a = await ask(); if (stopped(a)) return;
    say("R=" + a + " close=" + q.close());
  } else if (mode === "between") {
    const a = await ask(); if (stopped(a)) return;
    say("FIRST=" + a + " close=" + q.close());
    say("SLEEPING"); await sleep(4000);
    const b = await q.confirm(T.PRODUCT_QUESTIONS.context); if (stopped(b)) return;
    say("R=" + b + " close=" + q.close());
  } else if (mode === "npm" || mode === "stubborn") {
    // As setup runs npm: the question answered, the reader closed, then a start that is never forced.
    const a = await ask(); if (stopped(a)) return;
    say("FIRST=" + a + " close=" + q.close());
    const result = await startProgramAsync(process.execPath, [path.join(__dirname, "child.cjs"), mode],
      { cwd: __dirname, show: true, neverForce: { onFirstPress: () => say("Waiting for npm to finish cleanly.") } }, {});
    say("END " + result.outcome + " " + result.ending);
    if (result.outcome === "stopped") process.exitCode = 130;
  } else if (mode === "after") {
    const a = await ask(); if (stopped(a)) return;
    say("FIRST=" + a + " close=" + q.close());
    await new Promise((done) => spawn(process.execPath, [path.join(__dirname, "child.cjs"), "line"], { stdio: "inherit" }).on("exit", done));
    const result = await startProgramAsync(process.execPath, [path.join(__dirname, "child.cjs"), "wait"],
      { cwd: __dirname, timeoutMs: 60000, show: true }, {});
    say("CHILD " + result.outcome);
    if (result.outcome === "stopped") process.exitCode = 130;
  }
})();
