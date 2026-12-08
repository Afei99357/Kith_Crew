// The Node.js versions Kith runs on: 22.18 or newer in the 22 line, 23.6 or newer (Kith starts
// .ts helper files from a clone, which needs type stripping on by default; the npm package
// keeps the same floor so the two never differ). Plain JavaScript that any Node can load, so
// an old Node gets this message instead of a syntax error.

/** True when `version` ("22.18.0") is one Kith runs on. */
export function nodeSupported(version) {
  const [major, minor] = String(version).split(".").map(Number);
  if (!Number.isFinite(major) || !Number.isFinite(minor)) return false;
  return major > 23 || (major === 23 && minor >= 6) || (major === 22 && minor >= 18);
}

export const NODE_TOO_OLD = (version) =>
  `Kith needs Node.js 22.18 or newer (or 23.6 or newer); this is Node.js ${version}. Install a newer Node.js from https://nodejs.org and run kithcrew again.`;
