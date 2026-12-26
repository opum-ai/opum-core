# Security Policy

## Reporting a vulnerability

Please report security vulnerabilities privately — do **not** open a public issue.

- Preferred: GitHub's [private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)
  ("Report a vulnerability" under the repository's **Security** tab).
- Or email **jeremy.newhouse@salientdata.ai**.

We will acknowledge your report and work with you on a fix and coordinated disclosure.

## Secrets & tokens

`@opum-ai/core` stores and reads no credentials. `opum add`, `opum update` and
`opum list` run npm or bun, and opum also runs them to find out which of them
holds the installation. `opum <name>` runs the `opum-<name>` command on PATH —
`opum-context`, `opum-tasks` and `opum-tracker` when the modules are installed, or
any other `opum-` command, whoever published it. When `opum add` refuses because
this opum was installed with pnpm, yarn or Volta, it runs the pair-mate module's
command with `--version`. On Windows, some `.cmd` and `.bat` command files run
through cmd.exe.

## Scope & supported versions

Security fixes go into the latest release of `@opum-ai/core`.
