#!/usr/bin/env node
// Reservation stub for @opum-ai/core (DEC-325 option A).
//
// This package exists so the first 1.0.0 release candidate cannot become the
// default install: a package's first publish sets `latest` whatever dist-tag
// is used. It is deprecated with the same text it prints here.
//
// The notice text is PENDING D4 (opum-doc). If it changes, rebuild and
// re-measure every hash in the runbook before the operator's 18 December
// sitting; the published bytes must be the reviewed bytes.
process.stderr.write(
  "not released yet; install @opum-ai/context and @opum-ai/tasks\n",
);
process.exit(1);
