// Preloaded into the node stand-in: shows install.sh another machine's facts.
const set = (name, value) => Object.defineProperty(process, name, { value, configurable: true });
const env = process.env;
if (env.STUB_NODE) set("versions", { ...process.versions, node: env.STUB_NODE });
if (env.STUB_ARCH) set("arch", env.STUB_ARCH);
const glibc = env.STUB_LIBC === "musl" ? undefined : "2.36";
if (env.STUB_LIBC === "none") set("report", undefined);
else set("report", { getReport: () => ({ header: { glibcVersionRuntime: glibc } }) });
