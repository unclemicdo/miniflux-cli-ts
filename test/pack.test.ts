/**
 * Assert the npm tarball ships the public surface only: English README,
 * changelog, license, dist, and the agent skill directory.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

function run(cmd: string, args: string[], opts: { cwd?: string } = {}): string {
  const isWin = process.platform === "win32";
  const quoteArg = (value: string): string =>
    isWin && /\s/.test(value) ? `"${value}"` : value;
  const result = spawnSync(quoteArg(cmd), args.map(quoteArg), {
    encoding: "utf8",
    shell: isWin,
    cwd: opts.cwd,
  });
  assert.equal(
    result.status,
    0,
    result.error?.message || result.stderr || result.stdout,
  );
  return result.stdout;
}

test("npm pack ships English README/CHANGELOG and excludes locale READMEs", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "miniflux-cli-pack-"));
  try {
    run(process.execPath, ["scripts/locale-readmes.mjs", "hide"]);
    try {
      const pack = run("npm", ["pack", "--pack-destination", dir, "--ignore-scripts"]);
      const tarballLine = pack.trim().split(/\r?\n/).pop()?.trim() ?? "";
      const tgz = path.join(dir, path.basename(tarballLine));
      const files = run("tar", ["-tzf", path.basename(tgz)], {
        cwd: dir,
      })
        .trim()
        .split(/\r?\n/)
        .filter(Boolean)
        .sort();
      assert.ok(files.includes("package/README.md"));
      assert.ok(files.includes("package/CHANGELOG.md"));
      assert.ok(files.includes("package/LICENSE"));
      assert.ok(files.includes("package/skills/miniflux-cli/SKILL.md"));
      assert.ok(files.includes("package/skills/miniflux-cli/references/search.md"));
      const localeReadmes = files.filter(
        (name) => /^package\/README\./i.test(name) && name !== "package/README.md",
      );
      assert.deepEqual(localeReadmes, []);
      assert.equal(files.some((name) => name.startsWith("package/docs/")), false);
      assert.equal(files.some((name) => name.startsWith("package/.gitea/")), false);
      assert.equal(files.some((name) => name.startsWith("package/src/")), false);
    } finally {
      run(process.execPath, ["scripts/locale-readmes.mjs", "restore"]);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
