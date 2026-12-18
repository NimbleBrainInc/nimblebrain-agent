import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Every published `:<sha>` and release tag must be one index holding linux/amd64 and
// linux/arm64, or a host of the missing platform pulls nothing it can run. Each guard
// step runs as written, with `docker` and `aws` stubbed to serve a fixture manifest.

const root = join(import.meta.dir, "../..");

type Step = { name?: string; run?: string };
type Doc = { jobs?: Record<string, { steps?: Step[] }> };

const script = (path: string, name: string): string => {
  const doc = Bun.YAML.parse(readFileSync(join(root, path), "utf8")) as Doc;
  const run = Object.values(doc.jobs ?? {})
    .flatMap((job) => job.steps ?? [])
    .find((step) => step.name === name)?.run;
  if (!run) throw new Error(`${path}: no step "${name}"`);
  return run;
};

const platform = (os: string, architecture: string) => ({
  mediaType: "application/vnd.oci.image.manifest.v1+json",
  digest: `sha256:${os}${architecture}`,
  platform: { os, architecture },
});

const index = (...manifests: ReturnType<typeof platform>[]) =>
  JSON.stringify({ mediaType: "application/vnd.oci.image.index.v1+json", manifests });

const fixtures = {
  // buildx adds an attestation manifest per platform, listed as unknown/unknown.
  both: index(
    platform("linux", "amd64"),
    platform("linux", "arm64"),
    platform("unknown", "unknown"),
    platform("unknown", "unknown"),
  ),
  amd64Only: index(platform("linux", "amd64"), platform("unknown", "unknown")),
  singleManifest: JSON.stringify({
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    config: { digest: "sha256:config" },
    layers: [],
  }),
};

const REVISION = "0123456789abcdef0123456789abcdef01234567";

const dir = mkdtempSync(join(tmpdir(), "image-platforms-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const stub = (name: string, body: string) => {
  const path = join(dir, name);
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
};

// `imagetools inspect --raw` serves the fixture; `--format` serves the image config
// ci.yml checks the revision label against; `imagetools create` succeeds.
stub(
  "docker",
  `case "$*" in
  *--raw*) cat "$FIXTURE" ;;
  *--format*) echo '{"config":{"Labels":{"org.opencontainers.image.revision": "${REVISION}"}}}' ;;
esac`,
);
// An immutable repo with the source tag and no release tag yet.
stub(
  "aws",
  `case "$2" in
  describe-repositories) echo IMMUTABLE ;;
  batch-get-image) echo '{"schemaVersion":2}' ;;
  describe-images) echo None ;;
esac`,
);

const run = (source: string, fixture: string, env: Record<string, string>) => {
  const file = join(dir, "manifest.json");
  writeFileSync(file, fixture);
  return spawnSync("bash", ["-c", source], {
    cwd: dir,
    env: { PATH: `${dir}:${process.env.PATH}`, FIXTURE: file, ...env },
    encoding: "utf8",
  });
};

const cases: [string, string, Record<string, string>][] = [
  [
    "ci.yml tags the merged index",
    script(".github/workflows/ci.yml", "Tag the multi-platform image"),
    { REPO: "registry.example/agent", SHA: "abc1234", REVISION, AMD64: "", ARM64: "" },
  ],
  [
    "release.yml promotes in ECR",
    script(".github/workflows/release.yml", "Promote-by-retag in ECR"),
    { REG: "registry.example", ECR_REPO: "agent", VERSION: "v1.2.3", SRC: "abc1234" },
  ],
  [
    "release.yml distributes to GHCR",
    script(".github/workflows/release.yml", "Distribute to GHCR (imagetools copy, no rebuild)"),
    {
      REG: "registry.example",
      ECR_REPO: "agent",
      GHCR_IMAGE: "ghcr.example/agent",
      VERSION: "v1.2.3",
      SHA: "abc1234",
      PRERELEASE: "false",
    },
  ],
];

describe.each(cases)("%s", (_name, source, env) => {
  test("accepts an amd64 + arm64 index with attestations", () => {
    const result = run(source, fixtures.both, env);
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  test("rejects an index missing a platform", () => {
    const result = run(source, fixtures.amd64Only, env);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("holds 'linux/amd64', expected linux/amd64,linux/arm64");
  });

  test("rejects a single-platform manifest", () => {
    const result = run(source, fixtures.singleManifest, env);
    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain("holds '', expected linux/amd64,linux/arm64");
  });
});
