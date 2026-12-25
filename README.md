# duplicate-cleaner-core

Shared Rust backend, React/TypeScript Material 3 Expressive UI shell, and build/release scripts for the Duplicate Cleaner app family:

- [Duplicate Image Cleaner](https://github.com/honneground/duplicate-image-cleaner) — exact pixel deduplication across image formats
- [Duplicate File Cleaner](https://github.com/honneground/duplicate-file-cleaner) — fast exact-file deduplication for any file type
- [Duplicate Document Cleaner](https://github.com/honneground/duplicate-document-cleaner) — lossless canonical deduplication for PDF, Office, ODF, EPUB, and plain-text documents
- [Duplicate Music Cleaner](https://github.com/honneground/duplicate-music-cleaner) — exact decoded PCM deduplication across lossless and lossy audio formats with metadata and playback preview

## Layout

- `crates/cleaner-core`: Rust scanning, 3-stage exact-file hashing (size bucket, 4 KiB head/tail sample, streaming BLAKE3), safe cleanup, local fingerprint cache, portable self-installer, Ed25519-verified updater, `dcmedia` range-streaming audio preview protocol, and shared Tauri runtime.
- `ui/src`: Parameterized React 19 + TypeScript + Material 3 Expressive UI shell, Web/PWA engine, audio inspector/player, and Android bridge supporting `media_images`, `media_audio`, and `saf` storage modes.
- `scripts`: Shared `sign-release.mjs` (Ed25519 release signing) and `configure-android.mjs` (Android manifest, insets, theme, updater, and storage bridges).

## Behaviour shared by all apps

- **Hidden files** (dot-entries, and on Windows also files with the Hidden attribute) are skipped unless enabled in Settings. Recycle bins and system trash folders are always skipped.
- **Matching options**: an app lists the differences its Standard mode ignores in `matchOptions` (`appConfig.ts`); set `defaultOn` for one that must match unless the user turns it off. Enabled ids reach `FileAnalyzer::analyze_standard` as `CompareOptions` (and the web and Android scanners as `compare`); each one must change the returned hash. Results remember the options they were made with, so cleanup re-checks files the same way.
- **Most Complete Info** keep rule: `FileAnalyzer::details` names the descriptive fields a file has filled in, and the copy with the most is kept. Set `detailsLabel` in the app config to offer the rule; it is then the default for new installations. Saved keep rules are never changed.
- **Hard links** are left out unless "Include hard links" is on.
- **Overlapping folders** cannot be added together, so a file is never listed as its own duplicate.
- **Fingerprint cache**: desktop and Android scans store file paths, sizes, timestamps, and content hashes in `scan-fingerprints.tsv` in the app's cache folder, so unchanged files are not decoded again. It never leaves the device and is only used for finding matches; every file is read again right before it is moved or deleted.
- **Activity** keeps a local history of scans and cleanups with the affected paths.

## Tests

```sh
cargo test --manifest-path crates/cleaner-core/Cargo.toml
node --test "ui/tests/*.test.mjs"
```

Consumer apps mount this repository as a `core/` Git submodule pinned to a release tag.

## License

Copyright (C) 2026 honneground

This project is licensed under the [GNU General Public License v3.0](LICENSE) (`GPL-3.0-only`).
