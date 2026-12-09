#!/usr/bin/env node
// Reservation stub for @opum-ai/core (DEC-325 option A).
//
// This package exists so the first 1.0.0 release candidate cannot become the
// default install: a package's first publish sets `latest` whatever dist-tag
// is used. It is deprecated with the same text it prints here.
//
// The notice text is DEC-330 D4. It names @opum-ai/lore and @opum-ai/quest
// because those packages exist on npm today; @opum-ai/context and
// @opum-ai/tasks are themselves 0.0.0 stubs until 28 December.
process.stderr.write(
  "not released yet; install @opum-ai/lore and @opum-ai/quest\n",
);
process.exit(1);
