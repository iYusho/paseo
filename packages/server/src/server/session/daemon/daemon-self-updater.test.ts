import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import {
  DaemonSelfUpdateInProgressError,
  DaemonSelfUpdater,
  type DaemonSelfUpdateRuntime,
  type DaemonSelfUpdatePhase,
} from "./daemon-self-updater.js";
import {
  DefaultGithubReleaseTarballCli,
  detectDesktopTarballInstall,
} from "./github-release-cli.js";
import {
  DefaultNpmGlobalPaseoCli,
  type CommandResult,
  type NpmGlobalPaseoInstall,
} from "./npm-global-cli.js";

interface TestLogger {
  errors: Array<{ obj: object; msg?: string }>;
  warnings: Array<{ obj: object; msg?: string }>;
  error(obj: object, msg?: string): void;
  warn(obj: object, msg?: string): void;
}

type Inspection = NpmGlobalPaseoInstall | Error;
type RuntimeCall = "inspect" | "install";

const globalRoot = "/global/lib";
const globalNodeModules = `${globalRoot}/node_modules`;
const cliPackagePath = `${globalNodeModules}/@getpaseo/cli`;
const npmServerPackageRoot = `${cliPackagePath}/node_modules/@getpaseo/server`;
const sourceServerPackageRoot = "/repo/packages/server";

function npmGlobalPaseoInstall(
  version: string,
  options?: { linked?: boolean },
): NpmGlobalPaseoInstall {
  return {
    version,
    packagePath: cliPackagePath,
    globalRootPath: globalRoot,
    isLinked: options?.linked === true,
  };
}

function createLogger(): TestLogger {
  return {
    errors: [],
    warnings: [],
    error(obj, msg) {
      this.errors.push({ obj, msg });
    },
    warn(obj, msg) {
      this.warnings.push({ obj, msg });
    },
  };
}

function createRuntime(input: {
  inspections: Inspection[];
  currentServerPackageRoot?: string | null;
  installResult?: CommandResult;
  calls?: RuntimeCall[];
}): DaemonSelfUpdateRuntime {
  const calls = input.calls ?? [];
  return {
    npm: {
      async inspect() {
        calls.push("inspect");
        const inspection = input.inspections.shift();
        if (!inspection) {
          throw new Error("Unexpected npm global install inspection");
        }
        if (inspection instanceof Error) {
          throw inspection;
        }
        return inspection;
      },
      async install() {
        calls.push("install");
        return input.installResult ?? { exitCode: 0, stdout: "changed 42 packages", stderr: "" };
      },
    },
    installOrigin: {
      resolveCurrentServerPackageRoot() {
        return input.currentServerPackageRoot ?? npmServerPackageRoot;
      },
    },
  };
}

async function runUpdate(input: {
  runtime: DaemonSelfUpdateRuntime;
  daemonVersion?: string | null;
  desktopManaged?: boolean;
  phases?: DaemonSelfUpdatePhase[];
}) {
  const logger = createLogger();
  const updater = new DaemonSelfUpdater(input.runtime);
  const phases = input.phases ?? [];
  const result = await updater.update({
    daemonVersion: input.daemonVersion ?? "0.1.15",
    desktopManaged: input.desktopManaged ?? false,
    onProgress: (phase) => phases.push(phase),
    logger,
  });
  return { result, logger, phases };
}

