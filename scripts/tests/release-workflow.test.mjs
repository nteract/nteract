import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";
import {runInNewContext} from "node:vm";
import {parse as parseYaml} from "yaml";

function workflow(name) {
  return readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), "utf8");
}

// Like the preview workflow contract tests, require the current plain job-ID
// layout. Layout changes must update the contract instead of silently passing.
function workflowJobs(source) {
  const parsed = new Map();
  let current;
  for (const line of source.split("\njobs:\n")[1].split("\n")) {
    const start = /^  ([a-z][a-z0-9_-]*):$/.exec(line);
    if (start) {
      current = start[1];
      assert.ok(!parsed.has(current), "duplicate workflow job");
      parsed.set(current, "");
    } else if (current) parsed.set(current, `${parsed.get(current)}${line}\n`);
  }
  return parsed;
}

const release = workflow("release-common");
const jobs = workflowJobs(release);
const validation = workflow("release-validation");
const validationJobs = workflowJobs(validation);

const ATTRIBUTION_FILES = ["LICENSE.nteract", "THIRD_PARTY_NOTICES.txt", "sbom.cdx.json"];
const DAEMON_PLATFORMS = ["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64", "windows-x64.exe", "windows-arm64.exe"];

function workflowStep(body, name) {
  const start = body.indexOf(`      - name: ${name}\n`);
  assert.ok(start >= 0, `missing step ${name}`);
  return body.slice(start).split(/\n      - /)[0];
}

test("native attribution preflights run for collector, dependency, and packaging changes", () => {
  const paths = validation.split("\n  workflow_dispatch:")[0];
  assert.match(paths, /\n  pull_request:\n    paths:/);
  for (const path of [
    "packages/runtimed-node/scripts/**", ".github/actions/install-cargo-about/**",
    "Cargo.lock", "rust-toolchain.toml", "scripts/licenses/**",
    "scripts/release-attribution.mjs", "scripts/release-about.toml",
    "scripts/tests/release-workflow.test.mjs",
  ]) assert.ok(paths.includes(`      - ${path}\n`), `missing attribution trigger: ${path}`);
});

test("license exception review dates warn after the UTC review day without failing CI", () => {
  const body = validationJobs.get("release-tag");
  const step = workflowStep(body, "Warn about overdue license exception reviews");
  assert.ok(body.indexOf("uses: actions/setup-node@v6") < body.indexOf(step));
  assert.ok(body.indexOf(step) < body.indexOf("pnpm install"));
  const program = step.match(/          node --input-type=module <<'JS'\n([\s\S]*?)          JS(?:\n|$)/)?.[1];
  assert.ok(program, "execute the actual workflow warning program");
  const records = JSON.parse(readFileSync(new URL("../licenses/plotly-exceptions.json", import.meta.url), "utf8"));
  assert.equal(records.exceptions.length, 4);
  for (const today of ["2026-12-04", "2026-12-05", "2026-12-06"]) {
    const warnings = [];
    assert.doesNotThrow(() => runInNewContext(program.replace(/^\s*import .+;\n/m, ""), {
      readFileSync(path, encoding) {
        assert.equal(path, "scripts/licenses/plotly-exceptions.json");
        assert.equal(encoding, "utf8");
        return JSON.stringify(records);
      },
      Date: class { toISOString() { return `${today}T23:59:59.999Z`; } },
      console: {log: message => warnings.push(message)},
    }));
    const overdue = records.exceptions.filter(record => today > record.reviewDate);
    assert.equal(warnings.length, overdue.length);
    for (const [index, record] of overdue.entries()) {
      assert.ok(warnings[index].startsWith("::warning::"));
      for (const value of [`${record.name}@${record.version}`, record.reviewDate, record.owner, record.trackingUrl]) {
        assert.ok(warnings[index].includes(value));
      }
    }
  }
  assert.doesNotMatch(step, /::error::|process\.exit|exitCode|throw|continue-on-error:/);
});

test("Linux attribution preflight collects native daemon and Node metadata across release OS targets without building", () => {
  const body = validationJobs.get("native-rust-attribution");
  assert.ok(body, "missing native-rust-attribution job");
  assert.match(body, /runs-on: ubuntu-24\.04/);
  const collect = workflowStep(body, "Validate native Cargo attribution without building artifacts");
  for (const prerequisite of [
    "uses: actions/checkout@v6", "uses: dsherret/rust-toolchain-file@v1",
    "uses: actions/setup-node@v6", "uses: pnpm/action-setup@v4",
    "pnpm install --frozen-lockfile --ignore-scripts", "uses: ./.github/actions/install-cargo-about",
  ]) assert.ok(body.indexOf(prerequisite) >= 0 && body.indexOf(prerequisite) < body.indexOf(collect), prerequisite);
  assert.match(collect, /import \{ collectRust \} from '\.\/scripts\/release-attribution\.mjs'/);
  assert.match(collect, /for \(const kind of \['runtimed', 'runtimed-node'\]\)/);
  assert.match(collect, /collectRust\(process\.cwd\(\), \{ kind, target \}\)/);
  const program = collect.match(/          node --input-type=module <<'JS'\n([\s\S]*?)          JS\n/)?.[1];
  assert.ok(program);
  const calls = [];
  runInNewContext(program.replace(/^\s*import .+;\n/m, ""), {
    process: {cwd: () => "/checkout"}, console: {log() {}},
    collectRust(root, {kind, target}) {
      assert.equal(root, "/checkout");
      calls.push(`${kind}:${target}`);
      return {components: [], materials: []};
    },
  });
  assert.deepEqual(calls, ["runtimed", "runtimed-node"].flatMap(kind =>
    ["x86_64-unknown-linux-gnu", "aarch64-apple-darwin", "x86_64-pc-windows-msvc"].map(target => `${kind}:${target}`)));
  assert.match(collect, /node --input-type=module/);
  assert.doesNotMatch(body, /continue-on-error:|\|\| true|collectBundledNpm|--binary|cargo build|pnpm build|build-runtime-artifacts|npm publish|upload-artifact|: write|\n    (?:needs|if):/);
});

test("Windows CRT preflight validates all actual release runner environments without compiling", () => {
  const body = validationJobs.get("windows-crt-attribution");
  assert.ok(body, "missing windows-crt-attribution job");
  assert.match(body, /runs-on: \$\{\{ matrix\.runner \}\}/);
  assert.match(body, /fail-fast: false/);
  assert.match(body, /runner: windows-2025\n\s+arch: x64\n\s+target: x86_64-pc-windows-msvc/);
  assert.match(body, /runner: windows-latest\n\s+arch: x64\n\s+target: x86_64-pc-windows-msvc/);
  assert.doesNotMatch(body, /windows-2022/);
  assert.equal(body.match(/- runner:/g)?.length, 3);
  assert.match(body, /runner: windows-11-vs2026-arm\n\s+arch: arm64\n\s+target: aarch64-pc-windows-msvc/);
  const activate = workflowStep(body, "Activate producer MSVC environment");
  const verify = workflowStep(body, "Verify producer MSVC environment");
  const collect = workflowStep(body, "Validate installed producer CRT attribution without compiling");
  const producer = workflowJobs(workflow("publish-npm")).get("pack-native");
  assert.equal(activate.match(/uses: (.+)/)[1], workflowStep(producer, "Activate producer MSVC environment").match(/uses: (.+)/)[1]);
  assert.match(activate, /arch: \$\{\{ matrix\.arch \}\}/);
  assert.match(verify, /EXPECTED_MSVC_ARCH: \$\{\{ matrix\.arch \}\}/);
  assert.equal(verify.split("        run: |\n")[1].trim(), workflowStep(producer, "Verify producer MSVC environment").split("        run: |\n")[1].trim());
  assert.ok(body.indexOf("uses: actions/checkout@v6") < body.indexOf(activate));
  assert.ok(body.indexOf(activate) < body.indexOf(verify));
  assert.ok(body.indexOf(verify) < body.indexOf(collect));
  const servicing = workflowStep(body, "Report installed SDK servicing products");
  assert.match(servicing, /Get-ItemProperty/);
  assert.match(servicing, /Select-Object DisplayName,DisplayVersion/);
  assert.ok(body.indexOf(servicing) < body.indexOf(collect));
  assert.ok(body.indexOf("uses: actions/setup-node@v6") < body.indexOf(collect));
  assert.match(body, /node-version: "24"\n\s+architecture: \$\{\{ matrix\.arch \}\}/);
  assert.equal(body.match(/uses: ilammy\/msvc-dev-cmd@/g)?.length, 1);
  assert.match(collect, /TARGET: \$\{\{ matrix\.target \}\}/);
  assert.match(collect, /import \{ collectMsvcRuntime \} from '\.\/scripts\/release-attribution\.mjs'/);
  assert.match(collect, /collectMsvcRuntime\(\{ kind: 'runtimed-node', target: process\.env\.TARGET \}, process\.env\)/);
  assert.match(collect, /node --input-type=module/);
  assert.doesNotMatch(body, /continue-on-error:|\|\| true|collectRust|collectBundledNpm|cargo |rust-toolchain|pnpm |--binary|build-runtime-artifacts|npm publish|upload-artifact|: write|NTERACT_(?:MSVC|WINDOWS_SDK)_LICENSE_FILE|\n    (?:needs|if):|\n\s+(?:sdk|toolset|vsversion):/);
});

