import { readFile, writeFile } from "node:fs/promises";

const argumentsList = process.argv.slice(2);
if (argumentsList.length > 1 || (argumentsList.length === 1 && argumentsList[0] !== "--check")) {
  throw new Error("Usage: node server/sync-gateway.mjs [--check]");
}

const source = await readFile(new URL("./gateway.py", import.meta.url), "utf8");
const destination = new URL("./gateway-source.ts", import.meta.url);
const generated = `export const gatewaySource = ${JSON.stringify(source)};\n`;
let existing;
try {
  existing = await readFile(destination, "utf8");
} catch (error) {
  if (error.code !== "ENOENT") {
    throw error;
  }
}

if (argumentsList[0] === "--check") {
  if (existing !== generated) {
    throw new Error("gateway-source.ts is stale; run npm run sync:gateway");
  }
  console.log("Gateway source matches the bundled resource.");
} else if (existing !== generated) {
  await writeFile(destination, generated);
  console.log("Updated the bundled gateway resource.");
} else {
  console.log("Bundled gateway resource is current.");
}