describe("DaemonSelfUpdater", () => {
  test("probes and updates the running install's prefix when npm defaults elsewhere", async () => {
    const prefix = mkdtempSync(path.join(tmpdir(), "custom npm prefix "));
    onTestFinished(() => rmSync(prefix, { recursive: true, force: true }));
    const root = process.platform === "win32" ? prefix : path.join(prefix, "lib");
    const packagePath = path.join(root, "node_modules", "@getpaseo", "cli");
    mkdirSync(packagePath, { recursive: true });
    const commands: string[][] = [];
    let version = "0.1.15";
    const npm = new DefaultNpmGlobalPaseoCli(async (_command, args) => {
      commands.push(args);
      if (args[args.indexOf("--prefix") + 1] !== prefix) {
        return { exitCode: 1, stdout: "{}", stderr: "No CLI in npm's default prefix" };
      }
      if (args.includes("install")) version = "0.1.96";
      return {
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({
          path: root,
          dependencies: { "@getpaseo/cli": { version, path: packagePath } },
        }),
      };
    });
    const { result } = await runUpdate({
      runtime: {
        npm,
        installOrigin: {
          resolveCurrentServerPackageRoot: () =>
            path.join(packagePath, "node_modules", "@getpaseo", "server"),
        },
      },
    });
    expect(result).toEqual({ success: true, error: null, newVersion: "0.1.96" });
    expect(commands).toHaveLength(3);
    expect(commands.map((args) => args.slice(-2))).toEqual([
      ["--prefix", prefix],
      ["--prefix", prefix],
      ["--prefix", prefix],
    ]);
  });

  test("keeps a Nightly install on npm's nightly dist-tag and a Stable one on latest", async () => {
    const prefix = mkdtempSync(path.join(tmpdir(), "paseo-npm-prefix-"));
    onTestFinished(() => rmSync(prefix, { recursive: true, force: true }));
    const root = process.platform === "win32" ? prefix : path.join(prefix, "lib");
    const packagePath = path.join(root, "node_modules", "@getpaseo", "cli");
    mkdirSync(packagePath, { recursive: true });
    const installs: string[] = [];
    for (const version of ["0.21.4-nightly.20261214.1", "0.21.3"]) {
      const npm = new DefaultNpmGlobalPaseoCli(async (_command, args) => {
        if (args.includes("install")) {
          installs.push(args[2]);
        }
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            path: root,
            dependencies: { "@getpaseo/cli": { version, path: packagePath } },
          }),
        };
      });
      const { result } = await runUpdate({
        runtime: {
          npm,
          installOrigin: {
            resolveCurrentServerPackageRoot: () =>
              path.join(packagePath, "node_modules", "@getpaseo", "server"),
          },
        },
        daemonVersion: version,
      });
      expect(result).toMatchObject({ success: true, error: null });
    }
    expect(installs).toEqual(["@getpaseo/cli@nightly", "@getpaseo/cli@latest"]);
  });

  test("refuses a Desktop-managed daemon without touching npm", async () => {
    const calls: RuntimeCall[] = [];
    const runtime = createRuntime({ calls, inspections: [] });

    const { result, phases } = await runUpdate({ runtime, desktopManaged: true });

    expect(result).toEqual({
      success: false,
      error: "This daemon is managed by Paseo Desktop. Update Paseo Desktop on the host.",
      newVersion: null,
    });
    expect(phases).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("updates a daemon that is running from the npm global cli install", async () => {
    const calls: RuntimeCall[] = [];
    const runtime = createRuntime({
      calls,
      inspections: [npmGlobalPaseoInstall("0.1.15"), npmGlobalPaseoInstall("0.1.96")],
    });

    const { result, phases } = await runUpdate({ runtime });

    expect(result).toEqual({
      success: true,
      error: null,
      newVersion: "0.1.96",
    });
    expect(phases).toEqual(["starting", "downloading", "installing", "complete"]);
    expect(calls).toEqual(["inspect", "install", "inspect"]);
  });

  test("does not run install when npm global cli is missing", async () => {
    const calls: RuntimeCall[] = [];
    const runtime = createRuntime({
      calls,
      inspections: [new Error("@getpaseo/cli is not installed with npm -g on this host")],
    });

    const { result, phases } = await runUpdate({ runtime });

    expect(result.success).toBe(false);
    expect(result.error).toBe("@getpaseo/cli is not installed with npm -g on this host");
    expect(phases).toEqual(["starting"]);
    expect(calls).toEqual(["inspect"]);
  });

  test("does not update a daemon whose version does not match the npm global cli", async () => {
    const calls: RuntimeCall[] = [];
    const runtime = createRuntime({
      calls,
      inspections: [npmGlobalPaseoInstall("0.1.15")],
    });

    const { result } = await runUpdate({ runtime, daemonVersion: "0.1.96" });

    expect(result).toEqual({
      success: false,
      error:
        "This daemon is not running from the npm global @getpaseo/cli install (global npm has 0.1.15, daemon is 0.1.96).",
      newVersion: null,
    });
    expect(calls).toEqual(["inspect"]);
  });

  test("does not update a daemon running outside the npm global package tree", async () => {
    const calls: RuntimeCall[] = [];
    const runtime = createRuntime({
      calls,
      currentServerPackageRoot: sourceServerPackageRoot,
      inspections: [npmGlobalPaseoInstall("0.1.15")],
    });

    const { result } = await runUpdate({ runtime });

    expect(result).toEqual({
      success: false,
      error: "This daemon is not running from the npm global @getpaseo/cli install.",
      newVersion: null,
    });
    expect(calls).toEqual(["inspect"]);
  });

  test("does not update linked global installs", async () => {
    const runtime = createRuntime({
      inspections: [npmGlobalPaseoInstall("0.1.15", { linked: true })],
    });

    const { result } = await runUpdate({ runtime });

    expect(result).toEqual({
      success: false,
      error:
        "The global @getpaseo/cli install is linked; self-update only supports normal npm global installs.",
      newVersion: null,
    });
  });

  test("rejects concurrent update requests", async () => {
    const calls: RuntimeCall[] = [];
    let resolveInstall: ((result: CommandResult) => void) | null = null;
    let installStartedResolve: (() => void) | null = null;
    const installStarted = new Promise<void>((resolve) => {
      installStartedResolve = resolve;
    });
    const runtime: DaemonSelfUpdateRuntime = {
      npm: {
        async inspect() {
          calls.push("inspect");
          return npmGlobalPaseoInstall("0.1.15");
        },
        async install() {
          calls.push("install");
          installStartedResolve?.();
          return new Promise<CommandResult>((resolve) => {
            resolveInstall = resolve;
          });
        },
      },
      installOrigin: {
        resolveCurrentServerPackageRoot() {
          return npmServerPackageRoot;
        },
      },
    };
    const logger = createLogger();
    const updater = new DaemonSelfUpdater(runtime);

    const firstUpdate = updater.update({
      daemonVersion: "0.1.15",
      desktopManaged: false,
      onProgress: () => {},
      logger,
    });
    await installStarted;

    await expect(
      updater.update({
        daemonVersion: "0.1.15",
        desktopManaged: false,
        onProgress: () => {},
        logger,
      }),
    ).rejects.toBeInstanceOf(DaemonSelfUpdateInProgressError);

    resolveInstall?.({ exitCode: 0, stdout: "updated", stderr: "" });
    await expect(firstUpdate).resolves.toMatchObject({ success: true });
    expect(calls).toEqual(["inspect", "install", "inspect"]);
  });

  test("detects Linux desktop tarball installs and skips non-Linux or non-tarball paths", async () => {
    const tmpRoot = mkdtempSync(path.join(tmpdir(), "paseo-detect-"));
    onTestFinished(() => rmSync(tmpRoot, { recursive: true, force: true }));
    const installRoot = createDesktopTarballTree(tmpRoot, "current", "0.21.5");
    const serverPackageRoot = path.join(
      installRoot,
      "resources",
      "app.asar",
      "node_modules",
      "@getpaseo",
      "server",
    );

    await expect(detectDesktopTarballInstall(serverPackageRoot, "linux")).resolves.toMatchObject({
      version: "0.21.5",
      installRoot,
      track: "latest",
    });
    await expect(detectDesktopTarballInstall(serverPackageRoot, "darwin")).resolves.toBeNull();
    await expect(detectDesktopTarballInstall(npmServerPackageRoot, "linux")).resolves.toBeNull();
    await expect(detectDesktopTarballInstall(sourceServerPackageRoot, "linux")).resolves.toBeNull();
  });

  test("self-updates a Linux desktop tarball install from GitHub Releases without touching npm", async () => {
    const tmpRoot = mkdtempSync(path.join(tmpdir(), "paseo-gh-stable-"));
    onTestFinished(() => rmSync(tmpRoot, { recursive: true, force: true }));
    const installRoot = createDesktopTarballTree(tmpRoot, "current", "0.21.5");
    const serverPackageRoot = path.join(
      installRoot,
      "resources",
      "app.asar",
      "node_modules",
      "@getpaseo",
      "server",
    );

    const tarball = buildDesktopTarball(tmpRoot, "0.21.6", "x64", { marker: "updated-v0.21.6" });
    const fixture = await startReleaseServer({
      "/iYusho/paseo/releases/latest/download/latest-linux.yml": "version: 0.21.6\n",
      "/iYusho/paseo/releases/download/v0.21.6/SHA256SUMS-desktop-linux.txt": `${tarball.sha256}  Paseo-0.21.6-x64.tar.gz\n`,
      "/iYusho/paseo/releases/download/v0.21.6/Paseo-0.21.6-x64.tar.gz": tarball.bytes,
    });

    const calls: RuntimeCall[] = [];
    const runtime: DaemonSelfUpdateRuntime = {
      ...createRuntime({ calls, inspections: [], currentServerPackageRoot: serverPackageRoot }),
      githubRelease: new DefaultGithubReleaseTarballCli({
        releasesBaseUrl: fixture.baseUrl,
        platform: "linux",
        arch: "x64",
      }),
    };

    const { result, phases } = await runUpdate({ runtime, daemonVersion: "0.21.5" });

    expect(result).toEqual({ success: true, error: null, newVersion: "0.21.6" });
    expect(phases).toEqual(["starting", "downloading", "installing", "complete"]);
    expect(calls).toEqual([]);
    const diskPkg = JSON.parse(
      readFileSync(path.join(installRoot, "resources", "app.asar", "package.json"), "utf8"),
    );
    expect(diskPkg.version).toBe("0.21.6");
    expect(existsSync(path.join(installRoot, "resources", "updated-v0.21.6"))).toBe(true);
    expect(readdirSync(tmpRoot).filter((name) => name.startsWith(".paseo-update-"))).toEqual([]);
  });

  test("keeps a Nightly Linux desktop tarball on the Nightly release feed", async () => {
    const tmpRoot = mkdtempSync(path.join(tmpdir(), "paseo-gh-nightly-"));
    onTestFinished(() => rmSync(tmpRoot, { recursive: true, force: true }));
    const oldVersion = "0.21.6-nightly.20261218.1";
    const newVersion = "0.21.6-nightly.20261219.1";
    const installRoot = createDesktopTarballTree(tmpRoot, "current", oldVersion);
    const serverPackageRoot = path.join(
      installRoot,
      "resources",
      "app.asar",
      "node_modules",
      "@getpaseo",
      "server",
    );

    const tarball = buildDesktopTarball(tmpRoot, newVersion, "x64");
    const fixture = await startReleaseServer({
      "/iYusho/paseo/releases.atom": [
        `<feed xmlns="http://www.w3.org/2005/Atom">`,
        `<entry><title>v0.21.6</title><link rel="alternate" href="https://github.com/iYusho/paseo/releases/tag/v0.21.6"/></entry>`,
        `<entry><title>v${newVersion}</title><link rel="alternate" href="https://github.com/iYusho/paseo/releases/tag/v${newVersion}"/></entry>`,
        `</feed>`,
      ].join(""),
      [`/iYusho/paseo/releases/download/v${newVersion}/nightly-linux.yml`]: `version: ${newVersion}\n`,
      [`/iYusho/paseo/releases/download/v${newVersion}/SHA256SUMS-${newVersion}-linux.txt`]: `${tarball.sha256}  Paseo-${newVersion}-x64.tar.gz\n`,
      [`/iYusho/paseo/releases/download/v${newVersion}/Paseo-${newVersion}-x64.tar.gz`]:
        tarball.bytes,
    });

    const runtime: DaemonSelfUpdateRuntime = {
      ...createRuntime({ inspections: [], currentServerPackageRoot: serverPackageRoot }),
      githubRelease: new DefaultGithubReleaseTarballCli({
        releasesBaseUrl: fixture.baseUrl,
        platform: "linux",
        arch: "x64",
      }),
    };

    const { result, phases } = await runUpdate({ runtime, daemonVersion: oldVersion });

    expect(result).toEqual({ success: true, error: null, newVersion });
    expect(phases).toEqual(["starting", "downloading", "installing", "complete"]);
    const diskPkg = JSON.parse(
      readFileSync(path.join(installRoot, "resources", "app.asar", "package.json"), "utf8"),
    );
    expect(diskPkg.version).toBe(newVersion);
  });

  test("rejects tarball update on SHA-256 mismatch without mutating the existing install", async () => {
    const tmpRoot = mkdtempSync(path.join(tmpdir(), "paseo-gh-tamper-"));
    onTestFinished(() => rmSync(tmpRoot, { recursive: true, force: true }));
    const installRoot = createDesktopTarballTree(tmpRoot, "current", "0.21.5");
    const serverPackageRoot = path.join(
      installRoot,
      "resources",
      "app.asar",
      "node_modules",
      "@getpaseo",
      "server",
    );

    const tarball = buildDesktopTarball(tmpRoot, "0.21.6", "x64");
    const fixture = await startReleaseServer({
      "/iYusho/paseo/releases/latest/download/latest-linux.yml": "version: 0.21.6\n",
      "/iYusho/paseo/releases/download/v0.21.6/SHA256SUMS-desktop-linux.txt": `${"0".repeat(64)}  Paseo-0.21.6-x64.tar.gz\n`,
      "/iYusho/paseo/releases/download/v0.21.6/Paseo-0.21.6-x64.tar.gz": tarball.bytes,
    });

    const runtime: DaemonSelfUpdateRuntime = {
      ...createRuntime({ inspections: [], currentServerPackageRoot: serverPackageRoot }),
      githubRelease: new DefaultGithubReleaseTarballCli({
        releasesBaseUrl: fixture.baseUrl,
        platform: "linux",
        arch: "x64",
      }),
    };

    const { result, phases } = await runUpdate({ runtime, daemonVersion: "0.21.5" });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/SHA-256 checksum mismatch/i);
    expect(result.newVersion).toBeNull();
    expect(phases).toEqual(["starting", "downloading"]);
    const diskPkg = JSON.parse(
      readFileSync(path.join(installRoot, "resources", "app.asar", "package.json"), "utf8"),
    );
    expect(diskPkg.version).toBe("0.21.5");
  });

  test("skips downloading tarball when already on the latest GitHub Release version", async () => {
    const tmpRoot = mkdtempSync(path.join(tmpdir(), "paseo-gh-noop-"));
    onTestFinished(() => rmSync(tmpRoot, { recursive: true, force: true }));
    const installRoot = createDesktopTarballTree(tmpRoot, "current", "0.21.6");
    const serverPackageRoot = path.join(
      installRoot,
      "resources",
      "app.asar",
      "node_modules",
      "@getpaseo",
      "server",
    );

    const fixture = await startReleaseServer({
      "/iYusho/paseo/releases/latest/download/latest-linux.yml": "version: 0.21.6\n",
    });

    const runtime: DaemonSelfUpdateRuntime = {
      ...createRuntime({ inspections: [], currentServerPackageRoot: serverPackageRoot }),
      githubRelease: new DefaultGithubReleaseTarballCli({
        releasesBaseUrl: fixture.baseUrl,
        platform: "linux",
        arch: "x64",
      }),
    };

    const { result, phases } = await runUpdate({ runtime, daemonVersion: "0.21.6" });

    expect(result).toEqual({ success: true, error: null, newVersion: "0.21.6" });
    expect(phases).toEqual(["starting", "complete"]);
    expect(fixture.requestedPaths).toEqual([
      "/iYusho/paseo/releases/latest/download/latest-linux.yml",
    ]);
  });

  test("refuses tarball update when running daemonVersion differs from on-disk tarball version", async () => {
    const tmpRoot = mkdtempSync(path.join(tmpdir(), "paseo-gh-mismatch-"));
    onTestFinished(() => rmSync(tmpRoot, { recursive: true, force: true }));
    const installRoot = createDesktopTarballTree(tmpRoot, "current", "0.21.5");
    const serverPackageRoot = path.join(
      installRoot,
      "resources",
      "app.asar",
      "node_modules",
      "@getpaseo",
      "server",
    );

    const runtime: DaemonSelfUpdateRuntime = {
      ...createRuntime({ inspections: [], currentServerPackageRoot: serverPackageRoot }),
      githubRelease: new DefaultGithubReleaseTarballCli({
        releasesBaseUrl: "http://127.0.0.1:1/iYusho/paseo/releases",
        platform: "linux",
        arch: "x64",
      }),
    };

    const { result, phases } = await runUpdate({ runtime, daemonVersion: "0.21.4" });

    expect(result).toEqual({
      success: false,
      error:
        "This daemon is not running from the desktop tarball install version (disk has 0.21.5, daemon is 0.21.4).",
      newVersion: null,
    });
    expect(phases).toEqual(["starting"]);
  });
});

