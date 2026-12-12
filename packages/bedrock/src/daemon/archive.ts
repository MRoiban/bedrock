import { lstat, mkdir, readdir, rm, symlink } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { gitProvenance, checkoutRoot } from "../version";
import { requireSpace } from "../disk";
import { diskFull, BedrockError } from "../error";

export async function run(command: string[], cwd?: string, env?: Record<string, string>) {
  const child = Bun.spawn(command, { ...(cwd ? { cwd } : {}), ...(env ? { env: { ...process.env, ...env } } : {}), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill("SIGKILL"), 120000);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    if (code !== 0 && /no space left on device|disk quota exceeded|ENOSPC|EDQUOT/i.test(stderr + stdout)) throw diskFull(cwd ?? command.at(-1)!);
    if (code !== 0) throw new BedrockError("DEPLOY_COMMAND_FAILED", `${command[0]} failed: ${(stderr || stdout).trim()}`, "Check the archive, package dependencies, and network connection, then retry.");
    return stdout;
  } finally { clearTimeout(timer); }
}

export async function extract(archive: string, release: string) {
  const names = await run(["tar", "-tzf", archive]);
  for (const name of names.trim().split("\n")) {
    if (/^[\\/]|:/.test(name) || name.split(/[\\/]/).some(part => ["..", "node_modules", ".bedrock", ".git"].includes(part))) {
      throw new BedrockError("UNSAFE_ARCHIVE", "Archive contains an unsafe or excluded path.", "Tar the pebble directory without node_modules, .bedrock, .git, or parent paths.");
    }
  }
  const entries = await run(["tar", "-tvzf", archive]);
  if (entries.split("\n").filter(Boolean).some(line => !["-", "d"].includes(line[0]!))) {
    throw new BedrockError("UNSAFE_ARCHIVE", "Archive contains links or special files.", "Deploy regular files and directories only; replace symbolic links with files.");
  }
  // gzip stores the uncompressed size modulo 4 GiB: a cheap lower bound.
  const file = Bun.file(archive);
  const trailer = new DataView(await file.slice(Math.max(0, file.size - 4)).arrayBuffer());
  await requireSpace(resolve(archive, ".."), trailer.getUint32(0, true));
  await mkdir(release, { recursive: true });
  await run(["tar", "-xzf", archive, "--no-same-owner", "--no-same-permissions", "-C", release]);
}

async function firstPartyPackages() {
  const bedrockDir = resolve(import.meta.dir, "../..");
  const parent = resolve(bedrockDir, "..");
  const directories = (await readdir(parent, { withFileTypes: true }))
    .filter(entry => (entry.isDirectory() || entry.isSymbolicLink()) && !entry.name.startsWith("."))
    .map(entry => join(parent, entry.name));
  // Published installations put sibling first-party packages under the npm scope.
  const scoped = join(parent, "@bedrock");
  const scopedEntries = await readdir(scoped, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return [];
  });
  directories.push(...scopedEntries.filter(entry => entry.isDirectory() || entry.isSymbolicLink()).map(entry => join(scoped, entry.name)));
  const packages = [{ name: "bedrock", dir: bedrockDir }];
  for (const dir of directories) {
    const file = Bun.file(join(dir, "package.json"));
    if (!await file.exists()) continue;
    const pkg = await file.json();
    if (typeof pkg.name === "string" && /^@bedrock\/[a-z0-9_-]+$/.test(pkg.name)) packages.push({ name: pkg.name, dir });
  }
  // Peers such as React fill in only for releases that do not install their own.
  const peers: { name: string; dir: string }[] = [];
  for (const { dir } of packages) {
    const pkg = await Bun.file(join(dir, "package.json")).json();
    for (const name of Object.keys(pkg.peerDependencies ?? {})) {
      if (packages.some(item => item.name === name) || peers.some(item => item.name === name)) continue;
      try {
        peers.push({ name, dir: resolve(Bun.resolveSync(`${name}/package.json`, dir), "..") });
      } catch (error) {
        if (!pkg.peerDependenciesMeta?.[name]?.optional) throw new BedrockError("DAEMON_PEER_MISSING", `Daemon package ${pkg.name} needs peer ${name}.`, `Install ${name} alongside the daemon's first-party packages.`);
      }
    }
  }
  return { packages, peers };
}

export async function installRelease(release: string) {
  const { packages, peers } = await firstPartyPackages();
  const path = join(release, "package.json");
  if (await Bun.file(path).exists()) {
    const pkg = await Bun.file(path).json();
    // First-party packages are owned by the daemon, never fetched from a release manifest.
    for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      if (pkg[section]) for (const { name } of packages) delete pkg[section][name];
    }
    await Bun.write(path, JSON.stringify(pkg, null, 2) + "\n");
    const lock = Bun.file(join(release, "bun.lock"));
    let frozen = false;
    if (await lock.exists()) {
      // A standalone Bun lock pins third parties. A workspace root may describe unrelated packages.
      const data = Bun.JSONC.parse(await lock.text()) as { workspaces?: Record<string, Record<string, Record<string, unknown>>> };
      const root = data.workspaces?.[""];
      if (root && Object.keys(data.workspaces!).length === 1) {
        for (const section of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
          for (const { name } of packages) if (root[section]) delete root[section][name];
        }
        await Bun.write(join(release, "bun.lock"), JSON.stringify(data));
        frozen = true;
      }
    }
    if (!frozen) await rm(join(release, "bun.lock"), { force: true });
    await Promise.all(["bun.lockb", "package-lock.json", "yarn.lock"].map(name => rm(join(release, name), { force: true })));
    if (Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies, ...pkg.peerDependencies }).length) {
      await run([process.execPath, "install", "--production", ...(frozen ? ["--frozen-lockfile"] : [])], release);
    }
  }
  await mkdir(join(release, "node_modules"), { recursive: true });
  for (const { name, dir } of packages) {
    const target = join(release, "node_modules", name);
    await mkdir(resolve(target, ".."), { recursive: true });
    await rm(target, { recursive: true, force: true });
    await symlink(dir, target, process.platform === "win32" ? "junction" : "dir");
  }
  const lock = Bun.file(join(release, "bun.lock"));
  const sha256 = await lock.exists() ? new Bun.CryptoHasher("sha256").update(await lock.arrayBuffer()).digest("hex") : null;
  await Bun.write(join(release, ".bedrock-install.json"), JSON.stringify({ host: await gitProvenance(checkoutRoot), bun: Bun.version, lock: sha256 }));
  // The release owns its React version; the web bundler routes Bedrock's imports to it.
  for (const { name, dir } of peers) {
    const target = join(release, "node_modules", name);
    if (await exists(target)) continue;
    await mkdir(resolve(target, ".."), { recursive: true });
    await symlink(dir, target, process.platform === "win32" ? "junction" : "dir");
  }
}

async function exists(path: string) {
  return lstat(path).then(() => true, () => false);
}

export async function createArchive(dir: string, archive: string) {
  // Create the output before tar reads directory mtimes when TMPDIR is inside the source.
  await Bun.write(resolve(archive), "");
  // macOS tar synthesizes ._* AppleDouble entries from extended attributes unless COPYFILE_DISABLE is set.
  await run(["tar", "--exclude=node_modules", "--exclude=.bedrock", "--exclude=.git", "--exclude=._*", "--exclude=.DS_Store", "--exclude=.env", "--exclude=.env.*", `--exclude=./${relative(resolve(dir), resolve(archive)).split("\\").join("/")}`, "-czf", resolve(archive), "-C", resolve(dir), "."], undefined, { COPYFILE_DISABLE: "1" });
}
