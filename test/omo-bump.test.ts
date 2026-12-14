import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { addUnreleasedChange } from "../scripts/omo-bump.js";

const HEADER = "# Changelog\n\nIntro.\n\n";
const NOTE = "- OmO 5.1.79 (engine senpi 2026.11.18-3), up from 5.1.69.";

test("addUnreleasedChange opens a Changed section in an empty [Unreleased]", () => {
  const before = `${HEADER}## [Unreleased]\n\n## [0.2.1] - 2026-10-15\n\n- old\n`;
  assert.equal(
    addUnreleasedChange(before, NOTE),
    `${HEADER}## [Unreleased]\n\n### Changed\n\n${NOTE}\n\n## [0.2.1] - 2026-10-15\n\n- old\n`,
  );
});

test("addUnreleasedChange appends to an existing Changed list and leaves other sections alone", () => {
  const before = `${HEADER}## [Unreleased]\n\n### Changed\n\n- a\n  wrapped\n\n### Fixed\n\n- b\n\n## [0.2.1] - x\n\n### Changed\n\n- old\n`;
  assert.equal(
    addUnreleasedChange(before, NOTE),
    `${HEADER}## [Unreleased]\n\n### Changed\n\n- a\n  wrapped\n${NOTE}\n\n### Fixed\n\n- b\n\n## [0.2.1] - x\n\n### Changed\n\n- old\n`,
  );
});

test("addUnreleasedChange puts Changed before other [Unreleased] sections when it is missing", () => {
  const before = `${HEADER}## [Unreleased]\n\n### Fixed\n\n- b\n`;
  assert.equal(
    addUnreleasedChange(before, NOTE),
    `${HEADER}## [Unreleased]\n\n### Changed\n\n${NOTE}\n\n### Fixed\n\n- b\n`,
  );
  assert.throws(() => addUnreleasedChange(`${HEADER}## [0.2.1]\n`, NOTE));
});

test("addUnreleasedChange fills an empty Changed heading with a properly spaced list", () => {
  const before = `${HEADER}## [Unreleased]\n\n### Changed\n\n## [0.2.1] - x\n`;
  assert.equal(
    addUnreleasedChange(before, NOTE),
    `${HEADER}## [Unreleased]\n\n### Changed\n\n${NOTE}\n\n## [0.2.1] - x\n`,
  );
});

test("a retry cannot ship yesterday's latest, but an explicit version stays pinned", (t) => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "omo-bump-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "scripts"));
  const script = join(root, "scripts/omo-bump.ts");
  copyFileSync(new URL("../scripts/omo-bump.ts", import.meta.url), script);
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module", dependencies: { "omo-ai": "5.1.90" } }));
  writeFileSync(join(root, "npm"), '#!/bin/sh\n[ "$1" = view ] || exit 1\necho "$LATEST"\n', { mode: 0o755 });
  const check = (latest: string, version = "") =>
    spawnSync(process.execPath, ["--import", "tsx", script, "--check", version], {
      encoding: "utf8",
      env: { ...process.env, PATH: root, LATEST: latest },
    });
  const stale = check("5.1.111");
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /tested 5\.1\.90.*target is now 5\.1\.111/);
  assert.equal(check("5.1.90").status, 0);
  assert.equal(check("5.1.111", "5.1.90").status, 0);
  assert.equal(check("5.1.90", "5.1.91").status, 1);
});
