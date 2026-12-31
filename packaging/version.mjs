// Pone en el proyecto la versión del tag: v1.2.3 → 1.2.3. Sin versión no hace nada.
import { readFileSync, writeFileSync } from "node:fs";

const version = (process.argv[2] ?? "").replace(/^v/, "");
if (version) {
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/.test(version)) {
    console.error(`«${version}» no es una versión válida. Usa el formato v1.2.3 o v1.2.3-beta.1`);
    process.exit(1);
  }
  const toml = readFileSync("Cargo.toml", "utf8");
  writeFileSync("Cargo.toml", toml.replace(/^version = ".*"$/m, `version = "${version}"`));
  console.log(`Versión ${version}`);
}