function createDesktopTarballTree(
  parentDir: string,
  dirName: string,
  version: string,
  options?: { marker?: string },
): string {
  const installRoot = path.join(parentDir, dirName);
  const appAsarDir = path.join(installRoot, "resources", "app.asar");
  const serverDir = path.join(appAsarDir, "node_modules", "@getpaseo", "server");
  const binDir = path.join(installRoot, "resources", "bin");
  mkdirSync(serverDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  writeFileSync(path.join(installRoot, "Paseo"), "fake-electron-binary");
  writeFileSync(path.join(binDir, "paseo"), "#!/bin/sh\necho paseo\n");
  writeFileSync(
    path.join(appAsarDir, "package.json"),
    JSON.stringify({ name: "paseo-desktop", version }),
  );
  writeFileSync(
    path.join(serverDir, "package.json"),
    JSON.stringify({ name: "@getpaseo/server", version }),
  );
  if (options?.marker) {
    writeFileSync(path.join(installRoot, "resources", options.marker), "ok");
  }
  return installRoot;
}

function buildDesktopTarball(
  tmpRoot: string,
  version: string,
  arch: string,
  options?: { marker?: string },
): { bytes: Buffer; sha256: string } {
  const stageParent = path.join(tmpRoot, `stage-${version}`);
  const rootName = `Paseo-${version}-${arch}`;
  createDesktopTarballTree(stageParent, rootName, version, options);
  const tarballPath = path.join(tmpRoot, `${rootName}.tar.gz`);
  execFileSync("tar", ["-czf", tarballPath, "-C", stageParent, rootName]);
  const bytes = readFileSync(tarballPath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { bytes, sha256 };
}

async function startReleaseServer(routes: Record<string, string | Buffer>) {
  const requestedPaths: string[] = [];
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    requestedPaths.push(reqUrl.pathname);
    const body = routes[reqUrl.pathname];
    if (body === undefined) {
      res.statusCode = 404;
      res.end("Not Found");
      return;
    }
    res.statusCode = 200;
    res.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/iYusho/paseo/releases`,
    requestedPaths,
  };
}
