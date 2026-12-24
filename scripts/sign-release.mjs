import crypto from "node:crypto";
import fs from "node:fs";

const PKCS8_ED25519_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_ED25519_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function parseArgs(argv) {
  let pubkey = (process.env.UPDATE_PUBLIC_KEY_B64 || "").trim();
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--pubkey" && argv[i + 1]) {
      pubkey = argv[++i].trim();
    } else if (argv[i].startsWith("--pubkey=")) {
      pubkey = argv[i].slice("--pubkey=".length).trim();
    } else {
      positional.push(argv[i]);
    }
  }
  return { pubkey, inputPath: positional[0], outputPath: positional[1] };
}

function main() {
  const { pubkey, inputPath, outputPath } = parseArgs(process.argv.slice(2));
  if (!inputPath || !outputPath) {
    console.error("Usage: node sign-release.mjs [--pubkey <base64>] <input-file> <output-sig-file>");
    process.exit(1);
  }
  if (!pubkey) {
    console.error("Missing public key (--pubkey <base64> or UPDATE_PUBLIC_KEY_B64).");
    process.exit(1);
  }

  const privB64 = (process.env.UPDATE_SIGNING_PRIVATE_KEY || "").trim();
  if (!privB64) {
    console.error("Missing UPDATE_SIGNING_PRIVATE_KEY environment variable.");
    process.exit(1);
  }

  const privSeed = Buffer.from(privB64, "base64");
  if (privSeed.length !== 32) {
    console.error(`Expected 32-byte Ed25519 private key seed, got ${privSeed.length} bytes.`);
    process.exit(1);
  }

  const pubRaw = Buffer.from(pubkey, "base64");
  if (pubRaw.length !== 32) {
    console.error(`Expected 32-byte Ed25519 public key, got ${pubRaw.length} bytes.`);
    process.exit(1);
  }

  const privateKey = crypto.createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, privSeed]),
    format: "der",
    type: "pkcs8",
  });
  const publicKey = crypto.createPublicKey({
    key: Buffer.concat([SPKI_ED25519_PREFIX, pubRaw]),
    format: "der",
    type: "spki",
  });

  const payload = fs.readFileSync(inputPath);
  const signature = crypto.sign(null, payload, privateKey);
  if (signature.length !== 64) {
    console.error(`Unexpected Ed25519 signature length: ${signature.length}`);
    process.exit(1);
  }

  if (!crypto.verify(null, payload, publicKey, signature)) {
    console.error("Ed25519 self-verification failed: private key does not match embedded public key.");
    process.exit(1);
  }

  fs.writeFileSync(outputPath, `${signature.toString("base64")}\n`, "utf8");
  console.log(`Signed and self-verified ${inputPath} -> ${outputPath}`);
}

main();
