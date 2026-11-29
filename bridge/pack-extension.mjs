#!/usr/bin/env node
/**
 * Pack bridge/flash-switch into a .vsix so `cursor --install-extension`
 * registers it. The installer then swaps the installed folder for a junction
 * to bridge/flash-switch, so every Flash update reaches the extension too.
 *
 *   node pack-extension.mjs <out.vsix>
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirEntries, zipBuffer } from "./zip-write.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export function packExtension(out, dir = path.join(HERE, "flash-switch")) {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));
  const id = `${pkg.publisher}.${pkg.name}`;
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");
  const manifest = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="${esc(pkg.name)}" Version="${esc(pkg.version)}" Publisher="${esc(pkg.publisher)}" />
    <DisplayName>${esc(pkg.displayName || pkg.name)}</DisplayName>
    <Description xml:space="preserve">${esc(pkg.description || "")}</Description>
    <Properties><Property Id="Microsoft.VisualStudio.Code.Engine" Value="${esc(pkg.engines?.vscode || "*")}" /></Properties>
  </Metadata>
  <Installation><InstallationTarget Id="Microsoft.VisualStudio.Code" /></Installation>
  <Dependencies />
  <Assets><Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" /></Assets>
</PackageManifest>
`;
  const types = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension=".json" ContentType="application/json" /><Default Extension=".js" ContentType="application/javascript" /><Default Extension=".mjs" ContentType="application/javascript" /><Default Extension=".vsixmanifest" ContentType="text/xml" /></Types>
`;
  const entries = [
    { name: "[Content_Types].xml", data: Buffer.from(types) },
    { name: "extension.vsixmanifest", data: Buffer.from(manifest) },
    ...dirEntries(dir, "extension/"),
  ];
  fs.writeFileSync(out, zipBuffer(entries));
  return { id, version: pkg.version, files: entries.length };
}

if (process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  const out = path.resolve(process.argv[2] || "flash-switch.vsix");
  const r = packExtension(out);
  console.log(JSON.stringify({ ...r, out }));
}
