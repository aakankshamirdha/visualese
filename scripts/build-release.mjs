import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { runReleaseChecks } from "./release-check.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: "inherit",
      ...options
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`${command} exited with status ${code}`));
    });
  });
}

const { version, runtimeFiles } = await runReleaseChecks();
const staging = await mkdtemp(join(tmpdir(), "visualese-release-"));
const dist = join(root, "dist");
const output = join(dist, `visualese-${version}.zip`);

try {
  for (const relativePath of runtimeFiles) {
    const destination = join(staging, relativePath);
    await mkdir(dirname(destination), { recursive: true });
    await copyFile(join(root, relativePath), destination);
  }

  await mkdir(dist, { recursive: true });
  await rm(output, { force: true });
  await run("zip", ["-X", "-q", output, ...runtimeFiles], {
    cwd: staging
  });
  console.log(`Built ${basename(output)}`);
} finally {
  await rm(staging, { recursive: true, force: true });
}
