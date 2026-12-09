import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The streams the CLI writes through. Injecting them keeps the command
 * testable without capturing process stdout; the published bin passes the
 * process streams and nothing else.
 */
export interface CliIo {
  stdout: { write(chunk: string): void };
  stderr: { write(chunk: string): void };
}

const USAGE = `Usage: opum <command> [options]
       opum <name> [args...]

Commands:
  list             List installed modules
  add <module>     Install a module
  update           Move installed modules to one version together

Options:
  --version        Print the version
  --help           Print this help
`;

/** The version in this package's own package.json, read at run time. */
export function packageVersion(): string {
  const manifest = JSON.parse(
    readFileSync(join(__dirname, "..", "package.json"), "utf8"),
  ) as { version: string };
  return manifest.version;
}

/**
 * Runs one `opum` invocation and returns its exit code. The launcher dispatch,
 * the installer commands and the module listing land in OCORE-5 and OCORE-6;
 * this skeleton exists so the package, the Node bin and CI can be proved first.
 */
export function main(
  argv: readonly string[],
  io: CliIo = { stdout: process.stdout, stderr: process.stderr },
): number {
  const command = argv[0];
  switch (command) {
    case undefined:
    case "--help":
    case "-h":
      io.stdout.write(USAGE);
      return 0;
    case "--version":
    case "-v":
      io.stdout.write(`${packageVersion()}\n`);
      return 0;
    case "list":
      io.stdout.write("no modules installed\n");
      return 0;
    case "add":
    case "update":
    case "remove":
      io.stderr.write(`opum: '${command}' is not implemented in this build yet\n`);
      return 2;
    default:
      io.stderr.write(`opum: unknown command '${command}'\n\n${USAGE}`);
      return 2;
  }
}
