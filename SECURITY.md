# Security Policy

## Reporting a vulnerability

Please report security vulnerabilities privately — do **not** open a public issue.

- Preferred: GitHub's [private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability)
  ("Report a vulnerability" under the repository's **Security** tab).
- Or email **jeremy.newhouse@salientdata.ai**.

We will acknowledge your report and work with you on a fix and coordinated disclosure.

## Secrets & tokens

`@opum-ai/core` stores and reads no credentials. The programs `opum` starts are
the package manager that installed it — npm or bun, for `opum add`, `opum
update` and `opum list` — and the installed modules (`opum-context`,
`opum-tasks`, `opum-tracker`) when you run `opum <name>`. Nothing else runs.

## Scope & supported versions

Security fixes go into the latest release of `@opum-ai/core`.