test("Windows release producers activate a pinned native MSVC environment before every build", () => {
  const npm = workflowJobs(workflow("publish-npm")).get("pack-native");
  const producers = [
    [jobs.get("build-notebook-windows-x64"), "x64", "Generate standalone runtimed attribution"],
    [jobs.get("build-notebook-windows-arm64"), "arm64", "Generate standalone runtimed attribution"],
    [npm, "${{ matrix.target == 'win32-arm64-msvc' && 'arm64' || 'x64' }}", "Generate native binding attribution"],
  ];
  const verificationPrograms = [];
  for (const [body, arch, attributionName] of producers) {
    const activate = workflowStep(body, "Activate producer MSVC environment");
    const verify = workflowStep(body, "Verify producer MSVC environment");
    assert.match(activate, /uses: ilammy\/msvc-dev-cmd@0b201ec74fa43914dc39ae48a89fd1d8cb592756 # v1\.13\.0/);
    assert.ok(activate.split("\n").includes(`          arch: ${arch}`));
    assert.ok(verify.includes(`          EXPECTED_MSVC_ARCH: ${arch}\n`));
    assert.doesNotMatch(activate, /\n\s+(?:sdk|toolset|vsversion):/, "keep the installed producer defaults, not a different SDK");
    assert.doesNotMatch(activate + verify, /continue-on-error:/);
    for (const variable of ["VCToolsInstallDir", "VCToolsVersion", "VSINSTALLDIR", "WindowsSdkDir", "UCRTVersion", "LIB"]) {
      assert.ok(verify.includes(`'${variable}'`), `must require producer ${variable}`);
    }
    assert.match(verify, /\$env:VSCMD_ARG_TGT_ARCH -ne \$env:EXPECTED_MSVC_ARCH/);
    assert.match(verify, /Get-Command cl\.exe -ErrorAction Stop/);
    assert.match(verify, /\$compiler\.StartsWith\(\$tools, \[StringComparison\]::OrdinalIgnoreCase\)/);
    assert.ok(body.indexOf(activate) < body.indexOf(verify));
    for (const build of ["uses: dsherret/rust-toolchain-file@", "uses: ./.github/actions/build-runtime-artifacts", "run: pnpm --dir packages/runtimed-node build", "cargo build --release"]) {
      const index = body.indexOf(build);
      if (index >= 0) assert.ok(body.indexOf(verify) < index, `${build} must share the activated producer environment`);
    }
    assert.ok(body.indexOf(verify) < body.indexOf(workflowStep(body, attributionName)));
    assert.equal(body.match(/uses: ilammy\/msvc-dev-cmd@/g)?.length, 1, "do not reactivate a different toolset after compilation");
    verificationPrograms.push(verify.split("        run: |\n")[1].trim());
  }
  assert.deepEqual(verificationPrograms, Array(3).fill(verificationPrograms[0]), "all producers enforce the same compiler/environment checks");
  for (const [id, target] of [
    ["build-notebook-windows-x64", "x86_64-pc-windows-msvc"],
    ["build-notebook-windows-arm64", "aarch64-pc-windows-msvc"],
  ]) {
    const body = jobs.get(id);
    const pin = body.slice(body.indexOf("      - uses: ./.github/actions/pin-msvc-linker\n")).split("\n      - ")[0];
    assert.ok(pin.startsWith("      - uses: ./.github/actions/pin-msvc-linker\n"));
    assert.ok(body.indexOf(workflowStep(body, "Verify producer MSVC environment")) < body.indexOf(pin));
    assert.ok(body.indexOf(pin) < body.indexOf("uses: dsherret/rust-toolchain-file@"));
    assert.match(pin, new RegExp(`target: ${target}`));
  }
  for (const name of ["Activate producer MSVC environment", "Verify producer MSVC environment"]) {
    assert.match(workflowStep(npm, name), /if: startsWith\(matrix\.target, 'win32-'\)/);
  }
});

test("native Windows x64 and ARM64 smoke builds execute the producer linker pin action", () => {
  const body = validationJobs.get("windows-msvc-linker-smoke");
  assert.ok(body, "missing windows-msvc-linker-smoke job");
  assert.match(body, /fail-fast: false/);
  assert.match(body, /runner: windows-2025\n\s+arch: x64\n\s+target: x86_64-pc-windows-msvc/);
  assert.match(body, /runner: windows-11-vs2026-arm\n\s+arch: arm64\n\s+target: aarch64-pc-windows-msvc/);
  const activate = workflowStep(body, "Activate producer MSVC environment");
  const verify = workflowStep(body, "Verify producer MSVC environment");
  const pin = body.slice(body.indexOf("      - uses: ./.github/actions/pin-msvc-linker\n")).split("\n      - ")[0];
  const setupRust = "uses: dsherret/rust-toolchain-file@v1";
  const build = workflowStep(body, "Build native Cargo executable from Git Bash");
  const verifyLinker = workflowStep(body, "Confirm Cargo used the selected producer linker");
  assert.ok(body.indexOf(activate) < body.indexOf(verify));
  assert.ok(body.indexOf(verify) < body.indexOf(pin));
  assert.ok(body.indexOf(pin) < body.indexOf(setupRust));
  assert.ok(body.indexOf(setupRust) < body.indexOf(build));
  assert.ok(body.indexOf(build) < body.indexOf(verifyLinker));
  assert.match(build, /shell: bash/);
  assert.match(build, /cargo build --verbose --manifest-path .* --target "\$TARGET"/);
  assert.match(build, /cygpath -u "\$RUNNER_TEMP"/);
  assert.match(build, /tee "\$runner_temp\/msvc-linker-smoke\.log"/);
  assert.match(verifyLinker, /\$env:LINKER_ENV_NAME/);
  assert.match(verifyLinker, /\$log\.Contains\(\$linker/);
  assert.match(verifyLinker, /Test-Path \$linker/);
});

test("shared producer linker action exports a target-specific Cargo linker from verified MSVC paths", () => {
  const action = readFileSync(new URL("../../.github/actions/pin-msvc-linker/action.yml", import.meta.url), "utf8");
  assert.match(action, /EXPECTED_RUST_TARGET: \$\{\{ inputs\.target \}\}/);
  assert.match(action, /Get-Command cl\.exe -ErrorAction Stop/);
  assert.match(action, /Join-Path \(Split-Path -Parent \$compiler\) 'link\.exe'/);
  assert.match(action, /Test-Path \$linker/);
  assert.match(action, /\$linker\.StartsWith\(\$tools, \[StringComparison\]::OrdinalIgnoreCase\)/);
  assert.match(action, /"\$targetEnv=\$linker" >> \$env:GITHUB_ENV/);
  assert.ok(validation.includes("      - .github/actions/pin-msvc-linker/**\n"));
});

test("UI attribution follows production build and gates the single archive publisher", () => {
  const body = jobs.get("build-notebook-linux");
  const attribution = workflowStep(body, "Generate notebook UI attribution");
  assert.match(attribution, /if: matrix\.platform\.package_notebook_ui/);
  assert.match(attribution, /--kind notebook-ui --target wasm32-unknown-unknown/);
  assert.match(attribution, /--output notebook-ui-attribution --version "\$VERSION" --commit "\$NTERACT_BUILD_GIT_HASH"/);
  assert.match(attribution, /VERSION: \$\{\{ needs\.compute-version\.outputs\.version \}\}/);
  assert.ok(body.indexOf("run: pnpm build") < body.indexOf(attribution));
  assert.ok(body.indexOf("uses: ./.github/actions/install-cargo-about") < body.indexOf(attribution));
  const pack = workflowStep(body, "Package notebook UI for embedders");
  assert.ok(body.indexOf(attribution) < body.indexOf(pack));
  assert.match(pack, /--attribution notebook-ui-attribution/);
  assert.doesNotMatch(pack, /--license/);
  assert.doesNotMatch(attribution, /continue-on-error/);
  assert.match(workflowStep(body, "Upload notebook UI release bundle"), /path: notebook-ui-assets\//);
  assert.match(jobs.get("prerelease"), /\.\/release-assets\/nteract-\$\{\{ inputs\.version_suffix \}\}-notebook-ui\.tar\.gz\n/);
});

test("all six standalone daemon targets generate and upload attribution after building", () => {
  const runtimeSetup = readFileSync(new URL("../../.github/actions/build-runtime-artifacts/action.yml", import.meta.url), "utf8");
  assert.match(runtimeSetup, /uses: actions\/setup-node@/);
  assert.match(runtimeSetup, /pnpm install --frozen-lockfile/);
  const installer = readFileSync(new URL("../../.github/actions/install-cargo-about/action.yml", import.meta.url), "utf8");
  assert.match(installer, /default: "0\.9\.2"/);
  for (const id of ["build-linux", "build-macos", "build-notebook-windows-x64", "build-notebook-windows-arm64"]) {
    const body = jobs.get(id);
    const attribution = workflowStep(body, "Generate standalone runtimed attribution");
    const index = body.indexOf(attribution);
    for (const prerequisite of ["uses: ./.github/actions/build-runtime-artifacts", "uses: ./.github/actions/install-cargo-about", "cargo build --release"]) {
      assert.ok(body.indexOf(prerequisite) >= 0 && body.indexOf(prerequisite) < index, `${id}: ${prerequisite}`);
    }
    assert.match(attribution, /--kind runtimed --target /);
    assert.match(attribution, /--version "\$VERSION" --commit "\$NTERACT_BUILD_GIT_HASH" --binary "\$ASSET"/);
    assert.match(attribution, /VERSION: \$\{\{ needs\.compute-version\.outputs\.version \}\}/);
    assert.match(attribution, /for name in LICENSE\.nteract THIRD_PARTY_NOTICES\.txt sbom\.cdx\.json; do/);
    assert.match(attribution, /cp "daemon-attribution\/.*\$name" "\$ASSET\.\$name"/);
    assert.doesNotMatch(attribution, /continue-on-error|\|\| true/);
  }
  const linux = jobs.get("build-linux");
  const linuxAttribution = workflowStep(linux, "Generate standalone runtimed attribution");
  assert.match(linuxAttribution, /TARGET: \$\{\{ matrix\.platform\.target \}\}/);
  assert.match(linuxAttribution, /ASSET="runtimed-linux-\$ARCH"/);
  assert.match(linux, /runtimed-linux-\$\{\{ matrix\.platform\.arch \}\}\.\*/);
  const mac = jobs.get("build-macos");
  assert.match(mac, /for pair in aarch64-apple-darwin:arm64 x86_64-apple-darwin:x64; do/);
  assert.match(mac, /ASSET="runtimed-darwin-\$ARCH"/);
  for (const arch of ["arm64", "x64"]) {
    assert.ok(mac.includes(`            runtimed-darwin-${arch}.*\n`));
    const windows = jobs.get(`build-notebook-windows-${arch}`);
    const attribution = workflowStep(windows, "Generate standalone runtimed attribution");
    const target = arch === "arm64" ? "aarch64" : "x86_64";
    assert.ok(attribution.includes(`--target ${target}-pc-windows-msvc`));
    assert.ok(attribution.includes(`ASSET="daemon/runtimed-windows-${arch}.exe"`));
    assert.ok(windows.indexOf(attribution) > windows.indexOf("uses: tauri-apps/tauri-action@"), "hash the post-signing binary");
    assert.ok(windows.indexOf(attribution) > windows.indexOf("- name: Stage standalone runtimed binary"));
    assert.ok(windows.indexOf(attribution) < windows.indexOf("- name: Upload standalone runtimed binary"));
    assert.ok(windows.includes(`path: daemon/runtimed-windows-${arch}.exe*\n`));
  }
});

for (const channel of ["stable", "nightly"]) {
  for (const missing of [null, "sbom.cdx.json"]) {
    test(`${channel} release staging ${missing ? "rejects a missing sidecar" : "retains all target sidecars and publication globs"}`, (t) => {
      const fixture = mkdtempSync(join(tmpdir(), "release-attribution-"));
      t.after(() => rmSync(fixture, {recursive: true, force: true}));
      mkdirSync(join(fixture, "executables"));
      mkdirSync(join(fixture, "release-assets"));
      for (const platform of DAEMON_PLATFORMS) {
        for (const name of ATTRIBUTION_FILES) {
          if (missing === name && platform === "windows-arm64.exe") continue;
          writeFileSync(join(fixture, "executables", `runtimed-${platform}.${name}`), `${platform}:${name}`);
        }
      }
      const prepare = workflowStep(jobs.get("prerelease"), "Prepare release assets");
      const rename = prepare.match(/          DAEMON_NAME="runtimed"[\s\S]*?          fi\n/)?.[0];
      const copy = prepare.match(/^          for platform in linux-x64 [\s\S]*?^          done\n/m)?.[0];
      assert.ok(rename && copy, "exercise actual channel selection and attribution staging loop");
      const result = spawnSync("bash", ["-euo", "pipefail", "-c", rename + copy], {
        cwd: fixture, encoding: "utf8", env: {...process.env, CHANNEL: channel},
      });
      if (missing) {
        assert.notEqual(result.status, 0, "missing attribution must stop release staging");
        return;
      }
      assert.equal(result.status, 0, result.stderr);
      const basename = channel === "nightly" ? "runtimed-nightly" : "runtimed";
      const expected = DAEMON_PLATFORMS.flatMap(platform => ATTRIBUTION_FILES.map(name => `${basename}-${platform}.${name}`)).sort();
      assert.deepEqual(readdirSync(join(fixture, "release-assets")).sort(), expected);
      for (const platform of DAEMON_PLATFORMS) {
        for (const name of ATTRIBUTION_FILES) {
          assert.equal(readFileSync(join(fixture, "release-assets", `${basename}-${platform}.${name}`), "utf8"), `${platform}:${name}`);
        }
      }
      const publish = workflowStep(jobs.get("prerelease"), "Create GitHub Release");
      const patterns = ATTRIBUTION_FILES.map(name => `./release-assets/runtimed*.${name}`);
      for (const pattern of patterns) assert.ok(publish.includes(`            ${pattern}\n`));
      const expansion = spawnSync("bash", ["-c", `printf '%s\\n' ${patterns.join(" ")}`], {cwd: fixture, encoding: "utf8"});
      assert.equal(expansion.status, 0, expansion.stderr);
      assert.deepEqual(expansion.stdout.trim().split("\n").map(path => path.replace("./release-assets/", "")).sort(), expected);
    });
  }
}

test("macOS runner migration preserves ARM64 hosts and explicit release architectures", () => {
  const build = workflow("build");
  assert.doesNotMatch(build + release, /\bmacos-14(?:\b|-)/);
  assert.match(workflowJobs(build).get("build"), /name: macOS\n\s+runner: macos-15\n/);
  for (const id of ["build-macos", "build-notebook-macos-arm64", "build-notebook-macos-x64"]) {
    assert.match(jobs.get(id), /^    runs-on: macos-15$/m, `${id} must keep its ARM64 host`);
  }

  const executables = jobs.get("build-macos");
  for (const [target, arch] of [["aarch64-apple-darwin", "arm64"], ["x86_64-apple-darwin", "x64"]]) {
    assert.ok(executables.includes(`cargo build --release --target ${target} -p runt -p runtimed`));
    for (const binary of ["runt", "runtimed"]) {
      assert.ok(executables.includes(`cp target/${target}/release/${binary} ${binary}-darwin-${arch}`));
    }
    assert.match(jobs.get("build-python-wheels"), new RegExp(`runner: macos-15\\n\\s+target: ${target}\\n`));
  }
  const x64 = jobs.get("build-notebook-macos-x64");
  assert.match(x64, /run: rustup target add x86_64-apple-darwin/);
  assert.match(x64, /cargo build --release --target x86_64-apple-darwin -p runtimed -p runt -p nteract-mcp/);
  assert.match(x64, /args: --target x86_64-apple-darwin --bundles app,dmg/);
  assert.match(x64, /target\/x86_64-apple-darwin\/release\/bundle\/macos/);
});

test("Linux npm validation tests packed wrapper and addon on the oldest supported userspace", () => {
  const body = validationJobs.get("linux-node-addon");
  assert.match(body, /arch: x64\n\s+runner: ubuntu-22\.04\n/);
  assert.match(body, /arch: arm64\n\s+runner: ubuntu-22\.04-arm\n/);
  assert.match(body, /glibcVersionRuntime, '2\.35'/);
  assert.match(body, /require\.cache\[require\.resolve\(process\.env\.ADDON\)\]/);
  const install = body.indexOf('npm install --prefix "$RUNNER_TEMP/npm-linux/installed"');
  const audit = body.indexOf('node scripts/ci/audit-linux-node.mjs "$ARCH" "$ADDON"');
  const load = body.indexOf("const rt = require(wrapper)");
  assert.ok(install >= 0 && audit > install && load > audit);
  assert.doesNotMatch(body, /continue-on-error:/);
  for (const path of ["scripts/ci/audit-linux-node.mjs", "scripts/tests/audit-linux-node.test.mjs", "crates/runtimed-node/**", "Cargo.lock", "rust-toolchain.toml"]) {
    assert.ok(validation.includes(`      - ${path}\n`), `missing trigger: ${path}`);
  }
  assert.match(validationJobs.get("linux-arm64-packages"), /name: validation-npm-linux-arm64-gnu-ubuntu2404/);
  assert.doesNotMatch(validationJobs.get("linux-arm64-packages"), /name: npm-package-linux-arm64-gnu\n/);
});

function needs(id) {
  const body = jobs.get(id);
  assert.ok(body, `missing job ${id}`);
  const field = /^    needs:\s*(\[[\s\S]*?\])\s*$/m.exec(body)?.[1];
  assert.ok(field, `${id} must declare a literal needs list`);
  return field.slice(1, -1).split(",").map(value => value.trim()).filter(Boolean);
}

test("plugin publication waits for a successful release and remains optional", () => {
  const plugin = jobs.get("publish-plugin");
  assert.deepEqual(needs("publish-plugin").sort(), ["compute-version", "prerelease"]);
  // With no status-function override, GitHub requires successful dependencies.
  assert.match(plugin, /^    if: inputs\.publish_plugin_channel != ''$/m);
  assert.doesNotMatch(plugin, /^\s+continue-on-error:/m);
  assert.match(release, /      publish_plugin_channel:\n(?:        [^\n]+\n)*        default: ""/);
});

test("release qualification requires all binaries, wheel tests, and the AppImage smoke", () => {
  assert.deepEqual(needs("prerelease").sort(), [
    "build-linux",
    "build-macos",
    "build-notebook-linux",
    "build-notebook-macos-arm64",
    "build-notebook-macos-x64",
    "build-notebook-windows-arm64",
    "build-notebook-windows-x64",
    "build-python-wheels",
    "compute-version",
    "smoke-fedora-appimage",
  ]);
  // In particular, prerelease cannot depend on the optional plugin job.
  for (const id of ["prerelease", ...needs("prerelease")]) {
    if (id === "compute-version") assert.match(jobs.get(id), /^    if: inputs\.recovery_run_id == ''$/m);
    else assert.doesNotMatch(jobs.get(id), /^    (?:if|continue-on-error):/m, `${id} must fail closed`);
  }
});

test("the final tag check uses the built source and precedes release publication", () => {
  const body = jobs.get("prerelease");
  const check = body.indexOf("      - name: Verify release tag matches built source\n");
  assert.ok(check >= 0);
  const step = body.slice(check).split(/\n      - /)[0];
  assert.match(step, /TAG_NAME: v\$\{\{ needs\.compute-version\.outputs\.version \}\}/);
  assert.match(step, /SOURCE_SHA: \$\{\{ needs\.compute-version\.outputs\.source_sha \}\}/);
  assert.match(step, /run: bash scripts\/ci\/check-release-tag\.sh "\$TAG_NAME" "\$SOURCE_SHA"/);
  assert.doesNotMatch(step, /^\s+(?:if|continue-on-error):/m);
  for (const publication of ["uses: softprops/action-gh-release@", "gh release upload "]) {
    assert.ok(body.indexOf(publication) > check, `${publication} must follow tag verification`);
  }
});

test("reserve the immutable tag before any build and require it at publication", () => {
  const compute = jobs.get("compute-version");
  assert.match(compute, /SOURCE_SHA: \$\{\{ steps\.version\.outputs\.SOURCE_SHA \}\}/);
  assert.ok(compute.includes('check-release-tag.sh "$TAG_NAME" "$SOURCE_SHA" --reserve'));
  assert.deepEqual(needs("build-wasm"), ["compute-version"]);
  const body = jobs.get("prerelease");
  assert.equal(body.match(/check-release-tag\.sh "\$TAG_NAME" "\$SOURCE_SHA" --require/g)?.length, 2);
  // Existing tags select source. Passing an old SHA as target_commitish can
  // demand Workflows:write after main advances, even though Contents:write is set.
  assert.doesNotMatch(body, /^\s+target_commitish:/m);
  const github = body.indexOf("      - name: Create GitHub Release\n");
  const recheck = body.indexOf("      - name: Verify published release tag still matches built source\n");
  const updater = body.indexOf("      - name: Update ${{ inputs.updater_channel_tag }} updater channel\n");
  const notify = body.indexOf("      - name: Notify Discord\n");
  // The updater channel follows the confirmed GitHub release, in the same job.
  assert.ok(github >= 0 && recheck > github && updater > recheck && notify > updater);
  assert.match(body.slice(updater, notify), /gh release upload "\$RELEASE_UPDATER_CHANNEL_TAG" release-assets\/latest\.json --clobber/);
});

test("changelog excludes reserved tags without touching the remote", () => {
  const body = jobs.get("prerelease");
  assert.match(body, /gh api --paginate "repos\/\$GITHUB_REPOSITORY\/releases"/);
  const filter = body.indexOf("bash scripts/ci/filter-unpublished-release-tags.sh");
  assert.ok(filter >= 0 && filter < body.indexOf("CHANGELOG=$(git-cliff"));
  assert.match(body, /select\(\.draft == false\)/);
  assert.ok(body.includes("git tag -l 'v*-stable.*' --merged HEAD --sort=-creatordate"));
  assert.ok(body.includes('filter-unpublished-release-tags.sh "$RUNNER_TEMP/published-release-tags" "$TAG_NAME"'));
  assert.ok(validation.includes("      - scripts/ci/filter-unpublished-release-tags.sh\n"));
});

test("release channels serialize runs without cancelling active publication", () => {
  for (const channel of ["stable", "nightly"]) {
    const caller = workflow(`release-${channel}`);
    assert.ok(caller.includes(`concurrency:\n  group: nteract-release-${channel}\n  cancel-in-progress: false\n`));
  }
});

test("wheel recovery stays in the original workflow pair and cannot start normal release jobs", () => {
  const nightly = workflow("release-nightly");
  assert.match(nightly, /run-name:.*inputs\.recovery_run_id != ''.*Nightly wheel recovery/);
  assert.match(nightly, /recovery_run_id:\n\s+description:[^\n]+\n\s+type: string\n\s+default: ""/);
  assert.match(nightly, /recovery_run_id: \$\{\{ inputs\.recovery_run_id \|\| '' \}\}/);
  assert.match(jobs.get("compute-version"), /^    if: inputs\.recovery_run_id == ''$/m);
  const recovery = jobs.get("recover-nightly-wheel");
  assert.ok(recovery);
  assert.match(recovery, /^    if: inputs\.recovery_run_id != ''$/m);
  assert.match(recovery, /steps:\n      - name: Require the allowlisted nightly dispatch context/);
  const guard = workflowStep(recovery, "Require the allowlisted nightly dispatch context");
  assert.doesNotMatch(guard, /\$\{\{/);
  assert.match(guard, /test "\$RECOVERY_CHANNEL" = nightly/);
  assert.match(guard, /test "\$RECOVERY_RUN_ID" = 42465470406/);
  assert.doesNotMatch(recovery, /^    needs:/m);
  assert.match(recovery, /contents: read\n\s+actions: read\n\s+id-token: write/);
  assert.match(recovery, /ref: \$\{\{ github.sha \}\}\n\s+persist-credentials: false/);
  assert.match(recovery, /version: "0\.13\.7"/);
  assert.doesNotMatch(recovery, /secrets\.|contents: write|packages: write|softprops|--clobber|cargo build|uv publish|always\(\)|continue-on-error/);
  assert.doesNotMatch(workflow("release-stable"), /recovery_run_id|Nightly wheel recovery/);
  const reachesCompute = id => id === "compute-version" || needs(id).some(reachesCompute);
  for (const id of jobs.keys()) {
    if (id !== "recover-nightly-wheel") assert.ok(reachesCompute(id), `${id} must depend on normal version computation`);
  }
});

test("all three release consumers apply the shared identity guard before using source or publishing", () => {
  for (const name of ["npm-release-cli.mjs", "npm-wasm-release-cli.mjs", "editor-assets-release-cli.mjs"]) {
    const source = readFileSync(new URL(`../ci/${name}`, import.meta.url), "utf8");
    assert.match(source, /import[^;]*releaseIdentity[^;]*from ["']\.\/npm-release\.mjs["']/);
    assert.match(source, /releaseIdentity\(/);
    // A tag-started stable release counts only with evidence that main contains its commit.
    assert.match(source, /releaseTagEvidence\([^)]*refLookupsFrom\(/);
    assert.match(source, /\btag(?:: | = )await releaseTagEvidence\(/);
  }
  assert.match(validation, /scripts\/ci\/nightly-wheel-recovery\.mjs/);
  assert.match(validation, /scripts\/tests\/nightly-wheel-recovery\.test\.mjs/);
  assert.match(validation, /node --test[^\n]*scripts\/tests\/nightly-wheel-recovery\.test\.mjs/);
});

const parsedWorkflow = name => parseYaml(workflow(name));
const parsedRelease = parsedWorkflow("release-common");
const oneLine = value => String(value ?? "").replace(/\s+/g, " ").trim();
const publishEnvironment = "${{ inputs.version_suffix == 'stable' && 'release-stable' || 'release-nightly' }}";
const signingEnvironment = "${{ inputs.version_suffix == 'stable' && 'release-signing-stable' || 'release-signing' }}";

test("every release job that reads a secret or mints an OIDC token runs in its environment", () => {
  const gated = [];
  for (const [id, job] of Object.entries(parsedRelease.jobs)) {
    const secrets = [...JSON.stringify(job).matchAll(/secrets\.([A-Z0-9_]+)/g)].map(match => match[1]).filter(name => name !== "GITHUB_TOKEN");
    if (secrets.length === 0 && job.permissions?.["id-token"] !== "write") continue;
    // The attestation job mints an OIDC token with no environment: the token
    // reaches only Sigstore and the attestations API, and cannot satisfy the
    // Azure credentials or PyPI publishers, which name release environments.
    // The exemption covers the environment rule only; it never reads a secret.
    if (id === "attest-release-assets") {
      assert.deepEqual(secrets, [], `${id} must not read secrets`);
      assert.equal(job.environment, undefined, `${id} runs outside the release environments`);
      continue;
    }
    gated.push(id);
    const environment = id === "recover-nightly-wheel"
      ? "release-nightly"
      : id.startsWith("build-notebook-") || id === "sign-release-checksums" ? signingEnvironment : publishEnvironment;
    assert.equal(job.environment, environment, `${id} must run in its release environment`);
  }
  assert.deepEqual(gated.sort(), [
    "build-notebook-linux", "build-notebook-macos-arm64", "build-notebook-macos-x64",
    "build-notebook-windows-arm64", "build-notebook-windows-x64",
    "prerelease", "publish-plugin", "recover-nightly-wheel", "sign-release-checksums",
  ]);
});

test("PyPI publishes from a job in each caller, after the whole pipeline, with attestations", () => {
  // The updater channel never waits on PyPI: the reusable pipeline has no
  // PyPI step and its prerelease job mints no OIDC token.
  assert.doesNotMatch(release.replace(/^  recover-nightly-wheel:[\s\S]*?^  compute-version:/m, ""), /uv publish|gh-action-pypi-publish|setup-uv/);
  assert.deepEqual(parsedRelease.jobs.prerelease.permissions, {contents: "write"});
  assert.equal(parsedRelease.on.workflow_call.outputs.version.value, "${{ jobs.compute-version.outputs.version }}");
  assert.equal(parsedRelease.on.workflow_call.outputs.source_sha.value, "${{ jobs.compute-version.outputs.source_sha }}");

  const bodies = [];
  for (const channel of ["nightly", "stable"]) {
    const pypi = parsedWorkflow(`release-${channel}`).jobs["publish-pypi"];
    // PyPI matches the trusted publisher on job_workflow_ref and an
    // attestation on workflow_ref. Both name the caller only for a job the
    // caller defines, in the environment its publisher names.
    assert.equal(pypi.uses, undefined, `${channel} publish-pypi must not be a reusable workflow call`);
    assert.equal(pypi.environment, `release-${channel}`);
    assert.equal(pypi.needs, "release");
    // The job runs exactly when the pipeline succeeded. Only a wheel-recovery
    // run, which makes no release, may skip the upload on a successful run. A
    // guard on a release output would skip it silently if the output were
    // ever empty, and the run would end green with nothing on PyPI.
    const ran = "!cancelled() && needs.release.result == 'success'";
    assert.equal(pypi.if, channel === "nightly" ? `\${{ ${ran} && (inputs.recovery_run_id || '') == '' }}` : `\${{ ${ran} }}`);
    assert.equal(pypi["continue-on-error"], undefined);
    assert.deepEqual(pypi.permissions, {contents: "read", "id-token": "write"});
    assert.doesNotMatch(JSON.stringify(pypi), /secrets\./);
    for (const step of pypi.steps) {
      if (step.uses) assert.match(step.uses, /@[0-9a-f]{40}$/, `${step.uses} must be pinned to a commit`);
      // A skipped or tolerated step would end the release without a
      // verified, complete upload.
      assert.equal(step.if, undefined, `${step.name} must be unconditional`);
      assert.equal(step["continue-on-error"], undefined, `${step.name} must fail closed`);
    }
    const names = pypi.steps.map(step => step.name);
    assert.deepEqual(names, [
      "Checkout", "Download Python wheels", "Download release checksums",
      "Verify wheels against release checksums", "Verify release tag matches built source",
      "Publish runtimed to PyPI",
    ]);
    assert.equal(pypi.steps[0].with.ref, "${{ needs.release.outputs.source_sha }}");
    assert.equal(pypi.steps[0].with["persist-credentials"], false);
    assert.deepEqual(pypi.steps[1].with, {pattern: "wheels-*", path: "./wheels", "merge-multiple": true});
    assert.deepEqual(pypi.steps[2].with, {name: "release-checksums", path: "release-checksums"});
    // The upload is the wheel set the release checksums list, no more and no less.
    const verify = pypi.steps[3];
    assert.match(verify.run, /sha256sum --check --strict "\$RUNNER_TEMP\/wheel-sums"/);
    assert.match(verify.run, /present=\$\(find wheels -type f \| wc -l\)/);
    assert.match(verify.run, /test "\$listed" -eq "\$present"/);
    // The job can be rerun alone, long after the pipeline checked the tag.
    assert.equal(pypi.steps[4].run, 'bash scripts/ci/check-release-tag.sh "$TAG_NAME" "$SOURCE_SHA" --require');
    assert.deepEqual(pypi.steps[4].env, {TAG_NAME: "v${{ needs.release.outputs.version }}", SOURCE_SHA: "${{ needs.release.outputs.source_sha }}"});
    const publish = pypi.steps[5];
    assert.match(publish.uses, /^pypa\/gh-action-pypi-publish@[0-9a-f]{40}$/);
    // Trusted publishing only: no token input. Attestations stay at the
    // action's default, on. skip-existing would accept other bytes under a
    // filename PyPI already holds.
    assert.deepEqual(publish.with, {"packages-dir": "wheels"});
    bodies.push(JSON.stringify({...pypi, if: undefined}).replaceAll(`release-${channel}`, "release-<channel>"));
  }
  assert.equal(bodies[0], bodies[1], "the two publish-pypi jobs differ only in their environment and the recovery guard");
});

test("release checksums are written before publication, signed apart from publishing, and attested", () => {
  const prerelease = jobs.get("prerelease");
  const write = prerelease.indexOf("      - name: Write release checksums\n");
  const create = prerelease.indexOf("      - name: Create GitHub Release\n");
  assert.ok(write >= 0 && write < create, "SHA256SUMS is written before the release is created");
  assert.match(workflowStep(prerelease, "Write release checksums"), /release-checksums\.sh write release-assets wheels$/m);
  assert.match(workflowStep(prerelease, "Create GitHub Release"), /^            \.\/release-assets\/SHA256SUMS$/m);

  const sign = parsedRelease.jobs["sign-release-checksums"];
  const publish = parsedRelease.jobs["publish-release-checksums-signature"];
  const attest = parsedRelease.jobs["attest-release-assets"];
  assert.deepEqual(sign.permissions, {contents: "read"});
  assert.deepEqual(publish.permissions, {contents: "write"});
  assert.equal(publish.environment, publishEnvironment);
  assert.deepEqual(attest.permissions, {contents: "read", "id-token": "write", attestations: "write"});
  assert.equal(attest.environment, undefined);
  assert.ok(sign.needs.includes("prerelease") && publish.needs.includes("sign-release-checksums") && attest.needs.includes("prerelease"));

  // A public release is signed and attested even when a later prerelease
  // step fails, and signing/attestation failures fail the release run rather
  // than letting downstream publishers proceed behind an unsigned release.
  assert.equal(parsedRelease.jobs.prerelease.outputs.release_published, "${{ steps.release-published.outputs.release_published }}");
  const recorded = prerelease.indexOf("      - name: Record that the GitHub release is published\n");
  assert.ok(recorded > create && recorded < prerelease.indexOf("      - name: Verify published release tag still matches built source\n"), "the publication output is set right after the release is created");
  const afterRelease = "${{ !cancelled() && needs.compute-version.result == 'success' && needs.prerelease.outputs.release_published == 'true' }}";
  assert.equal(sign.if, afterRelease);
  assert.equal(attest.if, afterRelease);
  assert.equal(publish.if, "${{ !cancelled() && needs.sign-release-checksums.outputs.signed == 'true' }}");
  assert.equal(sign.outputs.signed, "${{ steps.signed.outputs.signed }}");
  assert.equal(sign.steps.at(-2).id, "signed", "the signed output is the last step that can fail");
  for (const [id, job] of [["sign-release-checksums", sign], ["publish-release-checksums-signature", publish], ["attest-release-assets", attest]]) {
    assert.equal(job["continue-on-error"], undefined, `${id} must fail the release run on error`);
    const report = job.steps.at(-1);
    assert.equal(report.if, "failure()", `${id} reports its failure`);
    assert.match(report.run, /::error::.*rerun /, `${id} failure names the job to rerun`);
  }
  for (const caller of ["release-stable", "release-nightly"]) {
    const parsedCaller = parseYaml(workflow(caller));
    const pypi = parsedCaller.jobs["publish-pypi"];
    assert.ok(pypi.needs === "release" || (Array.isArray(pypi.needs) && pypi.needs.includes("release")), `${caller} publish-pypi depends on release`);
    assert.match(String(pypi.if), /needs\.release\.result == 'success'/, `${caller} publish-pypi requires release success`);
  }

  // Only the sign job reads the checksum key, and it checks the signature
  // against the key the installer pins before anything is published.
  for (const [id, job] of Object.entries(parsedRelease.jobs)) {
    assert.equal(JSON.stringify(job).includes("RELEASE_CHECKSUMS_SIGNING_KEY"), id === "sign-release-checksums", `${id} checksum key access`);
  }
  const signBody = jobs.get("sign-release-checksums");
  assert.match(signBody, /public-key scripts\/install-linux-release "\$RUNT_BUILD_CHANNEL"/);
  assert.match(workflowStep(signBody, "Remove the decoded signing key"), /if: always\(\)/);
  assert.match(workflowStep(jobs.get("publish-release-checksums-signature"), "Confirm the published SHA256SUMS is the signed one"), /cmp signed\/SHA256SUMS published\/SHA256SUMS/);

  for (const id of ["sign-release-checksums", "publish-release-checksums-signature", "attest-release-assets"]) {
    for (const step of parsedRelease.jobs[id].steps.filter(step => step.uses)) {
      assert.match(step.uses, /^actions\/[a-z-]+@[0-9a-f]{40}$/, `${id} pins ${step.uses} to a commit`);
    }
  }
});

test("Windows signing exchanges a GitHub OIDC token, with no client secret", () => {
  assert.doesNotMatch(release, /AZURE_CLIENT_SECRET|trusted-signing-cli/);
  for (const id of ["build-notebook-windows-x64", "build-notebook-windows-arm64"]) {
    const body = jobs.get(id);
    assert.match(body, /^      id-token: write$/m, `${id} must mint an OIDC token`);
    assert.match(body, /uses: \.\/\.github\/actions\/prepare-artifact-signing/);
    assert.match(body, /args: --bundles nsis --config \$\{\{ steps\.signing\.outputs\.tauri-config \}\}/);
  }
  const tauri = JSON.parse(readFileSync(new URL("../../crates/notebook/tauri.conf.json", import.meta.url), "utf8"));
  assert.equal(tauri.bundle.windows.signCommand, undefined, "only release jobs configure Windows signing");
  const action = readFileSync(new URL("../../.github/actions/prepare-artifact-signing/action.yml", import.meta.url), "utf8");
  assert.match(action, /CLIENT_SHA512: "[A-Za-z0-9+\/]{86}=="/);
  assert.match(action, /scripts\\ci\\windows-sign\.ps1/);
});

test("release callers run only from main, and stable also from v tags", () => {
  const nightly = parsedWorkflow("release-nightly");
  assert.deepEqual(Object.keys(nightly.on).sort(), ["schedule", "workflow_dispatch"]);
  assert.equal(oneLine(nightly.jobs.release.if), "github.repository == 'nteract/nteract' && github.ref == 'refs/heads/main'");
  const stable = parsedWorkflow("release-stable");
  assert.deepEqual(stable.on.push, {tags: ["v*"]});
  assert.equal(oneLine(stable.jobs.release.if), "github.repository == 'nteract/nteract' && (github.ref == 'refs/heads/main' || startsWith(github.ref, 'refs/tags/v'))");
  for (const caller of [nightly, stable]) {
    // publish-pypi runs only on a successful release job, so a skipped guard skips it too.
    assert.deepEqual(Object.keys(caller.jobs), ["release", "publish-pypi"], "every job waits on the guarded pipeline");
    assert.equal(caller.jobs["publish-pypi"].needs, "release");
    assert.match(caller.jobs["publish-pypi"].if, /^\$\{\{ !cancelled\(\) && needs\.release\.result == 'success'(?: &&| \}\}$)/);
    assert.doesNotMatch(caller.jobs["publish-pypi"].if, /always\(\)|failure\(\)|\|\| *needs|\|\| *!/);
    assert.equal(caller.jobs.release.uses, "./.github/workflows/release-common.yml");
  }
});

// A job-level `if:` that is false skips the job before any step, checkout
// included. A job that needs a skipped job is skipped too, unless its own
// condition asks for always(), failure() or !cancelled().
function assertGuardedBefore(name, guards) {
  const {jobs: workflowJobs} = parsedWorkflow(name);
  for (const [id, guard] of Object.entries(guards)) {
    assert.equal(oneLine(workflowJobs[id].if), guard, `${name} ${id} guard`);
    assert.equal(workflowJobs[id].needs, undefined, `${name} ${id} must be a root job`);
  }
  const needs = id => [workflowJobs[id].needs ?? []].flat();
  const guarded = id => id in guards || (needs(id).length > 0 && needs(id).some(guarded));
  for (const [id, job] of Object.entries(workflowJobs)) {
    assert.ok(guarded(id), `${name} ${id} must wait on a guarded job`);
    assert.doesNotMatch(String(job.if ?? ""), /always\(\)|failure\(\)|cancelled\(\)/, `${name} ${id} must not run past a skipped guard`);
  }
}

const upstreamGuard = "github.repository == 'nteract/nteract' && github.ref == 'refs/heads/main' && (github.event_name != 'workflow_run' || (github.event.workflow_run.conclusion == 'success' && (github.event.workflow_run.head_branch == 'main' || startsWith(github.event.workflow_run.head_branch, 'v'))))";

test("workflow_run publishers and builders skip refs other than main and upstream releases from other branches", () => {
  assertGuardedBefore("publish-npm", {
    "resolve-wasm": `${upstreamGuard} && inputs.packages != 'sift'`,
    "resolve-release": upstreamGuard,
  });
  assertGuardedBefore("build-wasm-npm", {resolve: upstreamGuard});
  assertGuardedBefore("build-editor-assets", {resolve: upstreamGuard});
  assertGuardedBefore("publish-editor-assets", {
    publish: "github.repository == 'nteract/nteract' && github.ref == 'refs/heads/main' && (github.event_name != 'workflow_run' || (github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.head_branch == 'main'))",
  });
});

test("npm OIDC publishers run in npm-publish", () => {
  const publishers = Object.entries(parsedWorkflow("publish-npm").jobs).filter(([, job]) => job.permissions?.["id-token"] === "write");
  assert.deepEqual(publishers.map(([id]) => id).sort(), ["publish-native", "publish-pi", "publish-sift", "publish-sift-csv", "publish-wasm", "publish-wrapper"]);
  for (const [id, job] of publishers) assert.equal(job.environment, "npm-publish", `${id} must run in npm-publish`);
});

test("no workflow or composite action splices inputs or event fields into a run script", () => {
  const directory = new URL("../../.github/", import.meta.url);
  const files = [
    ...readdirSync(new URL("workflows/", directory)).filter(file => file.endsWith(".yml")).map(file => new URL(`workflows/${file}`, directory)),
    ...readdirSync(new URL("actions/", directory)).map(dir => new URL(`actions/${dir}/action.yml`, directory)),
  ];
  for (const file of files) {
    const parsed = parseYaml(readFileSync(file, "utf8"));
    const steps = [
      ...Object.values(parsed.jobs ?? {}).flatMap(job => job.steps ?? []),
      ...(parsed.runs?.steps ?? []),
    ];
    for (const step of steps) {
      assert.doesNotMatch(String(step.run ?? ""), /\$\{\{[^}]*\b(inputs\.|github\.event\.|github\.head_ref)/, `${file.pathname} step ${step.name ?? step.id ?? "?"}`);
    }
  }
});

const tauriCliPin = parseYaml(readFileSync(new URL("../../.github/actions/install-tauri-cli/action.yml", import.meta.url), "utf8")).inputs.version.default;

test("every Tauri build runs the pinned cargo-tauri", () => {
  const directory = new URL("../../.github/", import.meta.url);
  const builds = [];
  for (const file of readdirSync(new URL("workflows/", directory)).filter(file => file.endsWith(".yml"))) {
    const parsed = parseYaml(readFileSync(new URL(`workflows/${file}`, directory), "utf8"));
    for (const [id, job] of Object.entries(parsed.jobs ?? {})) {
      const steps = job.steps ?? [];
      steps.forEach((step, index) => {
        // npx or npm would resolve the newest CLI on the registry at run time.
        assert.doesNotMatch(String(step.run ?? ""), /@tauri-apps\/cli/, `${file} ${id}`);
        if (!String(step.uses ?? "").startsWith("tauri-apps/tauri-action@")) return;
        builds.push(`${file} ${id}`);
        // A tag can be moved to other code; this step holds the signing keys.
        assert.equal(step.uses, "tauri-apps/tauri-action@84b9d35b5fc46c1e45415bdb6144030364f7ebc5", `${file} ${id} must pin tauri-action to a reviewed commit`);
        // Without tauriScript the action installs the newest @tauri-apps/cli from npm and runs that.
        assert.equal(step.with?.tauriScript, "cargo tauri", `${file} ${id}`);
        const install = steps.findIndex(candidate => candidate.uses === "./.github/actions/install-tauri-cli");
        assert.ok(install >= 0 && install < index, `${file} ${id} must install the pinned CLI before it builds`);
        assert.equal(steps[install].if, undefined, `${file} ${id} must install the pinned CLI on every matrix leg`);
        assert.equal(steps[install].with?.version, undefined, `${file} ${id} must take the action's default pin`);
      });
    }
  }
  assert.deepEqual(builds.sort(), [
    "release-common.yml build-notebook-linux",
    "release-common.yml build-notebook-macos-arm64",
    "release-common.yml build-notebook-macos-x64",
    "release-common.yml build-notebook-windows-arm64",
    "release-common.yml build-notebook-windows-x64",
    "smoke.yml windows-smoke",
  ]);
  assert.match(tauriCliPin, /^\d+\.\d+\.\d+$/);
  const script = name => readFileSync(new URL(`../ci/${name}`, import.meta.url), "utf8");
  assert.ok(script("install-tauri-cli.sh").includes(`version="\${TAURI_CLI_VERSION:-${tauriCliPin}}"\n`), "the shell default must match the action's pin");
  assert.ok(script("install-tauri-cli.ps1").includes(`  $Version = "${tauriCliPin}"\n`), "the PowerShell default must match the action's pin");
  for (const target of ["aarch64-apple-darwin", "x86_64-apple-darwin", "x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu"]) {
    assert.match(script("install-tauri-cli.sh"), new RegExp(`^  ${tauriCliPin}/${target}\\) expected_sha256=[0-9a-f]{64} ;;$`, "m"), `no digest for ${target}`);
  }
  for (const target of ["x86_64-pc-windows-msvc", "aarch64-pc-windows-msvc"]) {
    assert.match(script("install-tauri-cli.ps1"), new RegExp(`^  "${tauriCliPin}/${target}" += "[0-9a-f]{64}"$`, "m"), `no digest for ${target}`);
  }
  const paths = validation.split("\n  workflow_dispatch:")[0];
  for (const path of [".github/actions/install-tauri-cli/**", "scripts/ci/install-tauri-cli.sh", "scripts/ci/install-tauri-cli.ps1", "scripts/ci/install-appimage-tools.sh"]) {
    assert.ok(paths.includes(`      - ${path}\n`), `release validation must run when ${path} changes`);
  }
});

// Each case starts with a cargo-tauri already in CARGO_HOME, as rust-cache leaves one.
for (const [name, {cached = tauriCliPin, download = true, digestMatches = true, cratesStatus = 0, version}] of Object.entries({
  "replaces a cached binary of the same version from the checked archive": {},
  "rejects an archive with the wrong digest": {digestMatches: false},
  "fails when the download and the crates.io build both fail": {download: false, cratesStatus: 23},
  "fails when a crates.io build leaves an older binary in place": {download: false, cached: "2.11.0"},
  "builds a version without a digest from crates.io, even when the cache has that version": {version: "0.0.1", cached: "0.0.1"},
})) {
  test(`Tauri CLI install ${name}`, (t) => {
    const fixture = mkdtempSync(join(tmpdir(), "tauri-cli-install-"));
    t.after(() => rmSync(fixture, {recursive: true, force: true}));
    const bin = join(fixture, "bin");
    const cargoBin = join(fixture, "cargo", "bin");
    mkdirSync(bin);
    mkdirSync(cargoBin, {recursive: true});
    const installer = new URL("../ci/install-tauri-cli.sh", import.meta.url);
    const digest = new RegExp(`${tauriCliPin}/x86_64-unknown-linux-gnu\\) expected_sha256=([0-9a-f]{64})`).exec(readFileSync(installer, "utf8"))[1];
    const tool = (tool, lines) => writeFileSync(join(bin, tool), ["#!/bin/sh", `echo ${tool} >> "$FIXTURE/calls"`, ...lines].join("\n"), {mode: 0o755});
    tool("uname", ['[ "$1" = "-s" ] && echo Linux || echo x86_64']);
    tool("curl", [
      `[ ${download} = true ] || exit 22`,
      'while [ $# -gt 1 ]; do [ "$1" = "-o" ] && out="$2"; shift; done',
      'echo archive > "$out"',
    ]);
    tool("sha256sum", [`echo "${digestMatches ? digest : "0".repeat(64)}  $1"`]);
    tool("tar", [`printf "#!/bin/sh\\necho tauri-cli ${tauriCliPin}\\n# from the archive\\n" > "$4/cargo-tauri"`]);
    // `cargo tauri` dispatches to the installed plugin. `cargo install` never writes one.
    tool("cargo", [
      `if [ "$1" = "install" ]; then echo "$*" > "$FIXTURE/cargo-install"; exit ${cratesStatus}; fi`,
      "shift",
      'exec "$CARGO_HOME/bin/cargo-tauri" "$@"',
    ]);
    writeFileSync(join(cargoBin, "cargo-tauri"), `#!/bin/sh\necho tauri-cli ${cached}\n# from the cache\n`, {mode: 0o755});
    const result = spawnSync("bash", [fileURLToPath(installer)], {
      encoding: "utf8",
      timeout: 10_000,
      env: {
        PATH: `${bin}:${process.env.PATH}`, HOME: fixture, CARGO_HOME: join(fixture, "cargo"), FIXTURE: fixture,
        GITHUB_PATH: join(fixture, "github-path"), ...(version ? {TAURI_CLI_VERSION: version} : {}),
      },
    });
    assert.ifError(result.error);
    const calls = readFileSync(join(fixture, "calls"), "utf8").split("\n");
    const installed = readFileSync(join(cargoBin, "cargo-tauri"), "utf8");
    const requested = version ?? tauriCliPin;
    const fromArchive = download && digestMatches && !version;
    assert.equal(calls.includes("curl"), !version, "only a version with a digest is downloaded");
    assert.equal(calls.includes("tar"), fromArchive, "only a checked archive is unpacked");
    assert.equal(installed.includes("# from the archive"), fromArchive);
    if (download && !version) {
      assert.throws(() => readFileSync(join(fixture, "cargo-install")), {code: "ENOENT"}, "a downloaded archive never falls back to crates.io");
    } else {
      assert.equal(readFileSync(join(fixture, "cargo-install"), "utf8"), `install tauri-cli --version ${requested} --locked --force\n`);
    }
    if (!digestMatches) {
      assert.equal(result.status, 1, result.stderr + result.stdout);
      assert.match(result.stdout, /::error::cargo-tauri-x86_64-unknown-linux-gnu\.tgz sha256 is 0{64}/);
    } else if (cratesStatus) {
      assert.equal(result.status, cratesStatus, result.stderr + result.stdout);
    } else if (fromArchive || cached === requested) {
      assert.equal(result.status, 0, result.stderr + result.stdout);
      assert.match(result.stdout, new RegExp(`^tauri-cli ${requested}$`, "m"));
      assert.equal(readFileSync(join(fixture, "github-path"), "utf8"), `${cargoBin}\n`);
    } else {
      assert.equal(result.status, 1, result.stderr + result.stdout);
      assert.match(result.stdout, new RegExp(`::error::cargo tauri reports 'tauri-cli ${cached}', expected 'tauri-cli ${requested}'`));
    }
  });
}

test("Linux AppImage builds install checked packaging tools and verify the cache afterward", () => {
  const install = "bash scripts/ci/install-appimage-tools.sh";
  for (const [file, id] of [["release-common", "build-notebook-linux"], ["release-validation", "linux-arm64-appimage"]]) {
    const steps = parseYaml(workflow(file)).jobs[id].steps;
    const installed = steps.findIndex(step => step.run === install);
    const built = steps.findIndex(step => String(step.uses ?? "").startsWith("tauri-apps/tauri-action@") || String(step.run ?? "").startsWith("cargo tauri build "));
    const verified = steps.findIndex(step => step.run === `${install} --verify target/release/bundle/appimage/*.AppImage`);
    assert.ok(installed >= 0 && installed < built && built < verified, `${file} ${id} must install, build, then verify`);
    for (const index of [installed, verified]) assert.equal(steps[index].if, undefined, `${file} ${id} must cover every matrix leg`);
  }
});

// A little-endian ELF64 file with the four sections appimagetool fills, a stretch of code bytes,
// and a .bss that takes no bytes in the file, as the real runtime has.
function typeTwoRuntime() {
  const filled = [[".digest_md5", 16], [".upd_info", 64], [".sha256_sig", 32], [".sig_key", 32]];
  const names = Buffer.from(`\0${[...filled.map(([name]) => name), ".bss", ".shstrtab"].join("\0")}\0`);
  const code = 64;
  let offset = code + 64;
  const sections = {};
  for (const [name, size] of filled) {
    sections[name] = {offset, size, name: names.indexOf(name)};
    offset += size;
  }
  const namesOffset = offset;
  const shoff = Math.ceil((namesOffset + names.length) / 8) * 8;
  const bss = {name: names.indexOf(".bss"), type: 8, offset: namesOffset, size: 1 << 20};
  const headers = [{name: 0, offset: 0, size: 0}, ...Object.values(sections), bss, {name: names.indexOf(".shstrtab"), offset: namesOffset, size: names.length}];
  const bytes = Buffer.alloc(shoff + headers.length * 64);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(bytes);
  bytes.writeBigUInt64LE(BigInt(shoff), 0x28);
  bytes.writeUInt16LE(64, 0x3a);
  bytes.writeUInt16LE(headers.length, 0x3c);
  bytes.writeUInt16LE(headers.length - 1, 0x3e);
  bytes.fill(0x90, code, code + 64);
  names.copy(bytes, namesOffset);
  headers.forEach((header, index) => {
    const at = shoff + index * 64;
    bytes.writeUInt32LE(header.name, at);
    bytes.writeUInt32LE(header.type ?? 1, at + 4);
    bytes.writeBigUInt64LE(BigInt(header.offset), at + 0x18);
    bytes.writeBigUInt64LE(BigInt(header.size), at + 0x20);
  });
  return {bytes, sections, code: code + 10};
}

for (const failure of ["checksum", null]) {
  test(`AppImage tools ${failure ? "reject a helper with the wrong digest" : "fill the cache, and verification rejects what the build fetched for itself"}`, (t) => {
    const fixture = mkdtempSync(join(tmpdir(), "appimage-tools-"));
    t.after(() => rmSync(fixture, {recursive: true, force: true}));
    const bin = join(fixture, "bin");
    mkdirSync(bin);
    const installer = new URL("../ci/install-appimage-tools.sh", import.meta.url);
    const [apprun, linuxdeploy, plugin, runtime] = ["apprun", "linuxdeploy", "plugin", "runtime"].map(name => new RegExp(`${name}_sha256=([0-9a-f]{64})`).exec(readFileSync(installer, "utf8"))[1]);
    const tool = (name, lines) => writeFileSync(join(bin, name), ["#!/bin/sh", ...lines].join("\n"), {mode: 0o755});
    tool("uname", ['[ "$1" = "-s" ] && echo Linux || echo x86_64']);
    // A download holds its own URL, and the digest stub answers from that URL.
    tool("curl", ['for arg; do case "$arg" in https://*) url="$arg" ;; esac; last="$arg"; done', 'echo "$url" > "$last"']);
    tool("sha256sum", [
      `case "$1" in */type2-runtime-x86_64) if cmp -s "$1" "$FIXTURE_RUNTIME"; then echo "${runtime}  $1"; else echo "${"0".repeat(64)}  $1"; fi; exit 0 ;; esac`,
      'case "$(cat "$1")" in',
      `  */apprun-old/AppRun-x86_64) echo "${apprun}  $1" ;;`,
      `  */linuxdeploy-07333c6/linuxdeploy-x86_64.AppImage) echo "${linuxdeploy}  $1" ;;`,
      `  */linuxdeploy-plugin-appimage/releases/download/continuous/linuxdeploy-plugin-appimage-x86_64.AppImage) echo "${failure ? "0".repeat(64) : plugin}  $1" ;;`,
      `  */type2-runtime/releases/download/continuous/runtime-x86_64) echo "${runtime}  $1" ;;`,
      '  *) echo "unexpected  $1" ;;',
      "esac",
    ]);
    // The bundler ignores a relative XDG_CACHE_HOME and falls back to ~/.cache.
    const run = (...args) => spawnSync("bash", [fileURLToPath(installer), ...args], {
      encoding: "utf8",
      timeout: 10_000,
      env: {
        PATH: `${bin}:${process.env.PATH}`, HOME: fixture, XDG_CACHE_HOME: "relative-cache",
        GITHUB_ENV: join(fixture, "github-env"), FIXTURE_RUNTIME: join(fixture, "runtime.reference"),
      },
    });
    const cache = join(fixture, ".cache", "tauri");
    const result = run();
    if (failure) {
      assert.equal(result.status, 1, result.stderr + result.stdout);
      assert.throws(() => readFileSync(join(cache, "linuxdeploy-plugin-appimage-x86_64", "linuxdeploy-plugin-appimage.AppImage")), {code: "ENOENT"});
      assert.throws(() => readFileSync(join(fixture, "github-env")), {code: "ENOENT"});
      return;
    }
    assert.equal(result.status, 0, result.stderr + result.stdout);
    // The bundler looks for exactly the first three paths before it downloads anything.
    for (const path of ["AppRun-x86_64", "linuxdeploy-07333c6-x86_64/linuxdeploy-07333c6-x86_64.AppImage", "linuxdeploy-plugin-appimage-x86_64/linuxdeploy-plugin-appimage.AppImage", "type2-runtime-x86_64"]) {
      assert.match(readFileSync(join(cache, path), "utf8"), /^https:\/\/github\.com\//);
    }
    assert.equal(readFileSync(join(fixture, "github-env"), "utf8"), `LDAI_RUNTIME_FILE=${join(cache, "type2-runtime-x86_64")}\n`);

    // appimagetool writes the AppImage's MD5 digest into .digest_md5 after it embeds the runtime.
    const runtimeElf = typeTwoRuntime();
    writeFileSync(join(fixture, "runtime.reference"), runtimeElf.bytes);
    writeFileSync(join(cache, "type2-runtime-x86_64"), runtimeElf.bytes);
    const embedded = Buffer.from(runtimeElf.bytes);
    embedded.fill(0xab, runtimeElf.sections[".digest_md5"].offset, runtimeElf.sections[".digest_md5"].offset + 16);
    const appimage = join(fixture, "nteract.AppImage");
    writeFileSync(appimage, Buffer.concat([embedded, Buffer.from("squashfs")]));
    const verified = run("--verify", appimage);
    assert.equal(verified.status, 0, verified.stderr + verified.stdout);
    assert.equal(run("--verify").status, 1, "verification needs the built AppImage");

    // The release builds set no update information or signing key, so those sections stay as shipped.
    const updated = Buffer.from(embedded);
    updated.write("gh-releases-zsync|nteract", runtimeElf.sections[".upd_info"].offset);
    writeFileSync(join(fixture, "updated.AppImage"), Buffer.concat([updated, Buffer.from("squashfs")]));
    const updatedResult = run("--verify", join(fixture, "updated.AppImage"));
    assert.equal(updatedResult.status, 1, "update information the release did not ask for must fail");
    assert.match(updatedResult.stdout, new RegExp(`first difference at byte ${runtimeElf.sections[".upd_info"].offset}, outside \\.digest_md5`));

    // The section table that sets the mask comes from the cached runtime, so that file is checked first.
    const tampered = Buffer.from(runtimeElf.bytes);
    tampered[runtimeElf.code] ^= 0xff;
    writeFileSync(join(cache, "type2-runtime-x86_64"), tampered);
    const tamperedImage = Buffer.from(embedded);
    tamperedImage[runtimeElf.code] ^= 0xff;
    writeFileSync(join(fixture, "tampered.AppImage"), Buffer.concat([tamperedImage, Buffer.from("squashfs")]));
    const tamperedResult = run("--verify", join(fixture, "tampered.AppImage"));
    assert.equal(tamperedResult.status, 1, "a changed runtime in the cache must fail even when the AppImage matches it");
    assert.match(tamperedResult.stdout, /::error::\S+type2-runtime-x86_64 sha256 is 0{64}/);
    writeFileSync(join(cache, "type2-runtime-x86_64"), runtimeElf.bytes);

    const other = join(fixture, "other.AppImage");
    const changed = Buffer.from(embedded);
    changed[runtimeElf.code] ^= 0xff;
    writeFileSync(other, Buffer.concat([changed, Buffer.from("squashfs")]));
    const otherResult = run("--verify", other);
    assert.equal(otherResult.status, 1, "an AppImage with other runtime code must fail");
    assert.match(otherResult.stdout, new RegExp(`first difference at byte ${runtimeElf.code},`));
    writeFileSync(other, embedded.subarray(0, 100));
    assert.equal(run("--verify", other).status, 1, "an AppImage shorter than the runtime must fail");

    for (const fetched of [
      path => writeFileSync(path, "fetched by the bundler"),
      path => symlinkSync(join(cache, "AppRun-x86_64"), path),
    ]) {
      const extra = join(cache, "linuxdeploy-x86_64.AppImage");
      fetched(extra);
      assert.equal(run("--verify", appimage).status, 1, "an entry outside the checked set must fail");
      rmSync(extra);
    }
    assert.equal(run("--verify", appimage).status, 0);
  });
}

test("AppImage tools refuse a symlinked cache before they write to it", (t) => {
  const fixture = mkdtempSync(join(tmpdir(), "appimage-tools-link-"));
  t.after(() => rmSync(fixture, {recursive: true, force: true}));
  const bin = join(fixture, "bin");
  const elsewhere = join(fixture, "elsewhere");
  mkdirSync(bin);
  mkdirSync(elsewhere);
  mkdirSync(join(fixture, ".cache"));
  symlinkSync(elsewhere, join(fixture, ".cache", "tauri"));
  writeFileSync(join(bin, "uname"), '#!/bin/sh\n[ "$1" = "-s" ] && echo Linux || echo x86_64\n', {mode: 0o755});
  writeFileSync(join(bin, "curl"), "#!/bin/sh\nexit 99\n", {mode: 0o755});
  const installer = fileURLToPath(new URL("../ci/install-appimage-tools.sh", import.meta.url));
  for (const args of [[], ["--verify", installer]]) {
    const result = spawnSync("bash", [installer, ...args], {encoding: "utf8", timeout: 10_000, env: {PATH: `${bin}:${process.env.PATH}`, HOME: fixture}});
    assert.equal(result.status, 1, result.stderr + result.stdout);
    assert.match(result.stdout, /::error::\S+\/\.cache\/tauri is a symlink/);
  }
  assert.deepEqual(readdirSync(elsewhere), [], "nothing is written through the link");
});

test("stable and nightly keep publishing their own plugin slice", () => {
  const plugin = jobs.get("publish-plugin");
  assert.match(plugin, /--channel "\$RELEASE_PLUGIN_CHANNEL"/);
  assert.match(release, /^  RELEASE_PLUGIN_CHANNEL: \$\{\{ inputs\.publish_plugin_channel \}\}$/m);
  for (const channel of ["stable", "nightly"]) {
    const caller = workflow(`release-${channel}`);
    assert.match(caller, /uses: \.\/\.github\/workflows\/release-common\.yml/);
    assert.match(caller, new RegExp(`^      publish_plugin_channel: "${channel}"$`, "m"));
  }
});

test("Linux staging copies only this build's AppImage and its own updater signature", (t) => {
  const build = parseYaml(release).jobs["build-notebook-linux"];
  const collect = build.steps.find(step => step.name === "Collect artifacts");
  assert.equal(collect.env.ARCH, "${{ matrix.platform.arch }}");
  assert.equal(collect.env.VERSION, "${{ needs.compute-version.outputs.version }}");
  const version = "2.11.0-nightly.202611290905";
  const dir = mkdtempSync(join(tmpdir(), "appimage-collect-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const bundle = join(dir, "target/release/bundle/appimage");
  mkdirSync(join(bundle, "tools"), {recursive: true});
  mkdirSync(join(dir, "crates/notebook"), {recursive: true});
  writeFileSync(join(bundle, "tools/linuxdeploy.AppImage"), "helper");
  writeFileSync(join(bundle, "nteract Nightly_old_amd64.AppImage"), "stale");
  writeFileSync(join(bundle, "nteract Nightly_old_amd64.AppImage.sig"), "stale signature");

  for (const [channel, arch, bundleArch, product] of [
    ["nightly", "x64", "amd64", "nteract Nightly"], ["stable", "arm64", "aarch64", "nteract"],
  ]) {
    const current = version.replace("nightly", channel);
    writeFileSync(join(dir, "crates/notebook/tauri.conf.json"), JSON.stringify({productName: product, version: current}));
    const source = join(bundle, `${product}_${current}_${bundleArch}.AppImage`);
    const dest = join(dir, "artifacts", `nteract-${channel}-linux-${arch}.AppImage`);
    const run = () => spawnSync("bash", ["-euo", "pipefail", "-c", collect.run], {
      cwd: dir, env: {...process.env, RUNT_BUILD_CHANNEL: channel, ARCH: arch, VERSION: current}, encoding: "utf8",
    });
    assert.notEqual(run().status, 0, "nested helper and stale output are not this build");
    writeFileSync(source, product);
    assert.notEqual(run().status, 0, "a different file's signature must not be reused");
    writeFileSync(source + ".sig", current);
    const result = run();
    assert.equal(result.status, 0, result.stderr + result.stdout);
    assert.equal(readFileSync(dest, "utf8"), product);
    assert.equal(readFileSync(dest + ".sig", "utf8"), current);
  }
});

test("Linux releases build, smoke, and publish both x64 and ARM64", () => {
  for (const id of ["build-linux", "build-notebook-linux", "smoke-fedora-appimage"]) {
    const body = jobs.get(id);
    assert.match(body, /^            runner: ubuntu-22\.04$/m, `${id} must build x64 natively`);
    assert.match(body, /^            runner: ubuntu-22\.04-arm$/m, `${id} must build ARM64 natively`);
    assert.match(body, /^      fail-fast: false$/m, `${id} must report both architectures`);
  }
  const wheels = jobs.get("build-python-wheels");
  assert.match(wheels, /runner: ubuntu-24\.04-arm\n\s+target: aarch64-unknown-linux-gnu/);
  assert.match(wheels, /run: python scripts\/ci\/smoke-linux-arm64-wheel\.py python\/runtimed\/dist/);

  const body = jobs.get("prerelease");
  assert.match(body, /"linux-aarch64": \{ signature: \$sig_linux_arm64, url: \$url_linux_arm64 \}/);
  for (const arch of ["x64", "arm64"]) {
    assert.match(body, new RegExp(`require_sig "release-assets/nteract-\\$\\{CHANNEL\\}-linux-${arch}\\.AppImage\\.sig"`));
    for (const asset of ["runt*", "nteract-cli*", "nteract-mcp*"]) {
      assert.ok(body.includes(`./release-assets/${asset}-linux-${arch}\n`), `missing ${asset}-linux-${arch} upload`);
    }
    assert.ok(
      body.includes(`./release-assets/nteract-\${{ inputs.version_suffix }}-linux-${arch}.AppImage\n`),
      `missing linux-${arch} AppImage upload`,
    );
  }
});

// Windows release validation runs on the native runner for each architecture.
const WINDOWS_LEGS = [
  {arch: "arm64", runner: "windows-11-vs2026-arm", target: "aarch64-pc-windows-msvc", npm: "win32-arm64-msvc"},
  {arch: "x64", runner: "windows-latest", target: "x86_64-pc-windows-msvc", npm: "win32-x64-msvc"},
];

function matrixLeg(body, name, fields) {
  const lines = [`          - name: ${name}`, ...Object.entries(fields).map(([key, value]) => `            ${key}: ${value}`)];
  assert.ok(body.includes(`${lines.join("\n")}\n`), `missing matrix leg ${name}`);
}

function stepIndex(body, text) {
  const index = body.indexOf(text);
  assert.ok(index >= 0, `missing step text: ${text}`);
  return index;
}

test("Windows wheel validation builds, audits, and smokes x64 and ARM64 natively", () => {
  const body = validationJobs.get("windows-wheel");
  assert.ok(body, "missing windows-wheel job");
  assert.match(body, /^      fail-fast: false$/m);
  for (const {arch, runner, target} of WINDOWS_LEGS) {
    const name = `Native Windows ${arch === "x64" ? "x64" : "ARM64"} wheel`;
    matrixLeg(body, name, {runner, target, arch});
  }
  assert.match(body, /^          architecture: \$\{\{ matrix\.arch \}\}$/m);
  const audit = stepIndex(body, "run: node scripts/ci/audit-windows-crt-imports.mjs --machine ${{ matrix.arch }} target/${{ matrix.target }}/release/runtimed.exe python/runtimed/dist/*.whl");
  const smoke = stepIndex(body, "python scripts/ci/smoke-windows-wheel.py ${{ matrix.arch }} python/runtimed/dist");
  assert.ok(audit < smoke, "the CRT audit must run before the wheel smoke");
  assert.match(jobs.get("build-python-wheels"), /python scripts\/ci\/smoke-windows-wheel\.py arm64 python\/runtimed\/dist/);
});

test("Windows npm addon validation loads the audited addon in native Node 24 and pinned Bun", () => {
  const body = validationJobs.get("windows-node-addon");
  assert.ok(body, "missing windows-node-addon job");
  assert.match(body, /^      fail-fast: false$/m);
  for (const {arch, runner, npm} of WINDOWS_LEGS) {
    const name = `Native Windows ${arch === "x64" ? "x64" : "ARM64"} npm addon`;
    matrixLeg(body, name, {runner, target: npm, arch});
  }
  assert.match(body, /^          node-version: "24"$/m);
  assert.match(body, /^          bun-version: "1\.4\.1"$/m);
  const addon = '"packages/runtimed-node/npm/${{ matrix.target }}/runtimed-node.${{ matrix.target }}.node"';
  const order = [
    "run: pnpm --dir packages/runtimed-node build",
    'run: pnpm --dir packages/runtimed-node assemble:platform -- --expected-target "${{ matrix.target }}"',
    'run: node scripts/ci/audit-windows-crt-imports.mjs --machine ${{ matrix.arch }} "packages/runtimed-node/npm/${{ matrix.target }}"',
    `run: node scripts/ci/smoke-windows-node-addon.cjs \${{ matrix.arch }} ${addon}`,
    "uses: oven-sh/setup-bun@v2",
    `run: bun scripts/ci/smoke-windows-node-addon.cjs \${{ matrix.arch }} ${addon}`,
  ].map((text) => stepIndex(body, text));
  assert.deepEqual([...order].sort((a, b) => a - b), order, "build, assemble, audit, then Node and Bun loads");
});

test("release validation reruns when the Windows smoke scripts change", () => {
  const paths = validation.split("\n  workflow_dispatch:")[0];
  for (const script of ["smoke-windows-node-addon.cjs", "smoke-windows-wheel.py", "audit-windows-crt-imports.mjs"]) {
    assert.ok(paths.includes(`      - scripts/ci/${script}\n`), `missing path filter for ${script}`);
  }
});

test("Windows smoke scripts reject bad arguments and non-native hosts", () => {
  const script = (name) => fileURLToPath(new URL(`../ci/${name}`, import.meta.url));
  const addon = spawnSync(process.execPath, [script("smoke-windows-node-addon.cjs"), "ia32", "x.node"], {encoding: "utf8"});
  assert.equal(addon.status, 2, addon.stderr);
  assert.match(addon.stderr, /usage:/);
  const wheel = spawnSync("python3", [script("smoke-windows-wheel.py"), "ia32", "dist"], {encoding: "utf8"});
  assert.notEqual(wheel.status, 0);
  assert.match(wheel.stderr, /usage:/);
  if (process.platform !== "win32") {
    const foreign = spawnSync(process.execPath, [script("smoke-windows-node-addon.cjs"), "x64", "x.node"], {encoding: "utf8"});
    assert.notEqual(foreign.status, 0);
    assert.match(foreign.stderr, /expected win32/);
    const foreignWheel = spawnSync("python3", [script("smoke-windows-wheel.py"), "x64", "dist"], {encoding: "utf8"});
    assert.notEqual(foreignWheel.status, 0);
    assert.match(foreignWheel.stderr, /requires native Windows x64 Python/);
  }
});

test("runtime-peer release compilation follows real MCP widget generation and verification", () => {
  const dockerfile = readFileSync(new URL("../../images/runtime-peer/Dockerfile", import.meta.url), "utf8");
  const commands = dockerfile.replace(/\\\n\s*/g, " ");
  const releaseBuild = commands.indexOf("cargo build --release -p runtimed -p runt");
  assert.ok(releaseBuild >= 0, "image must build both release binaries");
  const preparation = commands.slice(0, releaseBuild);
  const frozenInstall = preparation.indexOf("pnpm install --frozen-lockfile");
  const artifactCommands = [...preparation.matchAll(/cargo xtask artifacts (ensure|verify) ([a-z,-]+)/g)];
  for (const scope of ["mcp-widget", "runtime", "sift", "renderer"]) {
    const covers = (command) => command[2].split(",").some((value) => value === scope || value === "all");
    const ensure = artifactCommands.find((command) => command[1] === "ensure" && covers(command));
    const verify = artifactCommands.find((command) => command[1] === "verify" && covers(command));
    assert.ok(ensure, `${scope} must be generated before release compilation`);
    assert.ok(verify, `${scope} must pass strict artifact verification, including receipts and placeholder detection`);
    assert.ok(frozenInstall >= 0 && ensure.index > frozenInstall && verify.index > ensure.index,
      `${scope} must be generated after the frozen install and verified afterward`);
  }
});

test("runtime-peer PR validation builds and smokes the release image without publishing", () => {
  const body = validationJobs.get("runtime-peer-image");
  assert.ok(body, "image recipe changes need a real container build before release");
  assert.match(body, /runs-on: ubuntu-24\.04/);
  assert.match(body, /lfs: true/);
  assert.match(body, /uses: docker\/setup-buildx-action@v3/);
  assert.match(body, /uses: docker\/build-push-action@v6[\s\S]*context: \.[\s\S]*file: images\/runtime-peer\/Dockerfile/);
  assert.match(body, /load: true\n\s+push: false/);
  assert.match(body, /RUNT_BUILD_CHANNEL=nightly/);
  assert.match(body, /crates\/runtimed\/Cargo\.toml/);
  const build = body.indexOf("uses: docker/build-push-action@v6");
  const smoke = body.indexOf('bash scripts/ci/runtime-peer-image-smoke.sh "$IMAGE" "$EXPECTED_VERSION"');
  assert.ok(smoke > build, "the existing full smoke test must run on the image just built");
  assert.doesNotMatch(body, /continue-on-error:|docker\/login-action|docker push|push: true|packages: write/);
  for (const path of [".dockerignore", "images/runtime-peer/**", "scripts/ci/runtime-peer-image-smoke.sh"]) {
    assert.ok(validation.includes(`      - ${path}\n`), `missing image validation trigger: ${path}`);
  }
});

test("runtime-peer release refreshes trust layers and bootstraps pip before package installs", () => {
  const build = jobs.get("image-runtime-peer-build");
  assert.match(build, /^          pull: true$/m);
  assert.match(build, /^          no-cache: true$/m);
  const validation = validationJobs.get("runtime-peer-image");
  assert.match(validation, /^          pull: true$/m);
  assert.match(validation, /^          no-cache: true$/m);
  const dockerfile = readFileSync(new URL("../../images/runtime-peer/Dockerfile", import.meta.url), "utf8");
  const bootstrap = "pip-26.2.2-py3-none-any.whl#sha256=fd7f4dfa8190e014013b9f08f3e973f4e4c26ffd179a204895533a7254813a70";
  const builder = dockerfile.split(" AS builder")[1].split(" AS runtime")[0];
  const runtime = dockerfile.split(" AS runtime")[1];
  for (const [stage, firstInstall] of [[builder, '"maturin[patchelf]==1.11.5"'], [runtime, "-r /tmp/base-packages.txt"]]) {
    assert.ok(stage.includes(bootstrap), "each stage must bootstrap the advisory's hash-pinned pip wheel");
    assert.ok(stage.indexOf(bootstrap) < stage.indexOf(firstInstall), "patched pip must precede ordinary package resolution");
  }
  assert.match(runtime, /"certifi>=2026\.10\.19" "uv>=0\.13\.5"/);
});

test("runtime-peer image publication keeps packages:write scoped to the two image jobs", () => {
  const imageJobs = ["image-runtime-peer-build", "image-runtime-peer-publish"];
  for (const [id, body] of jobs) {
    assert.match(body, /^    permissions:\n/m, `${id} must declare its own permissions instead of inheriting the caller ceiling`);
    const grantsPackages = /^      packages: write$/m.test(body);
    assert.equal(grantsPackages, imageJobs.includes(id), `${id} packages:write grant`);
  }
  for (const id of imageJobs) {
    const body = jobs.get(id);
    assert.ok(body, `${id} must exist`);
    assert.match(body, /^      IMAGE: ghcr\.io\/nteract\/runtime-peer$/m, `${id} publishes to the repository owner's GHCR namespace`);
    assert.doesNotMatch(body, /ghcr\.io\/anaconda\//, `${id} must not target a namespace GITHUB_TOKEN cannot write`);
  }
  // compute-version reserves the release tag with `git push`; read-only would
  // stop every release at its first step.
  assert.match(jobs.get("compute-version"), /^    permissions:\n      contents: write$/m, "compute-version must keep tag-push access");

  const build = jobs.get("image-runtime-peer-build");
  assert.match(build, /uses: docker\/build-push-action@v6\n[\s\S]*?load: true\n\s+push: false/, "build via build-push-action with fresh layers; load locally, do not push");
  assert.doesNotMatch(build, /run: \|\n\s+docker build/, "use the declared build action inputs");
  assert.match(build, /STAGING_TAG: ghcr\.io\/nteract\/runtime-peer:build-\$\{\{ inputs\.version_suffix \}\}-/, "staging tag must be channel-qualified so stable and nightly on one commit cannot overwrite each other");
  assert.match(build, /runtime-peer-image-smoke\.sh[\s\S]*docker push "\$STAGING_TAG"/, "smoke must gate the staging push");
  assert.match(build, /outputs:\n\s+digest: \$\{\{ steps\.push\.outputs\.DIGEST \}\}/, "build exports the pushed digest");

  const publish = jobs.get("image-runtime-peer-publish");
  assert.match(publish, /needs: \[compute-version, prerelease, image-runtime-peer-build\]/);
  assert.match(publish, /DIGEST: \$\{\{ needs\.image-runtime-peer-build\.outputs\.digest \}\}/, "publish consumes the build digest");
  assert.match(publish, /docker buildx imagetools create[\s\S]*?"\$IMAGE@\$DIGEST"/, "promotion is by digest, not by re-pulling a mutable tag");
  // With one manifest source, imagetools wraps it in a new index by default,
  // so the tags would resolve to a digest the anonymous-pull check rejects.
  const promotions = publish.match(/docker buildx imagetools create(?:[^\n]*\\\n)*[^\n]*/g) ?? [];
  assert.equal(promotions.length, 2, "version/channel promotion and stable-only latest promotion");
  for (const promotion of promotions) {
    assert.match(promotion, /\n\s+--prefer-index=false \\\n/, `promotion must copy the built manifest unchanged:\n${promotion}`);
    assert.match(promotion, /"\$IMAGE@\$DIGEST"$/, `promotion must name the built digest:\n${promotion}`);
  }
  assert.doesNotMatch(publish, /docker pull "\$STAGING_TAG"|docker tag /, "publish must not retag from a mutable staging tag");
  assert.match(publish, /if: inputs\.github_release_prerelease == false\n\s+run: \|\n[\s\S]*?--tag "\$IMAGE:latest"/, "latest is stable-only");
  assert.match(publish, /docker logout ghcr\.io[\s\S]*?if \[ "\$PULLED" != "\$DIGEST" \]/, "anonymous pull must resolve to the promoted digest");

  // Callers must raise the ceiling for the reusable call or GitHub rejects the
  // whole release at validation time (the failure behind #4374).
  for (const name of ["release-nightly", "release-stable"]) {
    const caller = workflow(name);
    assert.doesNotMatch(caller, /^permissions:/m, `${name} must not grant workflow-wide permissions`);
    assert.match(workflowJobs(caller).get("release"), /^    permissions:\n      contents: write\n      id-token: write\n      packages: write\n      actions: read\n      attestations: write\n/m, `${name} release job ceiling includes recovery metadata access`);
  }
});


// Exercise only the tier-1 shell boundary. The fake Python command consumes
// the real heredoc but never imports native code or starts a daemon/container.
function runImagePythonTier(exitStatus) {
  const source = readFileSync(new URL("../../images/runtime-peer/smoke.sh", import.meta.url), "utf8");
  const tier = source.match(/^python3 [^\n]*<<'PY'[^\n]*\nimport asyncio\n[\s\S]*?\nPY\n[\s\S]*?(?=\n# --- (?:Binding exit probe:|Tier 2:))/m)?.[0];
  assert.ok(tier, "must find the actual tier-1 Python command and its shell completion marker");
  const fail = source.match(/^fail\(\) \{[^\n]+$/m)?.[0];
  assert.ok(fail);
  const fakePython = [
    "python3() {",
    "  printf 'python args: %s\\n' \"$*\"",
    "  while IFS= read -r line; do",
    "    case \"$line\" in",
    "      'print(\"tier 1 ok\")') printf 'tier 1 ok\\n' ;;",
    "    esac",
    "  done",
    "  printf 'python application body returned\\n'",
    "  return \"$SIMULATED_PYTHON_STATUS\"",
    "}",
  ].join("\n");
  return spawnSync("bash", ["-s"], {
    input: ["set -euo pipefail", fail, fakePython, tier].join("\n"),
    encoding: "utf8",
    env: {...process.env, SIMULATED_PYTHON_STATUS: String(exitStatus)},
  });
}

test("image Python tier enables fault traces and waits for a clean interpreter exit", () => {
  const result = runImagePythonTier(0);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /python args: .*?-X ?faulthandler\b/);
  assert.match(result.stdout, /python args: .*?-u\b/);
  assert.ok(result.stdout.indexOf("tier 1 ok") > result.stdout.indexOf("python application body returned"),
    "application completion alone is not a successful interpreter exit");
});

test("image Python tier fails closed when the interpreter exits 139 after its body", () => {
  const result = runImagePythonTier(139);
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stdout, /tier 1 ok/);
  assert.match(result.stderr, /daemon execution tier failed.*139/);
});

test("image Python tier preserves ordinary assertion failure", () => {
  const result = runImagePythonTier(1);
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stdout, /tier 1 ok/);
  assert.match(result.stderr, /daemon execution tier failed.*1/);
});

// Consume the real probe heredoc without executing Python. Shell function calls
// share a counter, allowing a single bad exit to prove no later sample runs.
function runImageExitProbe(failureAt, exitStatus) {
  const source = readFileSync(new URL("../../images/runtime-peer/smoke.sh", import.meta.url), "utf8");
  const probe = source.match(/^for attempt in .*\n[\s\S]*?^done$/m)?.[0];
  assert.ok(probe, "must find the actual bounded fresh-process probe");
  assert.match(probe, /await asyncio\.wait_for\(runtimed\.Client\(\)\.ping\(\), timeout=10\)/);
  const fail = source.match(/^fail\(\) \{[^\n]+$/m)?.[0];
  assert.ok(fail);
  const fakePython = [
    "calls=0",
    "python3() {",
    "  calls=$((calls + 1))",
    "  printf 'python call %s args: %s\\n' \"$calls\" \"$*\"",
    "  cat >/dev/null",
    "  if [ \"$calls\" = \"$SIMULATED_FAILURE_AT\" ]; then",
    "    return \"$SIMULATED_PYTHON_STATUS\"",
    "  fi",
    "}",
  ].join("\n");
  return spawnSync("bash", ["-s"], {
    input: ["set -euo pipefail", fail, fakePython, probe].join("\n"),
    encoding: "utf8",
    env: {...process.env, SIMULATED_FAILURE_AT: String(failureAt), SIMULATED_PYTHON_STATUS: String(exitStatus)},
  });
}

test("image binding exit probe requires all 20 fresh Python exits with fault traces", () => {
  const result = runImageExitProbe(0, 0);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.match(/exited cleanly/g)?.length, 20);
  assert.equal(result.stdout.match(/python call \d+ args: -X faulthandler -u -/g)?.length, 20);
  assert.ok(result.stdout.indexOf("20/20 exited cleanly") > result.stdout.indexOf("python call 20"));
});

for (const exitStatus of [139, 1]) {
  test(`image binding exit probe stops at first failed exit (${exitStatus})`, () => {
    const result = runImageExitProbe(3, exitStatus);
    assert.notEqual(result.status, 0);
    assert.equal(result.stdout.match(/python call/g)?.length, 3);
    assert.equal(result.stdout.match(/exited cleanly/g)?.length, 2);
    assert.doesNotMatch(result.stdout, /4\/20|20\/20/);
    assert.match(result.stderr, new RegExp(`binding exit probe 3/20 failed.*${exitStatus}`));
  });
}

// Run only the actual cache selector against real temporary directory trees.
function selectImageLauncher(t, entries, {failTraversal = false} = {}) {
  const fixture = mkdtempSync(join(tmpdir(), "image-launcher-"));
  t.after(() => rmSync(fixture, {recursive: true, force: true}));
  const fixtureHome = join(fixture, "home with spaces");
  mkdirSync(join(fixtureHome, ".cache"), {recursive: true});
  for (const [relative, timestamp] of entries) {
    const dir = join(fixtureHome, ".cache", relative);
    mkdirSync(dir, {recursive: true});
    utimesSync(dir, timestamp, timestamp);
  }
  const source = readFileSync(new URL("../../images/runtime-peer/smoke.sh", import.meta.url), "utf8");
  const selection = source.match(/^LAUNCHER_DIR=[\s\S]*?(?=\nCONN_FILE=)/m)?.[0];
  assert.ok(selection, "must find the actual launcher cache selection");
  const fail = source.match(/^fail\(\) \{[^\n]+$/m)?.[0];
  assert.ok(fail);
  // Model an unrelated unreadable/disappearing descendant after a valid match,
  // independent of filesystem permissions or whether the test runs as root.
  const find = failTraversal ? [
    'find() {',
    '  printf "100 %s\\n" "$FIXTURE_HOME"/.cache/*/launcher/nteract_kernel_launcher',
    '  printf "find: unrelated cache entry disappeared\\n" >&2',
    '  return 1',
    '}',
  ].join("\n") : "";
  // Substitute only the cache root; never repoint HOME or touch a real cache.
  const result = spawnSync("bash", ["-s"], {
    input: ["set -euo pipefail", fail, find, selection.replaceAll("$HOME/.cache", "$FIXTURE_HOME/.cache"), 'printf "selected parent: %s\\n" "$PYTHONPATH_PARENT"'].join("\n"),
    encoding: "utf8",
    env: {...process.env, FIXTURE_HOME: fixtureHome},
  });
  return {...result, fixtureHome};
}

test("image launch shape excludes newer conda and UV site-packages from PYTHONPATH", (t) => {
  const result = selectImageLauncher(t, [
    ["runt-nightly/launcher/nteract_kernel_launcher", 100],
    ["runt-nightly/envs/runtimed-uv-new/lib/python3.13/site-packages/nteract_kernel_launcher", 200],
    ["runt-nightly/envs/runtimed-conda-new/lib/python3.13/site-packages/nteract_kernel_launcher", 300],
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`selected parent: ${result.fixtureHome}/.cache/runt-nightly/launcher\n`));
  assert.doesNotMatch(result.stdout, /site-packages/);
});

test("image launch shape rejects environment launchers when standalone cache is missing", (t) => {
  const result = selectImageLauncher(t, [
    ["runt-nightly/envs/runtimed-conda-new/lib/python3.13/site-packages/nteract_kernel_launcher", 300],
  ]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /standalone nteract_kernel_launcher cache not found/);
  assert.doesNotMatch(result.stdout, /selected parent:/);
});

test("image launch shape still selects the newest eligible standalone cache", (t) => {
  const result = selectImageLauncher(t, [
    ["runt/launcher/nteract_kernel_launcher", 100],
    ["runt-nightly/launcher/nteract_kernel_launcher", 200],
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`selected parent: ${result.fixtureHome}/.cache/runt-nightly/launcher\n`));
});

test("image launch shape avoids unrelated cache traversal failures", (t) => {
  const result = selectImageLauncher(t, [
    ["runt-nightly/launcher/nteract_kernel_launcher", 100],
    ["uv/temporary-install", 200],
  ], {failTraversal: true});
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`selected parent: ${result.fixtureHome}/.cache/runt-nightly/launcher\n`));
});

test("image launch shape preserves spaces in standalone cache paths", (t) => {
  const result = selectImageLauncher(t, [
    ["runt cache/launcher/nteract_kernel_launcher", 100],
  ]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes(`selected parent: ${result.fixtureHome}/.cache/runt cache/launcher\n`));
});

test("Linux Rust Tests provisions the pinned Ruff before running tests", () => {
  const job = workflowJobs(workflow("build")).get("linux-rust-tests");
  const step = workflowStep(job, "Install Ruff for Rust tests");
  const tools = readFileSync(new URL("../../crates/kernel-launch/src/tools.rs", import.meta.url), "utf8");
  const version = tools.match(/pub const RUFF_TARGET_VERSION: &str = "([^"]+)";/)?.[1];
  assert.ok(version, "must find the daemon's Ruff version");
  assert.ok(step.includes(`version="${version}"`));
  assert.ok(job.indexOf(workflowStep(job, "Install uv")) < job.indexOf(step));
  assert.ok(job.indexOf(step) < job.indexOf(workflowStep(job, "Run tests")));
});

test("macOS provisions the same Ruff before running Rust tests", () => {
  const job = workflowJobs(workflow("build")).get("build");
  const step = workflowStep(job, "Install Ruff for Rust tests");
  assert.ok(step.includes("if: runner.os == 'macOS'"));
  assert.ok(step.includes("run: *install-ruff-for-rust-tests"));
  assert.ok(job.indexOf(workflowStep(job, "Install uv")) < job.indexOf(step));
  assert.ok(job.indexOf(step) < job.indexOf(workflowStep(job, "Run tests")));
});

for (const failure of ["install", "version-command", "version-mismatch", null]) {
  test(`Ruff prerequisite ${failure ? `rejects ${failure} failure` : "installs in runner-local directories and publishes PATH"}`, (t) => {
    const job = workflowJobs(workflow("build")).get("linux-rust-tests");
    const step = workflowStep(job, "Install Ruff for Rust tests");
    const script = step.split("        run: &install-ruff-for-rust-tests |\n")[1];
    assert.ok(script, "must exercise the actual Ruff installation step");
    const fixture = mkdtempSync(join(tmpdir(), "ruff prerequisite "));
    t.after(() => rmSync(fixture, {recursive: true, force: true}));
    const bin = join(fixture, "bin");
    const toolBin = join(fixture, "ruff-bin");
    mkdirSync(bin);
    mkdirSync(toolBin);
    writeFileSync(join(bin, "uv"), [
      "#!/bin/sh",
      'printf "%s\\n" "$@" > "$RUNNER_TEMP/uv-args"',
      'printf "%s\\n" "$UV_TOOL_DIR" "$UV_TOOL_BIN_DIR" > "$RUNNER_TEMP/uv-env"',
      `exit ${failure === "install" ? 23 : 0}`,
    ].join("\n"), {mode: 0o755});
    writeFileSync(join(bin, "ruff"), "#!/bin/sh\nexit 91\n", {mode: 0o755});
    writeFileSync(join(toolBin, "ruff"), [
      "#!/bin/sh",
      'printf "%s\\n" "$0" "$@" > "$RUNNER_TEMP/ruff-args"',
      `printf "ruff ${failure === "version-mismatch" ? "0.0.0" : "0.15.11"}\\n"`,
      `exit ${failure === "version-command" ? 29 : 0}`,
    ].join("\n"), {mode: 0o755});
    const result = spawnSync("/bin/bash", ["-s"], {
      input: script.split("\n").map(line => line.replace(/^ {10}/, "")).join("\n"),
      encoding: "utf8",
      timeout: 10_000,
      env: {PATH: bin, RUNNER_TEMP: fixture, GITHUB_PATH: join(fixture, "github-path")},
    });
    assert.ifError(result.error);
    assert.equal(readFileSync(join(fixture, "uv-args"), "utf8"), "tool\ninstall\n--python\n/usr/bin/python3\n--no-python-downloads\n--no-config\nruff==0.15.11\n");
    assert.equal(readFileSync(join(fixture, "uv-env"), "utf8"), `${fixture}/ruff-tools\n${toolBin}\n`);
    if (failure === "install") {
      assert.throws(() => readFileSync(join(fixture, "ruff-args")), {code: "ENOENT"});
    } else {
      assert.equal(readFileSync(join(fixture, "ruff-args"), "utf8"), `${toolBin}/ruff\n--version\n`);
    }
    if (failure) {
      assert.equal(result.status, failure === "install" ? 23 : failure === "version-command" ? 29 : 1, result.stderr);
      assert.throws(() => readFileSync(join(fixture, "github-path")), {code: "ENOENT"});
    } else {
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /ruff 0\.15\.11/);
      assert.equal(readFileSync(join(fixture, "github-path"), "utf8"), `${toolBin}\n`);
    }
  });
}

for (const failure of ["download", "checksum", "archive", null]) {
  test(`Deno bootstrap ${failure ? `rejects ${failure} failure without fallback` : "installs after all integrity checks pass"}`, (t) => {
    const fixture = mkdtempSync(join(tmpdir(), "deno-bootstrap-"));
    t.after(() => rmSync(fixture, {recursive: true, force: true}));
    const bin = join(fixture, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "curl"), `#!/bin/sh\nexit ${failure === "download" ? 1 : 0}\n`, {mode: 0o755});
    writeFileSync(join(bin, "sha256sum"), `#!/bin/sh\ncat >/dev/null\nexit ${failure === "checksum" ? 1 : 0}\n`, {mode: 0o755});
    writeFileSync(join(bin, "unzip"), [
      "#!/bin/sh",
      `if [ "$1" = "-tq" ]; then exit ${failure === "archive" ? 1 : 0}; fi`,
      '[ "$1" = "-q" ] || exit 2',
      'printf "#!/bin/sh\\necho qualified-deno\\n" > "$4/deno"',
    ].join("\n"), {mode: 0o755});
    writeFileSync(join(bin, "npm"), "#!/bin/sh\necho npm-fallback\nexit 1\n", {mode: 0o755});
    const step = workflow("build").match(/      - name: Install Deno\n        run: \|\n([\s\S]*?)(?=\n      - name:)/)?.[1];
    assert.ok(step, "must exercise the actual Deno installation step");
    const result = spawnSync("bash", ["-s"], {
      input: step.split("\n").map(line => line.replace(/^ {10}/, "")).join("\n"),
      encoding: "utf8",
      env: {...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: fixture, GITHUB_PATH: join(fixture, "github-path")},
    });
    assert.doesNotMatch(result.stdout, /npm-fallback/);
    if (failure) {
      assert.notEqual(result.status, 0, `${failure} failure must fail the job`);
      assert.doesNotMatch(result.stdout, /qualified-deno/);
    } else {
      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, /qualified-deno/);
      assert.equal(readFileSync(join(fixture, "github-path"), "utf8"), `${fixture}/deno/bin\n`);
    }
  });
}
