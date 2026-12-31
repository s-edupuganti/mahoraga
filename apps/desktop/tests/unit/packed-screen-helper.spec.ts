import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { expect, test } from "@playwright/test";
import { parse } from "yaml";

const RESOURCES = resolve(__dirname, "../../resources");
const ELECTRON_ENTITLEMENTS = join(RESOURCES, "entitlements.mac.inherit.plist");

const loadSigning = () => import("../../scripts/sign-mac.mjs");
const loadCheck = () => import("../../scripts/packed-screen-helper.mjs");

test.describe("signing the package", () => {
  const app = join("release", "Mahoraga.app");
  const helper = join(app, "Contents", "Helpers", "Mahoraga Screen.app");
  const usual = { entitlements: ELECTRON_ENTITLEMENTS, hardenedRuntime: true };
  const given = { app, identity: "OUR CERTIFICATE", optionsForFile: () => usual };

  test("only the screen helper goes without Electron's entitlements", async () => {
    const config = parse(readFileSync(resolve(RESOURCES, "../electron-builder.yml"), "utf8")) as {
      readonly mac: { readonly sign?: string };
    };
    expect(config.mac.sign).toBe("./scripts/sign-mac.mjs");
    const { signingOptions } = await loadSigning();
    const { identity, optionsForFile } = signingOptions(given);
    expect(identity).toBe("OUR CERTIFICATE");
    for (const file of [app, join(app, "Contents", "MacOS", "Mahoraga"), `${helper} Two`]) {
      expect(optionsForFile(file), file).toBe(usual);
    }
    for (const file of [helper, join(helper, "Contents", "MacOS", "cua-driver")]) {
      expect(optionsForFile(file), file).toEqual({
        hardenedRuntime: true,
        entitlements: join(RESOURCES, "entitlements.screen-helper.plist"),
      });
    }
  });

  test("without a certificate it signs ad hoc, unless the build must be signed", async () => {
    const { signingOptions } = await loadSigning();
    const without = { ...given, identity: undefined };
    expect(signingOptions(without).identity).toBe("-");
    expect(() => signingOptions(without, { forceCodeSigning: true })).toThrow("no certificate");
    expect(signingOptions(given, { forceCodeSigning: true }).identity).toBe("OUR CERTIFICATE");
  });
});

