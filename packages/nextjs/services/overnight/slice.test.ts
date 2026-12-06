import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import ts from "typescript";

test("financial entry refuses before configuration without an explicit command-scoped go and broadcast", () => {
  const command = resolve("scripts/slice.ts");
  for (const [go, args] of [
    ["", ["--broadcast"]],
    ["yes", []],
    ["", ["--broadcast", "--abandon-expired-unopened", "00000000-0000-4000-8000-000000000001"]],
    ["yes", ["--abandon-expired-unopened", "00000000-0000-4000-8000-000000000001"]],
  ] as const) {
    const result = spawnSync(process.execPath, ["--import", "tsx", command, ...args], {
      env: { ...process.env, OVERNIGHT_TESTNET_GO: go, HEDERA_RPC_URL: "http://127.0.0.1:1" },
      encoding: "utf8",
      windowsHide: true,
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /ambient OVERNIGHT_TESTNET_GO=yes and --broadcast/);
    assert(!result.stderr.includes("127.0.0.1"));
  }
  const invalid = spawnSync(
    process.execPath,
    ["--import", "tsx", command, "--broadcast", "--abandon-expired-unopened", "wrong-run"],
    {
      env: { ...process.env, OVERNIGHT_TESTNET_GO: "yes", HEDERA_RPC_URL: "http://127.0.0.1:1" },
      encoding: "utf8",
      windowsHide: true,
    },
  );
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /original slice UUID/);
  assert(!invalid.stderr.includes("127.0.0.1"));
});

function lenderTermReaders(root: string) {
  const config = ts.readConfigFile(join(root, "tsconfig.json"), ts.sys.readFile);
  assert(!config.error);
  const { fileNames, options, errors } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
  assert.deepEqual(errors, []);
  const definition = resolve(root, "services/overnight/params.ts");
  function usesTerms(node: ts.Node): boolean {
    if (ts.isIdentifier(node) && node.text === "lenderParams") return true;
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression))
      return node.argumentExpression.text === "lenderParams" || usesTerms(node.expression);
    return Boolean(ts.forEachChild(node, usesTerms));
  }
  return fileNames
    .filter(f => !/(?:^|[\\/])(?:node_modules|\.next)[\\/]|\.(?:d|test)\.[cm]?[jt]sx?$/.test(f))
    .filter(f => {
      const source = readFileSync(f, "utf8");
      if (!source.includes("lenderParams")) return false;
      const importsParams = ts.preProcessFile(source, true, true).importedFiles.some(({ fileName }) => {
        const target = ts.resolveModuleName(fileName, f, options, ts.sys).resolvedModule;
        return target && resolve(target.resolvedFileName) === definition;
      });
      return importsParams && usesTerms(ts.createSourceFile(f, source, ts.ScriptTarget.Latest));
    })
    .map(f => relative(root, f).replaceAll("\\", "/"))
    .sort();
}

test("live production offer readers and decisions cannot import local demo lender terms", () => {
  assert.deepEqual(lenderTermReaders(process.cwd()), [
    "scripts/register-directory.ts",
    "services/overnight/accounts.ts",
    "services/overnight/fakeMarket.ts",
  ]);
});

test("the lender terms guard catches named and namespace reads throughout compiled production sources", t => {
  const root = mkdtempSync(join(tmpdir(), "overnight-terms-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const fixtures = {
    "services/overnight/params.ts": "export const lenderParams = {}; export const DEMO = {};",
    "scripts/allowed.test.ts": 'import { lenderParams } from "../services/overnight/params";',
    "components/allowed.tsx":
      'import * as config from "../services/overnight/params"; export const demo = config.DEMO;',
    "app/namespace.ts":
      'import * as config from "../services/overnight/params"; export const rates = config.lenderParams;',
    "hooks/useRates.ts": 'import { lenderParams as rates } from "../services/overnight/params";',
    "utils/rates.ts":
      'import * as config from "../services/overnight/params"; export const rates = config["lenderParams"];',
    "contracts/rates.ts": 'import { lenderParams } from "../services/overnight/params";',
  };
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ include: ["**/*.ts", "**/*.tsx"] }));
  for (const [file, source] of Object.entries(fixtures)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), source);
  }
  assert.deepEqual(lenderTermReaders(root), [
    "app/namespace.ts",
    "contracts/rates.ts",
    "hooks/useRates.ts",
    "utils/rates.ts",
  ]);
});
