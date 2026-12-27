// OCORE-79: the one place that says what a release version is. A release version is
// X.Y.Z (qualifies, goes to `latest`) or X.Y.Z-rc.N (for trying out, goes to
// `release-candidate`, never qualifies), and X.Y.Z is the `version` in package.json of
// the commit that is packed or released. The workflow jobs that run no repository code
// repeat the pattern in their own shell line; a test holds each of them to this one.
export const RELEASE_VERSION = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-rc\.[1-9][0-9]*)?$/;

export const VERSION_FORM = "X.Y.Z or X.Y.Z-rc.N";

export const isReleaseVersion = (version) => typeof version === "string" && RELEASE_VERSION.test(version);
export const isRc = (version) => version.includes("-rc.");

/** Why `version` is not a release of the package.json that was committed; empty means it is. */
export function committedVersionProblems(version, manifest) {
  if (!isReleaseVersion(version)) return [`version ${JSON.stringify(version)} is not ${VERSION_FORM}`];
  const committed = manifest?.version;
  if (committed !== version.split("-")[0])
    return [`the release version ${JSON.stringify(version)} does not match the version ${JSON.stringify(committed)} in package.json of this commit`];
  return [];
}

/** True when release version `a` sorts above release version `b`. Both must have the release form. */
export function isHigher(a, b) {
  const parts = (version) => {
    const [, major, minor, patch, rc] = RELEASE_VERSION.exec(version);
    // A stable version sorts above every rc of the same X.Y.Z.
    return [BigInt(major), BigInt(minor), BigInt(patch), rc === undefined ? 1n : 0n, BigInt(rc?.slice("-rc.".length) ?? 0)];
  };
  const [x, y] = [parts(a), parts(b)];
  const at = x.findIndex((value, index) => value !== y[index]);
  return at !== -1 && x[at] > y[at];
}
