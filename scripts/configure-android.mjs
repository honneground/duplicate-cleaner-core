import fs from "node:fs";
import path from "node:path";
import { configureMediaAudioAndroid, configureMediaImagesAndroid } from "./configure-media-images-android.mjs";
import { configureSafAndroid } from "./configure-saf-android.mjs";

function parseArgs(argv) {
  let configPath = "";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--config" && argv[i + 1]) {
      configPath = argv[++i];
    } else if (argv[i].startsWith("--config=")) {
      configPath = argv[i].slice("--config=".length);
    }
  }
  return { configPath };
}

function main() {
  const { configPath } = parseArgs(process.argv.slice(2));
  const resolvedConfig = configPath
    ? path.resolve(process.cwd(), configPath)
    : path.resolve(process.cwd(), "android-config.json");

  if (!fs.existsSync(resolvedConfig)) {
    console.error(`Android config not found: ${resolvedConfig}`);
    process.exit(1);
  }

  const config = JSON.parse(fs.readFileSync(resolvedConfig, "utf8"));
  const mode = config.storageMode || "media_images";
  const opts = {
    storageMode: mode,
    canonicalMode: config.canonicalMode || "none",
    appName: config.appName || "Duplicate Cleaner",
    slug: config.slug || "duplicate-cleaner",
    repoSlug: config.repoSlug || "honneground/duplicate-cleaner",
    defaultLightBg: config.defaultLightBg || "#FEF7FF",
    defaultDarkBg: config.defaultDarkBg || "#141218",
  };

  if (mode === "saf") {
    configureSafAndroid(opts);
  } else if (mode === "media_images") {
    configureMediaImagesAndroid(opts);
  } else if (mode === "media_audio") {
    configureMediaAudioAndroid(opts);
  } else {
    console.error(`Unsupported Android storageMode: ${mode}`);
    process.exit(1);
  }
}

main();
