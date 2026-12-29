// The stand-in Core: records how install.sh started it. With STUB_ASK it asks two questions.
const fs = require("node:fs");
const log = (line) => fs.appendFileSync(process.env.STUB_LOG, `${line}\n`);
const args = process.argv.slice(2);
log(`core ${args.join(" ")} | tty=${Boolean(process.stdin.isTTY)}`);
if (process.env.STUB_ASK) {
  const lines = require("node:readline").createInterface({ input: process.stdin, output: process.stdout });
  lines.on("SIGINT", () => {
    setTimeout(() => {
      process.stdout.write("Stopped.\n");
      process.exit(130);
    }, 500);
  });
  lines.question("first? ", (first) => {
    lines.question("second? ", (second) => {
      log(`answers ${first},${second}`);
      lines.close();
    });
  });
}
// With STUB_WORK it is busy, as during an install: Ctrl-C reaches it and the shell as a signal.
if (process.env.STUB_WORK) {
  const work = setTimeout(() => {}, 20_000);
  process.on("SIGINT", () => {
    setTimeout(() => {
      process.stdout.write("Stopped.\n");
      clearTimeout(work);
      process.exitCode = 130;
    }, 500);
  });
  process.stdout.write("working\n");
} else process.exitCode = Number(process.env.STUB_EXIT ?? 0);
