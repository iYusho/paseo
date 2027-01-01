import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { access, mkdir, readdir, readFile, rename } from "node:fs/promises";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { promisify } from "node:util";
import { isNightlyVersion } from "@getpaseo/protocol/release-track";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import type { DaemonSelfUpdateLogger, DaemonSelfUpdatePhase } from "./daemon-self-updater.js";

const execFileAsync = promisify(execFile);

export const GITHUB_RELEASES_BASE_URL = "https://github.com/iYusho/paseo/releases";

const STABLE_MANIFEST_FILENAME = "latest-linux.yml";
const NIGHTLY_MANIFEST_FILENAME = "nightly-linux.yml";
const STABLE_CHECKSUMS_FILENAME = "SHA256SUMS-desktop-linux.txt";
const NIGHTLY_TAG_REGEX = /^v(\d+\.\d+\.\d+-nightly\.\d+\.\d+)$/;

const PackageJsonVersionSchema = z.object({ version: z.string().min(1) }).passthrough();
const DesktopManifestSchema = z.object({ version: z.string().min(1) }).passthrough();

export type LinuxTarballTrack = "latest" | "nightly";

export interface LinuxDesktopTarballInstall {
  version: string;
  installRoot: string;
  resourcesDir: string;
  asarPath: string;
  serverPackageRoot: string;
  cliPath: string;
  track: LinuxTarballTrack;
}

export interface GithubReleaseTarballUpdateOptions {
  onProgress: (phase: DaemonSelfUpdatePhase) => void;
  logger: DaemonSelfUpdateLogger;
}

export interface GithubReleaseTarballCli {
  detectInstall(serverPackageRoot: string | null): Promise<LinuxDesktopTarballInstall | null>;
  validateInstall(install: LinuxDesktopTarballInstall, daemonVersion: string | null): string | null;
  update(
    install: LinuxDesktopTarballInstall,
    options: GithubReleaseTarballUpdateOptions,
  ): Promise<string>;
}

