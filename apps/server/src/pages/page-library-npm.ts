import { createHash } from "node:crypto";
import { gunzipSync } from "node:zlib";

/**
 * The libraries Settings offers under "Available": Kith downloads each from the npm registry when
 * the user presses Add. Each names the one browser bundle Kith takes from each package (a fixed
 * path, never chosen by the package): nothing else in the tarball is kept, and nothing in it runs
 * (no install, no package scripts).
 */
export interface AvailablePackage {
  name: string;
  files: Array<{ path: string; file: string; kind: "script" | "style" }>;
}

export interface AvailableLibrary {
  id: string;
  name: string;
  license: string;
  use: string;
  /** In the order they go into a page. The last one's version names the library's. */
  packages: AvailablePackage[];
  /** The package whose version is the library's version. */
  primary: string;
}

export const AVAILABLE_LIBRARIES: readonly AvailableLibrary[] = [
  {
    id: "plotly",
    name: "Plotly",
    license: "MIT",
    use: "interactive charts with Plotly.newPlot(element, data, layout, { displaylogo: false }); no geo or map traces (scattergeo, choropleth, map*, mapbox*): they fetch from the network and fail",
    packages: [
      {
        name: "plotly.js-dist-min",
        files: [{ path: "package/plotly.min.js", file: "plotly.min.js", kind: "script" }],
      },
    ],
    primary: "plotly.js-dist-min",
  },
  {
    id: "d3",
    name: "D3",
    license: "ISC",
    use: "SVG drawn from data with the d3 global (d3.select, scales, axes, shapes)",
    packages: [
      {
        name: "d3",
        files: [{ path: "package/dist/d3.min.js", file: "d3.min.js", kind: "script" }],
      },
    ],
    primary: "d3",
  },
  {
    id: "vega-lite",
    name: "Vega-Lite",
    license: "BSD-3-Clause",
    use: "charts from a JSON spec with vegaEmbed(element, spec, { actions: false, ast: true }) (ast: true is required: the page may not compile code at run time), data inline in the spec",
    packages: [
      {
        name: "vega",
        files: [{ path: "package/build/vega.min.js", file: "vega.min.js", kind: "script" }],
      },
      {
        name: "vega-lite",
        files: [
          { path: "package/build/vega-lite.min.js", file: "vega-lite.min.js", kind: "script" },
        ],
      },
      {
        name: "vega-embed",
        files: [
          { path: "package/build/vega-embed.min.js", file: "vega-embed.min.js", kind: "script" },
        ],
      },
    ],
    primary: "vega-lite",
  },
  {
    id: "echarts",
    name: "ECharts",
    license: "Apache-2.0",
    use: "charts with echarts.init(element).setOption(option); maps only with echarts.registerMap(name, geoJson) and the GeoJSON inline in the page",
    packages: [
      {
        name: "echarts",
        files: [{ path: "package/dist/echarts.min.js", file: "echarts.min.js", kind: "script" }],
      },
    ],
    primary: "echarts",
  },
];

/** A release must be at least this old: a bad publish has had time to be noticed. */
export const MIN_AGE_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
/** The most Kith reads of a package's metadata, a tarball, and one file inside it. */
const METADATA_MAX = 128 * 1024 * 1024;
const TARBALL_MAX = 64 * 1024 * 1024;
const UNPACKED_MAX = 128 * 1024 * 1024;
const FILE_MAX = 32 * 1024 * 1024;
const TIMEOUT_MS = 120_000;

const STABLE = /^(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})$/;