// Real signatures on small stand-in programs. Nothing here is started.
test.describe("the check of a finished package", () => {
  test.skip(process.platform !== "darwin", "the screen helper is a macOS program");
  test.describe.configure({ mode: "serial" });

  let folder: string;
  let archive: string;
  let signedApp: string;
  let compiler = false;

  const run = (command: string, ...args: string[]) =>
    execFileSync(command, args, { stdio: "pipe", timeout: 60_000 });
  const codesign = (...args: string[]) => run("codesign", "--force", "--sign", "-", ...args);

  function compile(words: string, file: string) {
    mkdirSync(dirname(file), { recursive: true });
    const source = join(folder, "stand-in.c");
    writeFileSync(source, `const char *volatile words = "${words}";\nint main(void) { return 0; }`);
    run("xcrun", "clang", "-arch", "arm64", source, "-o", file);
  }

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    compiler = spawnSync("xcrun", ["--find", "swiftc"], { timeout: 20_000 }).status === 0;
    if (!compiler) return;
    folder = mkdtempSync(join(tmpdir(), "packed-screen-helper-"));
    const release = join(folder, "driver-release");
    const driverApp = join(release, "CuaDriver.app", "Contents");
    compile("the driver", join(driverApp, "MacOS", "cua-driver"));
    compile("the launcher", join(driverApp, "Helpers", "cua-launch-helper"));
    // Signed as its maker signs it: with other entitlements and under another name.
    codesign(
      ...["--options", "runtime", "--identifier", "com.example.driver.with.a.long.name"],
      ...["--entitlements", ELECTRON_ENTITLEMENTS, join(driverApp, "MacOS", "cua-driver")],
    );
    writeFileSync(join(release, "LICENSE"), "the licence");
    writeFileSync(join(release, "THIRD_PARTY_NOTICES.md"), "the notices");
    archive = join(folder, "driver.tar.gz");
    run("tar", "-czf", archive, "-C", folder, basename(release));

    const app = join(folder, "Mahoraga.app");
    signedApp = join(app, "Contents", "Helpers", "Mahoraga Screen.app");
    compile("Mahoraga", join(app, "Contents", "MacOS", "Mahoraga"));
    writeFileSync(
      join(app, "Contents", "Info.plist"),
      '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleExecutable</key><string>Mahoraga</string><key>CFBundleIdentifier</key><string>dev.example.mahoraga</string></dict></plist>',
    );
    const { buildScreenHelper } = await import("../../scripts/build-screen-helper.mjs");
    await buildScreenHelper({ app: signedApp, findDriver: () => Promise.resolve(archive) });
    const { sign } = await loadSigning();
    await sign(
      {
        app,
        platform: "darwin",
        identityValidation: false,
        optionsForFile: () => ({ entitlements: ELECTRON_ENTITLEMENTS, hardenedRuntime: true }),
      },
      {},
    );
  });
  test.beforeEach(() => test.skip(!compiler, "swiftc is not available"));
  test.afterAll(() => {
    if (folder) rmSync(folder, { recursive: true, force: true });
  });

  /** What the check says about a copy of the signed helper after `change`. */
  async function faults(change: (contents: string) => void, reseal = true): Promise<string[]> {
    const { assertPackedScreenHelper } = await loadCheck();
    const app = join(mkdtempSync(join(folder, "copy-")), "Mahoraga Screen.app");
    cpSync(signedApp, app, { recursive: true });
    change(join(app, "Contents"));
    if (reseal) codesign("--options", "runtime", app);
    return assertPackedScreenHelper(app, archive).then(
      () => [],
      (error: Error) => error.message.replaceAll(app, "HELPER").split("\n"),
    );
  }
  const HEAD = "The screen helper in HELPER is not as it must be:";

  function changeOneLetter(file: string) {
    const bytes = readFileSync(file);
    const at = bytes.indexOf("the driver\0");
    expect(at).toBeGreaterThan(0);
    bytes[at + 9] = "n".charCodeAt(0);
    writeFileSync(file, bytes);
  }

  test("a helper that is built and signed by us passes, and the app keeps its entitlements", async () => {
    expect(await faults(() => undefined, false)).toEqual([]);
    const outer = spawnSync(
      "codesign",
      ["-d", "--entitlements", "-", "--xml", resolve(signedApp, "../../..")],
      { encoding: "utf8" },
    );
    expect(outer.stdout).toContain("com.apple.security.cs.allow-jit");
  });

  test("an entitlement or a missing hardened runtime is named, for each program", async () => {
    for (const program of ["MacOS/cua-driver", "Helpers/cua-launch-helper"]) {
      const name = basename(program);
      expect(
        await faults((contents) =>
          codesign(
            ...["--options", "runtime", "--entitlements", ELECTRON_ENTITLEMENTS],
            join(contents, program),
          ),
        ),
      ).toEqual([
        HEAD,
        ...["allow-jit", "allow-unsigned-executable-memory", "disable-library-validation"].map(
          (key) => `${name} has the entitlement com.apple.security.cs.${key} and must have none`,
        ),
      ]);
      expect(await faults((contents) => codesign(join(contents, program)))).toEqual([
        HEAD,
        `${name} has no hardened runtime`,
      ]);
    }
    expect(await faults((contents) => codesign(dirname(contents)), false)).toEqual([
      HEAD,
      "mahoraga-screen has no hardened runtime",
    ]);
  });

  test("a driver with one changed byte is not the pinned one, however well it is signed", async () => {
    expect(
      await faults((contents) => {
        changeOneLetter(join(contents, "MacOS", "cua-driver"));
        codesign("--options", "runtime", join(contents, "MacOS", "cua-driver"));
      }),
    ).toEqual([HEAD, "cua-driver is not the program in driver.tar.gz"]);
    expect(
      await faults((contents) => {
        copyFileSync(
          join(contents, "MacOS", "cua-driver"),
          join(contents, "Helpers", "cua-launch-helper"),
        );
      }),
    ).toEqual([HEAD, "cua-launch-helper is not the program in driver.tar.gz"]);
  });

  test("a change after signing is found", async () => {
    expect(
      await faults((contents) => {
        writeFileSync(join(contents, "Resources", "icon.icns"), "another picture");
      }, false),
    ).toEqual([
      HEAD,
      "its signature is not valid: HELPER: a sealed resource is missing or invalid",
    ]);
  });

  test("a missing or changed notice, or a missing program, is named", async () => {
    for (const file of [
      "Resources/cua-driver-LICENSE",
      "Resources/cua-driver-THIRD_PARTY_NOTICES",
      "Helpers/cua-launch-helper",
    ]) {
      const [first] = await faults((contents) => rmSync(join(contents, file)));
      expect(first).toContain(`The screen helper is missing HELPER/Contents/${file}.`);
    }
    expect(
      await faults((contents) => {
        const licence = join(contents, "Resources", "cua-driver-LICENSE");
        chmodSync(licence, 0o644);
        writeFileSync(licence, "");
      }),
    ).toEqual([HEAD, "cua-driver-LICENSE is not the text in driver.tar.gz"]);
  });

  test("the helper is built for the macOS its Info.plist names", async () => {
    const { oldestMacOS } = await import("../../scripts/build-screen-helper.mjs");
    const named = await oldestMacOS(signedApp);
    expect(
      await faults((contents) =>
        run(
          "plutil",
          ...["-replace", "LSMinimumSystemVersion", "-string", "13.0"],
          join(contents, "Info.plist"),
        ),
      ),
    ).toEqual([HEAD, `mahoraga-screen is built for macOS ${named} and its Info.plist says 13.0`]);
  });

  test("the code hash is the same for a certificate, an ad hoc signature and another name", async () => {
    const { codeHash } = await loadCheck();
    // Signed by Apple's certificate, so no keychain is needed here.
    const certified = join(folder, "certified");
    copyFileSync("/usr/bin/true", certified);
    const described = spawnSync("codesign", ["-d", "-vv", certified], { encoding: "utf8" }).stderr;
    expect(described).toContain("Authority=Apple Root CA");
    const adHoc = join(folder, "ad-hoc");
    copyFileSync(certified, adHoc);
    codesign("--identifier", "another.name", "--entitlements", ELECTRON_ENTITLEMENTS, adHoc);
    expect(codeHash(certified)).toBe(codeHash(adHoc));
    expect(codeHash(certified)).not.toBe(codeHash(join(signedApp, "Contents/MacOS/cua-driver")));
  });
});
