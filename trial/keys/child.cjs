// A program setup starts after the questions: `line` reads a line as usual, `wait` waits to be stopped.
if (process.argv[2] === "line") {
  const rl = require("node:readline").createInterface({ input: process.stdin, output: process.stdout });
  rl.question("CHILD_Q: ", (a) => { console.log("CHILD_GOT=<" + a + ">"); rl.close(); });
} else if (process.argv[2] === "npm" || process.argv[2] === "stubborn") {
  // A stand-in for npm: asked once, `npm` tidies up and ends by itself; `stubborn` goes on.
  // npm starts programs of its own; `grand` stands for one, in the same console.
  require("node:child_process").spawn(process.execPath, [__filename, process.argv[2] === "stubborn" ? "grand-deaf" : "grand"], { stdio: "ignore" });
  let asked = 0;
  process.on("SIGINT", () => {
    console.log("NPM_ASKED " + ++asked);
    if (process.argv[2] === "npm" && asked === 1) setTimeout(() => { console.log("NPM_TIDIED"); process.exit(1); }, 3000);
  });
  console.log("NPM_WORKING");
  setInterval(() => {}, 1000);
} else if (process.argv[2] === "grand" || process.argv[2] === "grand-deaf") {
  if (process.argv[2] === "grand-deaf") process.on("SIGINT", () => {});
  setInterval(() => {}, 1000);
} else {
  console.log("CHILD_WAITING");
  setTimeout(() => {}, 60000);
}