function compareVersions(a: string, b: string): number {
  const x = STABLE.exec(a)?.slice(1).map(Number) ?? [];
  const y = STABLE.exec(b)?.slice(1).map(Number) ?? [];
  for (let i = 0; i < 3; i++) {
    const diff = (x[i] ?? 0) - (y[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * The newest stable version (x.y.z, no pre-release) published at least 14 days before `now` and
 * not deprecated, from a package's registry metadata; null when there is none.
 */
export function pickVersion(meta: unknown, now: number): string | null {
  const versions = record(record(meta)?.versions);
  const time = record(record(meta)?.time);
  if (!versions || !time) return null;
  let best: string | null = null;
  for (const [version, entry] of Object.entries(versions)) {
    if (!STABLE.test(version)) continue;
    if (record(entry)?.deprecated) continue;
    const published = typeof time[version] === "string" ? Date.parse(time[version]) : Number.NaN;
    if (!Number.isFinite(published) || now - published < MIN_AGE_DAYS * DAY_MS) continue;
    if (best === null || compareVersions(version, best) > 0) best = version;
  }
  return best;
}

function octal(header: Buffer, start: number, length: number): number {
  const text = header
    .subarray(start, start + length)
    .toString("latin1")
    .replace(/[\0 ]+$/g, "")
    .trim();
  if (text === "") return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error("The package's tarball is not a valid tar file.");
  return Number.parseInt(text, 8);
}

function text(header: Buffer, start: number, length: number): string {
  const raw = header.subarray(start, start + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? raw.length : end).toString("utf8");
}

/** A path inside a package: `package/…`, plain names only (no `..`, `.`, empty or absolute parts). */
function plainPath(path: string): boolean {
  if (!path.startsWith("package/")) return false;
  return path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/**
 * The files named in `paths`, read from a gzipped tar into memory. Every other entry is skipped
 * unread; nothing is written to disk. Throws when a named file is missing, appears twice, is not
 * a regular file, or the tar is malformed.
 */
export function tarFiles(gzipped: Buffer, paths: readonly string[]): Map<string, Buffer> {
  for (const path of paths) {
    if (!plainPath(path)) throw new Error(`Kith does not take ${path} from a package.`);
  }
  let tar: Buffer;
  try {
    tar = gunzipSync(gzipped, { maxOutputLength: UNPACKED_MAX });
  } catch {
    throw new Error("The package's tarball could not be unpacked.");
  }
  const wanted = new Set(paths);
  const found = new Map<string, Buffer>();
  let offset = 0;
  let paxPath: string | null = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : (header[i] as number);
    if (octal(header, 148, 8) !== sum)
      throw new Error("The package's tarball is not a valid tar file.");
    const size = octal(header, 124, 12);
    const type = String.fromCharCode(header[156] as number);
    const body = offset + 512;
    const next = body + Math.ceil(size / 512) * 512;
    if (next > tar.length) throw new Error("The package's tarball is cut short.");
    const prefix = text(header, 345, 155);
    let name = text(header, 0, 100);
    if (prefix) name = `${prefix}/${name}`;
    if (type === "x") {
      // A pax header: its `path` names the next entry.
      const pax = tar.subarray(body, body + size).toString("utf8");
      paxPath = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(pax)?.[1] ?? null;
      offset = next;
      continue;
    }
    if (paxPath !== null) name = paxPath;
    paxPath = null;
    if (wanted.has(name)) {
      if (type !== "0" && type !== "\0") throw new Error(`${name} in the package is not a file.`);
      if (found.has(name)) throw new Error(`${name} appears twice in the package.`);
      if (size > FILE_MAX) throw new Error(`${name} in the package is too large.`);
      found.set(name, Buffer.from(tar.subarray(body, body + size)));
    }
    offset = next;
  }
  for (const path of paths) {
    if (!found.has(path)) throw new Error(`The package has no ${path}.`);
  }
  return found;
}

async function readLimited(response: Response, max: number, what: string): Promise<Buffer> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > max) throw new Error(`The ${what} is too large.`);
  const chunks: Buffer[] = [];
  let total = 0;
  if (!response.body) return Buffer.alloc(0);
  for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
    total += chunk.length;
    if (total > max) throw new Error(`The ${what} is too large.`);
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/** True when `bytes` match one of the sha512 hashes in an npm `dist.integrity` (SRI) string. */
function matchesIntegrity(bytes: Buffer, integrity: string): boolean {
  const digest = createHash("sha512").update(bytes).digest("base64");
  return integrity
    .split(/\s+/)
    .some((entry) => entry.startsWith("sha512-") && entry.slice(7).split("?")[0] === digest);
}

export interface DownloadInput {
  /** The npm registry, e.g. https://registry.npmjs.org (tests: a local stand-in). */
  registryUrl: string;
  name: string;
  /** The files to take, as paths inside the tarball (`package/…`). */
  paths: readonly string[];
  now: number;
  fetch?: typeof fetch;
}

/**
 * Downloads one package from the npm registry, by Kith's server (a user action in Settings): the
 * newest stable version at least 14 days old, its tarball checked against the sha512 `integrity`
 * the registry lists for it, and only the named files taken from it.
 */
export async function downloadPackage(
  input: DownloadInput,
): Promise<{ version: string; files: Map<string, Buffer> }> {
  const get = input.fetch ?? fetch;
  const registry = new URL(
    input.registryUrl.endsWith("/") ? input.registryUrl : `${input.registryUrl}/`,
  );
  const metaUrl = new URL(encodeURIComponent(input.name).replace(/^%40/, "@"), registry);
  const metaResponse = await get(metaUrl, {
    headers: { accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!metaResponse.ok)
    throw new Error(`The npm registry answered ${metaResponse.status} for ${input.name}.`);
  let meta: unknown;
  try {
    meta = JSON.parse(
      (await readLimited(metaResponse, METADATA_MAX, `${input.name} metadata`)).toString("utf8"),
    );
  } catch (error) {
    if (error instanceof Error && error.message.includes("too large")) throw error;
    throw new Error(`The npm registry's answer for ${input.name} is not JSON.`);
  }
  const version = pickVersion(meta, input.now);
  if (version === null)
    throw new Error(
      `No stable version of ${input.name} was published at least ${MIN_AGE_DAYS} days ago.`,
    );
  const dist = record(record(record(record(meta)?.versions)?.[version])?.dist);
  const tarballUrl = typeof dist?.tarball === "string" ? dist.tarball : null;
  const integrity = typeof dist?.integrity === "string" ? dist.integrity : null;
  if (!tarballUrl || !integrity?.includes("sha512-"))
    throw new Error(`The npm registry lists no sha512 integrity for ${input.name} ${version}.`);
  let tarball: URL;
  try {
    tarball = new URL(tarballUrl);
  } catch {
    throw new Error(`The tarball address for ${input.name} ${version} is not valid.`);
  }
  // Only from the registry itself.
  if (tarball.origin !== registry.origin)
    throw new Error(`The tarball for ${input.name} ${version} is not on the npm registry.`);
  const tarResponse = await get(tarball, {
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!tarResponse.ok)
    throw new Error(
      `The npm registry answered ${tarResponse.status} for ${input.name} ${version}.`,
    );
  const bytes = await readLimited(tarResponse, TARBALL_MAX, `${input.name} tarball`);
  if (!matchesIntegrity(bytes, integrity))
    throw new Error(
      `The ${input.name} ${version} tarball does not match the integrity the npm registry lists.`,
    );
  return { version, files: tarFiles(bytes, input.paths) };
}
