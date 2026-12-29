// A program setup starts after the questions: `line` reads a line as usual, `wait` waits to be stopped.
if (process.argv[2] === "line") {
  const rl = require("node:readline").createInterface({ input: process.stdin, output: process.stdout });
  rl.question("CHILD_Q: ", (a) => { console.log("CHILD_GOT=<" + a + ">"); rl.close(); });
} else {
  console.log("CHILD_WAITING");
  setTimeout(() => {}, 60000);
}