export interface GithubReleaseTarballCliConfig {
  releasesBaseUrl?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  fetchImpl?: typeof fetch;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function hasDesktopLayout(rootDir: string): Promise<boolean> {
  // Check a file inside app.asar rather than app.asar itself because Electron's
  // ASAR-patched fs rejects access() on an archive root path with ENOENT.
  const [hasAsar, hasCli, hasBinary, hasWrapperBinary] = await Promise.all([
    pathExists(path.join(rootDir, "resources", "app.asar", "package.json")),
    pathExists(path.join(rootDir, "resources", "bin", "paseo")),
    pathExists(path.join(rootDir, "Paseo")),
    pathExists(path.join(rootDir, "Paseo.bin")),
  ]);
  return hasAsar && hasCli && (hasBinary || hasWrapperBinary);
}

async function readPackageVersion(packageDir: string): Promise<string | null> {
  const packageJsonPath = path.join(packageDir, "package.json");
  try {
    const raw = await readFile(packageJsonPath, "utf8");
    const parsed = PackageJsonVersionSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data.version : null;
  } catch {
    return null;
  }
}

export function resolveLinuxTarballArch(arch: string = process.arch): string {
  if (arch === "x64" || arch === "arm64") {
    return arch;
  }
  throw new Error(`Unsupported Linux architecture for GitHub release tarball update: ${arch}`);
}

export async function detectDesktopTarballInstall(
  serverPackageRoot: string | null,
  platform: NodeJS.Platform = process.platform,
): Promise<LinuxDesktopTarballInstall | null> {
  if (platform !== "linux" || !serverPackageRoot) {
    return null;
  }

  // Expected layout inside unpacked Desktop tar.gz:
  // <installRoot>/resources/app.asar/node_modules/@getpaseo/server
  const appAsarDir = path.resolve(serverPackageRoot, "..", "..", "..");
  const resourcesDir = path.dirname(appAsarDir);
  const installRoot = path.dirname(resourcesDir);

  if (path.basename(appAsarDir) !== "app.asar" || path.basename(resourcesDir) !== "resources") {
    return null;
  }

  if (!(await hasDesktopLayout(installRoot))) {
    return null;
  }

  const version =
    (await readPackageVersion(appAsarDir)) ?? (await readPackageVersion(serverPackageRoot));
  if (!version) {
    return null;
  }

  return {
    version,
    installRoot,
    resourcesDir,
    asarPath: appAsarDir,
    serverPackageRoot,
    cliPath: path.join(resourcesDir, "bin", "paseo"),
    track: isNightlyVersion(version) ? "nightly" : "latest",
  };
}

export function validateDesktopTarballInstall(
  install: LinuxDesktopTarballInstall,
  daemonVersion: string | null,
): string | null {
  if (daemonVersion && install.version !== daemonVersion) {
    return `This daemon is not running from the desktop tarball install version (disk has ${install.version}, daemon is ${daemonVersion}).`;
  }
  return null;
}

export function parseLatestNightlyTagFromAtom(atomXml: string): string {
  const linkMatches = atomXml.matchAll(/\/releases\/tag\/([^"<\s]+)/g);
  for (const match of linkMatches) {
    const candidate = match[1]?.trim() ?? "";
    if (NIGHTLY_TAG_REGEX.test(candidate)) {
      return candidate;
    }
  }
  const titleMatches = atomXml.matchAll(/<title>([^<]+)<\/title>/g);
  for (const match of titleMatches) {
    const candidate = match[1]?.trim() ?? "";
    if (NIGHTLY_TAG_REGEX.test(candidate)) {
      return candidate;
    }
  }
  throw new Error("Unable to find a Nightly release tag in GitHub releases Atom feed");
}

export function parseSha256Sums(checksumText: string, assetName: string): string | null {
  for (const rawLine of checksumText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([a-f0-9]{64})\s+\*?(.+)$/i.exec(line);
    if (!match) continue;
    const [, hash, fileEntry] = match;
    if (path.basename(fileEntry.trim()) === assetName) {
      return hash.toLowerCase();
    }
  }
  return null;
}

async function computeFileSha256(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

async function fetchText(fetchImpl: typeof fetch, url: string): Promise<string> {
  const response = await fetchImpl(url, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} ${response.statusText} fetching ${url}`);
  }
  return await response.text();
}

async function downloadFile(
  fetchImpl: typeof fetch,
  url: string,
  destinationPath: string,
): Promise<void> {
  const response = await fetchImpl(url, { redirect: "follow" });
  if (!response.ok || !response.body) {
    throw new Error(`HTTP ${response.status} ${response.statusText} downloading ${url}`);
  }
  await pipeline(
    Readable.fromWeb(response.body as unknown as WebReadableStream<Uint8Array>),
    createWriteStream(destinationPath),
  );
}

async function resolveExtractedDesktopRoot(extractDir: string): Promise<string> {
  if (await hasDesktopLayout(extractDir)) {
    return extractDir;
  }

  for (const entry of await readdir(extractDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(extractDir, entry.name);
    if (await hasDesktopLayout(candidate)) {
      return candidate;
    }
  }

  throw new Error(
    "Extracted desktop tarball does not contain Paseo executable and resources/app.asar",
  );
}

export class DefaultGithubReleaseTarballCli implements GithubReleaseTarballCli {
  private readonly releasesBaseUrl: string;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly fetchImpl: typeof fetch;

  constructor(config: GithubReleaseTarballCliConfig = {}) {
    this.releasesBaseUrl = (config.releasesBaseUrl ?? GITHUB_RELEASES_BASE_URL).replace(/\/+$/, "");
    this.platform = config.platform ?? process.platform;
    this.arch = config.arch ?? process.arch;
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async detectInstall(
    serverPackageRoot: string | null,
  ): Promise<LinuxDesktopTarballInstall | null> {
    return await detectDesktopTarballInstall(serverPackageRoot, this.platform);
  }

  validateInstall(
    install: LinuxDesktopTarballInstall,
    daemonVersion: string | null,
  ): string | null {
    return validateDesktopTarballInstall(install, daemonVersion);
  }

  async update(
    install: LinuxDesktopTarballInstall,
    options: GithubReleaseTarballUpdateOptions,
  ): Promise<string> {
    const tarArch = resolveLinuxTarballArch(this.arch);
    const { targetVersion, releaseTag, checksumsFilename } = await this.resolveReleaseTarget(
      install.track,
    );

    if (targetVersion === install.version) {
      return targetVersion;
    }

    const assetName = `Paseo-${targetVersion}-${tarArch}.tar.gz`;
    const downloadBaseUrl = `${this.releasesBaseUrl}/download/${releaseTag}`;
    const tarballUrl = `${downloadBaseUrl}/${assetName}`;
    const checksumsUrl = `${downloadBaseUrl}/${checksumsFilename}`;

    options.onProgress("downloading");

    const parentDir = path.dirname(install.installRoot);
    const workDir = path.join(parentDir, `.paseo-update-${process.pid}-${Date.now()}`);
    const tarballPath = path.join(workDir, assetName);
    const extractDir = path.join(workDir, "extract");
    const backupDir = path.join(workDir, "backup");

    await mkdir(extractDir, { recursive: true });

    try {
      const checksumText = await fetchText(this.fetchImpl, checksumsUrl);
      const expectedSha256 = parseSha256Sums(checksumText, assetName);
      if (!expectedSha256) {
        throw new Error(`Missing SHA-256 entry for ${assetName} in ${checksumsFilename}`);
      }

      await downloadFile(this.fetchImpl, tarballUrl, tarballPath);
      const actualSha256 = await computeFileSha256(tarballPath);
      if (actualSha256 !== expectedSha256) {
        throw new Error(
          `SHA-256 checksum mismatch for ${assetName}: expected ${expectedSha256}, got ${actualSha256}`,
        );
      }

      options.onProgress("installing");
      await execFileAsync("tar", ["-xzf", tarballPath, "-C", extractDir]);

      const extractedRoot = await resolveExtractedDesktopRoot(extractDir);
      await rename(install.installRoot, backupDir);
      try {
        await rename(extractedRoot, install.installRoot);
      } catch (swapError) {
        try {
          if (!(await pathExists(install.installRoot)) && (await pathExists(backupDir))) {
            await rename(backupDir, install.installRoot);
          }
        } catch (rollbackError) {
          options.logger.error(
            { err: rollbackError },
            "Failed to roll back desktop tarball directory after swap error",
          );
        }
        throw swapError;
      }

      return targetVersion;
    } finally {
      // Use rm -rf because Electron's ASAR-patched fs.rm fails with ENOTEMPTY
      // when deleting a directory containing an app.asar archive.
      await execFileAsync("rm", ["-rf", workDir]);
    }
  }

  private async resolveReleaseTarget(track: LinuxTarballTrack): Promise<{
    targetVersion: string;
    releaseTag: string;
    checksumsFilename: string;
  }> {
    if (track === "nightly") {
      const atomXml = await fetchText(this.fetchImpl, `${this.releasesBaseUrl}.atom`);
      const releaseTag = parseLatestNightlyTagFromAtom(atomXml);
      const manifestUrl = `${this.releasesBaseUrl}/download/${releaseTag}/${NIGHTLY_MANIFEST_FILENAME}`;
      const manifestText = await fetchText(this.fetchImpl, manifestUrl);
      const manifest = DesktopManifestSchema.parse(parseYaml(manifestText));
      return {
        targetVersion: manifest.version,
        releaseTag,
        checksumsFilename: `SHA256SUMS-${manifest.version}-linux.txt`,
      };
    }

    const manifestUrl = `${this.releasesBaseUrl}/latest/download/${STABLE_MANIFEST_FILENAME}`;
    const manifestText = await fetchText(this.fetchImpl, manifestUrl);
    const manifest = DesktopManifestSchema.parse(parseYaml(manifestText));
    return {
      targetVersion: manifest.version,
      releaseTag: `v${manifest.version}`,
      checksumsFilename: STABLE_CHECKSUMS_FILENAME,
    };
  }
}

export const githubReleaseTarballCli = new DefaultGithubReleaseTarballCli();
