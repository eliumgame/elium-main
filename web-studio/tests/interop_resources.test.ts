import { describe, it, expect } from "vitest";
import { execFileSync, spawnSync } from "child_process";
import { existsSync } from "fs";
import { join } from "path";
import { readEliumPackage, writeEliumPackage } from "../src/format/elium-package";
import { createEliumFile } from "../src/format/document";
import { sha256Hex } from "../src/format/canonical";

const WINDOWS_VENV_PYTHON = join(__dirname, "..", "..", ".venv", "Scripts", "python.exe");
const PYTHON_EXEC = [
  process.env.PYTHON,
  existsSync(WINDOWS_VENV_PYTHON) ? WINDOWS_VENV_PYTHON : undefined,
  "python3",
  "python",
]
  .filter((c): c is string => Boolean(c))
  .find((c) => spawnSync(c, ["--version"], { stdio: "ignore" }).status === 0);
const HELPER = join(__dirname, "..", "..", "tests", "python", "interop_helper.py");

const BYTES = new Uint8Array(Array.from({ length: 500 }, (_, i) => (i * 7) % 256));

describe.skipIf(!PYTHON_EXEC)("ressources chiffrées elium-res/1 : Python <-> Web", () => {
  it("le Web lit les ressources d'un .elium chiffré écrit par Python", async () => {
    const blob = execFileSync(PYTHON_EXEC!, [HELPER, "doc-encode-resources", "pw-interop-long"], {
      input: Buffer.from(BYTES),
    });
    const { file, integrity } = await readEliumPackage(new Uint8Array(blob), { password: "pw-interop-long" });
    expect(integrity.resourcesTampered).toEqual([]);
    const id = await sha256Hex(BYTES);
    expect(file.resources.get(id)).toEqual(BYTES);
    expect(file.resourceIndex[0]!.name).toBe("interop.bin");
  });

  it("Python lit les ressources d'un .elium chiffré écrit par le Web", async () => {
    const file = await createEliumFile({ title: "web-res", profile: "encrypted" });
    const id = await sha256Hex(BYTES);
    file.resourceIndex.push({
      id,
      name: "web.bin",
      mime: "application/octet-stream",
      size: BYTES.length,
      kind: "image",
    });
    file.resources.set(id, BYTES);
    const blob = await writeEliumPackage(file, { password: "pw-interop-long" });
    const out = execFileSync(PYTHON_EXEC!, [HELPER, "doc-decode-resources", "pw-interop-long"], {
      input: Buffer.from(blob),
      encoding: "utf-8",
    });
    const res = JSON.parse(out);
    expect(res.tampered).toEqual([]);
    expect(res.loaded[id]).toBe(id); // sha256 des octets lus par Python == id
    expect(res.index[0].name).toBe("web.bin");
  });
});
