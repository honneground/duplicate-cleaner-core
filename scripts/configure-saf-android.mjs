import fs from "node:fs";
import path from "node:path";

function findFile(dir, filename) {
  if (!fs.existsSync(dir)) return null;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findFile(full, filename);
      if (found) return found;
    } else if (entry.name === filename) {
      return full;
    }
  }
  return null;
}

function copyAdaptiveIcons(resRoot, iconSrcRoot) {
  const staleBaseNames = new Set([
    "ic_launcher_foreground",
    "ic_launcher_monochrome",
    "ic_launcher_background",
  ]);

  if (fs.existsSync(resRoot)) {
    for (const dirEntry of fs.readdirSync(resRoot, { withFileTypes: true })) {
      if (!dirEntry.isDirectory()) continue;
      const subDir = path.join(resRoot, dirEntry.name);
      for (const fileEntry of fs.readdirSync(subDir, { withFileTypes: true })) {
        if (!fileEntry.isFile()) continue;
        const base = path.parse(fileEntry.name).name;
        if (staleBaseNames.has(base)) {
          fs.rmSync(path.join(subDir, fileEntry.name), { force: true });
        }
        if (
          dirEntry.name === "mipmap-anydpi-v26" &&
          (base === "ic_launcher" || base === "ic_launcher_round")
        ) {
          fs.rmSync(path.join(subDir, fileEntry.name), { force: true });
        }
      }
    }
  }

  const assetsToCopy = [
    "values/ic_launcher_background.xml",
    "drawable/ic_launcher_foreground.xml",
    "drawable/ic_launcher_monochrome.xml",
    "mipmap-anydpi-v26/ic_launcher.xml",
    "mipmap-anydpi-v26/ic_launcher_round.xml",
  ];
  for (const density of ["mdpi", "hdpi", "xhdpi", "xxhdpi", "xxxhdpi"]) {
    assetsToCopy.push(`mipmap-${density}/ic_launcher.png`);
    assetsToCopy.push(`mipmap-${density}/ic_launcher_round.png`);
  }

  for (const relPath of assetsToCopy) {
    const src = path.join(iconSrcRoot, relPath);
    const dst = path.join(resRoot, relPath);
    if (!fs.existsSync(src)) {
      console.error(`Missing Android icon asset: ${src}`);
      process.exit(1);
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  console.log(`Copied ${assetsToCopy.length} adaptive launcher icon assets into ${resRoot}.`);
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function configureSafAndroid({
  appName,
  slug,
  repoSlug,
  defaultLightBg,
  defaultDarkBg,
  canonicalMode = "none",
}) {
  const androidMain = path.resolve(
    process.cwd(),
    "src-tauri",
    "gen",
    "android",
    "app",
    "src",
    "main"
  );
  const manifestPath = path.join(androidMain, "AndroidManifest.xml");
  const javaRoot = path.join(androidMain, "java");
  const resRoot = path.join(androidMain, "res");
  const iconSrcRoot = path.resolve(process.cwd(), "src-tauri", "icons", "android");

  if (!fs.existsSync(manifestPath)) {
    console.error(`AndroidManifest.xml not found at ${manifestPath}`);
    process.exit(1);
  }

  // 1. Minimal permissions ONLY: INTERNET + REQUEST_INSTALL_PACKAGES (zero storage permissions).
  let xml = fs.readFileSync(manifestPath, "utf8");
  for (const perm of [
    "MANAGE_EXTERNAL_STORAGE",
    "READ_EXTERNAL_STORAGE",
    "WRITE_EXTERNAL_STORAGE",
    "READ_MEDIA_IMAGES",
    "READ_MEDIA_VIDEO",
    "READ_MEDIA_AUDIO",
  ]) {
    xml = xml.replace(
      new RegExp(`\\s*<uses-permission\\s+android:name="android\\.permission\\.${perm}"[^>]*/>`, "g"),
      ""
    );
  }

  const permissions = [
    '    <uses-permission android:name="android.permission.INTERNET" />',
    '    <uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />',
  ];
  const missing = permissions.filter((line) => {
    const m = line.match(/android:name="([^"]+)"/);
    return m && !xml.includes(`android:name="${m[1]}"`);
  });
  if (missing.length > 0) {
    const idx = xml.indexOf("<application");
    if (idx === -1) {
      console.error("Could not find <application tag in AndroidManifest.xml");
      process.exit(1);
    }
    xml = `${xml.slice(0, idx)}${missing.join("\n")}\n\n${xml.slice(idx)}`;
  }

  if (!xml.includes("<queries>")) {
    const queriesBlock = `    <queries>
        <package android:name="local.duplicate_image_cleaner.desktop" />
        <package android:name="local.duplicate_file_cleaner.desktop" />
        <package android:name="com.honneground.duplicatedocumentcleaner" />
        <package android:name="com.honneground.duplicatemusiccleaner" />
    </queries>\n\n`;
    xml = xml.replace("<application", `${queriesBlock}<application`);
  }

  // FileProvider for verified in-app APK updates (reuse existing provider if present).
  let fileProviderAuthorityExpr = '"$packageName.fileprovider"';
  const fpRegex = /<provider\b[\s\S]*?android:name="androidx\.core\.content\.FileProvider"[\s\S]*?<\/provider>/;
  const existingFpMatch = xml.match(fpRegex);
  if (existingFpMatch) {
    const fpBlock = existingFpMatch[0];
    const authMatch = fpBlock.match(/android:authorities="([^"]+)"/);
    if (authMatch) {
      const rawAuth = authMatch[1];
      fileProviderAuthorityExpr = rawAuth.includes("${applicationId}")
        ? `"${rawAuth.replace(/\$\{applicationId\}/g, "$packageName")}"`
        : `"${rawAuth}"`;
    }
    const resMatch = fpBlock.match(/android:resource="@xml\/([^"]+)"/);
    const xmlName = resMatch ? resMatch[1] : "file_paths";
    const fpXmlPath = path.join(resRoot, "xml", `${xmlName}.xml`);
    if (fs.existsSync(fpXmlPath)) {
      let fpXml = fs.readFileSync(fpXmlPath, "utf8");
      if (!fpXml.includes('path="updates/"')) {
        fpXml = fpXml.replace("</paths>", '    <cache-path name="dc_updates" path="updates/" />\n</paths>');
        fs.writeFileSync(fpXmlPath, fpXml, "utf8");
      }
    } else {
      fs.mkdirSync(path.dirname(fpXmlPath), { recursive: true });
      fs.writeFileSync(
        fpXmlPath,
        '<?xml version="1.0" encoding="utf-8"?>\n<paths>\n    <cache-path name="dc_updates" path="updates/" />\n</paths>\n',
        "utf8"
      );
    }
  } else {
    const fpXmlPath = path.join(resRoot, "xml", "dc_update_paths.xml");
    fs.mkdirSync(path.dirname(fpXmlPath), { recursive: true });
    fs.writeFileSync(
      fpXmlPath,
      '<?xml version="1.0" encoding="utf-8"?>\n<paths>\n    <cache-path name="dc_updates" path="updates/" />\n</paths>\n',
      "utf8"
    );
    const providerSnippet = `        <provider
            android:name="androidx.core.content.FileProvider"
            android:authorities="\${applicationId}.fileprovider"
            android:exported="false"
            android:grantUriPermissions="true">
            <meta-data
                android:name="android.support.FILE_PROVIDER_PATHS"
                android:resource="@xml/dc_update_paths" />
        </provider>`;
    xml = xml.replace("</application>", `${providerSnippet}\n    </application>`);
  }

  fs.writeFileSync(manifestPath, xml, "utf8");
  console.log("Updated AndroidManifest.xml with SAF-only minimal permissions.");

  // 2. Patch MainActivity.kt with SAF scanner/cleaner + theme/insets/back/updater bridge.
  const mainActivityPath = findFile(javaRoot, "MainActivity.kt");
  if (!mainActivityPath) {
    console.error(`MainActivity.kt not found under ${javaRoot}`);
    process.exit(1);
  }
  const originalKt = fs.readFileSync(mainActivityPath, "utf8");
  const pkgMatch = originalKt.match(/^\s*package\s+([^\r\n]+)/m);
  if (!pkgMatch) {
    console.error(`Could not detect package declaration in ${mainActivityPath}`);
    process.exit(1);
  }
  const pkgName = pkgMatch[1].trim();
  const escapedSlug = escapeRegex(slug);

  const mainActivityKt = `package ${pkgName}

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.DocumentsContract
import android.provider.Settings
import android.view.View
import android.webkit.JavascriptInterface
import android.webkit.MimeTypeMap
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction
import java.security.MessageDigest
import java.util.TreeMap
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import java.util.zip.ZipInputStream

class MainActivity : TauriActivity() {
  override val handleBackNavigation: Boolean = false

  private data class SafEntry(
    val id: Int,
    val docUri: Uri,
    val treeUri: Uri,
    val docId: String,
    val parentDocIds: List<String>,
    val name: String,
    val displayPath: String,
    val rank: Int,
    val isProtected: Boolean,
    val size: Long,
    val lastModified: Long,
    val sha256: String
  )

  private data class DiscoveredSafItem(
    val docUri: Uri,
    val treeUri: Uri,
    val docId: String,
    val parentDocIds: List<String>,
    val name: String,
    val displayPath: String,
    val rank: Int,
    val isProtected: Boolean,
    val size: Long,
    val lastModified: Long
  )

  private var webViewRef: WebView? = null
  private lateinit var safTreeLauncher: ActivityResultLauncher<Intent>
  private val cancelFlag = AtomicBoolean(false)
  private val progDone = AtomicInteger(0)
  private val progTotal = AtomicInteger(0)
  private val progPhase = AtomicReference("")
  private val nextId = AtomicInteger(1)
  private val canonicalMode = "${canonicalMode}"
  @Volatile private var sessionGroups: List<List<SafEntry>> = emptyList()
  @Volatile private var sessionRootTreeUris: List<String> = emptyList()
  @Volatile private var sessionExactFile: Boolean = true
  /** Differences that keep documents apart: "properties" and "text_encoding". */
  @Volatile private var sessionCompare: Set<String> = emptySet()
  @Volatile private var sessionCompareMode: Boolean = false
  private val familyPackages = setOf(
    "local.duplicate_image_cleaner.desktop",
    "local.duplicate_file_cleaner.desktop",
    "com.honneground.duplicatedocumentcleaner",
    "com.honneground.duplicatemusiccleaner"
  )
  private val familyRepos = mapOf(
    "duplicate-image-cleaner" to "honneground/duplicate-image-cleaner",
    "duplicate-file-cleaner" to "honneground/duplicate-file-cleaner",
    "duplicate-document-cleaner" to "honneground/duplicate-document-cleaner",
    "duplicate-music-cleaner" to "honneground/duplicate-music-cleaner"
  )

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)

    safTreeLauncher = registerForActivityResult(
      ActivityResultContracts.StartActivityForResult()
    ) { result ->
      val treeUri = if (result.resultCode == Activity.RESULT_OK) result.data?.data else null
      if (treeUri == null) {
        emitSafFolderResult("", "", true)
        return@registerForActivityResult
      }
      try {
        val flags = Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION
        contentResolver.takePersistableUriPermission(treeUri, flags)
      } catch (_: Exception) {
      }
      emitSafFolderResult(treeUri.toString(), describeSafTreeUri(treeUri), false)
    }

    WindowCompat.setDecorFitsSystemWindows(window, false)
    @Suppress("DEPRECATION")
    window.statusBarColor = Color.TRANSPARENT
    @Suppress("DEPRECATION")
    window.navigationBarColor = Color.TRANSPARENT

    val nightMask = resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK
    val isDark = nightMask == Configuration.UI_MODE_NIGHT_YES
    applySystemBarStyle(if (isDark) "${defaultDarkBg}" else "${defaultLightBg}", isDark)

    val content = findViewById<View>(android.R.id.content)
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, windowInsets ->
      val bars = windowInsets.getInsets(
        WindowInsetsCompat.Type.systemBars() or
          WindowInsetsCompat.Type.displayCutout() or
          WindowInsetsCompat.Type.ime()
      )
      view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(content)

    val backCallback = object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        val wv = webViewRef
        if (wv == null) {
          isEnabled = false
          onBackPressedDispatcher.onBackPressed()
          isEnabled = true
          return
        }
        wv.evaluateJavascript(
          "(function(){ return window.__handleAndroidBack ? Boolean(window.__handleAndroidBack()) : false; })()"
        ) { result ->
          if (result != "true") {
            isEnabled = false
            onBackPressedDispatcher.onBackPressed()
            isEnabled = true
          }
        }
      }
    }
    onBackPressedDispatcher.addCallback(this, backCallback)
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    webViewRef = webView
    webView.overScrollMode = View.OVER_SCROLL_NEVER
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      webView.defaultFocusHighlightEnabled = false
    }
    webView.addJavascriptInterface(SystemBarsBridge(), "AndroidSystemBars")
  }

  override fun onResume() {
    super.onResume()
    notifyInstallPermissionState()
  }

  private fun dispatchCustomEvent(name: String, detailJson: String) {
    runOnUiThread {
      webViewRef?.evaluateJavascript(
        "window.dispatchEvent(new CustomEvent('$name',{detail:$detailJson}));",
        null
      )
    }
  }

  private fun emitSafFolderResult(uri: String, label: String, cancelled: Boolean) {
    val payload = JSONObject()
      .put("uri", uri)
      .put("label", label)
      .put("cancelled", cancelled)
      .toString()
    dispatchCustomEvent("android-saf-folder", payload)
  }

  private fun describeSafTreeUri(treeUri: Uri): String {
    return try {
      val docId = DocumentsContract.getTreeDocumentId(treeUri)
      val clean = docId.substringAfter(':').trim('/')
      if (clean.isEmpty()) docId.substringBefore(':').ifEmpty { "Folder" } else clean
    } catch (_: Exception) {
      treeUri.lastPathSegment ?: "Folder"
    }
  }

  private fun launchSafFolderPicker() {
    try {
      val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
        addFlags(
          Intent.FLAG_GRANT_READ_URI_PERMISSION or
            Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
            Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or
            Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
        )
      }
      safTreeLauncher.launch(intent)
    } catch (_: Exception) {
      emitSafFolderResult("", "", true)
    }
  }

  private fun setProgress(phase: String, done: Int, total: Int) {
    progPhase.set(phase)
    progDone.set(done)
    progTotal.set(total)
  }

  private fun sha256Hex(bytes: ByteArray): String {
    val digest = MessageDigest.getInstance("SHA-256").digest(bytes)
    val sb = StringBuilder(digest.size * 2)
    for (b in digest) sb.append(String.format("%02x", b))
    return sb.toString()
  }

  private fun quickSampleHash(docUri: Uri, size: Long): String {
    val md = MessageDigest.getInstance("SHA-256")
    val sizeBuf = ByteBuffer.allocate(8)
    for (shift in 0 until 64 step 8) {
      sizeBuf.put(((size ushr shift) and 0xFFL).toByte())
    }
    md.update(sizeBuf.array())

    val sampleSize = 4096
    val pfd = contentResolver.openFileDescriptor(docUri, "r")
      ?: throw IllegalStateException("Cannot open file descriptor")
    pfd.use {
      FileInputStream(it.fileDescriptor).use { fis ->
        val channel = fis.channel
        val headBuf = ByteBuffer.allocate(sampleSize)
        channel.position(0L)
        while (headBuf.hasRemaining()) {
          val n = channel.read(headBuf)
          if (n <= 0) break
        }
        headBuf.flip()
        val headBytes = ByteArray(headBuf.remaining())
        headBuf.get(headBytes)
        md.update(headBytes)

        if (size > sampleSize * 2L) {
          val tailBuf = ByteBuffer.allocate(sampleSize)
          channel.position(size - sampleSize)
          while (tailBuf.hasRemaining()) {
            val n = channel.read(tailBuf)
            if (n <= 0) break
          }
          tailBuf.flip()
          val tailBytes = ByteArray(tailBuf.remaining())
          tailBuf.get(tailBytes)
          md.update(tailBytes)
        }
      }
    }
    val digest = md.digest()
    val sb = StringBuilder(digest.size * 2)
    for (b in digest) sb.append(String.format("%02x", b))
    return sb.toString()
  }

  private fun streamSha256(docUri: Uri): Pair<String, Long> {
    val md = MessageDigest.getInstance("SHA-256")
    val buf = ByteArray(64 * 1024)
    var total = 0L
    val stream = contentResolver.openInputStream(docUri)
      ?: throw IllegalStateException("Cannot open file")
    stream.use { input ->
      while (true) {
        if (cancelFlag.get()) throw IllegalStateException("Scan cancelled")
        val n = input.read(buf)
        if (n <= 0) break
        md.update(buf, 0, n)
        total += n
      }
    }
    val digest = md.digest()
    val sb = StringBuilder(digest.size * 2)
    for (b in digest) sb.append(String.format("%02x", b))
    return Pair(sb.toString(), total)
  }

  private fun fileExtension(name: String): String {
    val dot = name.lastIndexOf('.')
    return if (dot > 0 && dot < name.length - 1) name.substring(dot + 1).lowercase() else ""
  }

  private fun updateLengthPrefixed(md: MessageDigest, bytes: ByteArray) {
    val lenBuf = ByteBuffer.allocate(8)
    val len = bytes.size.toLong()
    for (shift in 0 until 64 step 8) {
      lenBuf.put(((len ushr shift) and 0xFFL).toByte())
    }
    md.update(lenBuf.array())
    md.update(bytes)
  }

  private fun updateDigestHex(md: MessageDigest): String {
    val digest = md.digest()
    val sb = StringBuilder(digest.size * 2)
    for (b in digest) sb.append(String.format("%02x", b))
    return sb.toString()
  }

  private fun normalizeLineEndings(s: String): String =
    s.replace("\\r\\n", "\\n").replace("\\r", "\\n")

  private fun normalizeOoxmlXml(entryPath: String, text: String): String {
    var out = normalizeLineEndings(text)
    out = out.replace(
      Regex("""\\s+(?:w:rsid(?:RPr|RDefault|R|P|Tr|Sect|Del|Ins)?|w14:paraId|w14:textId)=("[^"]*"|'[^']*')"""),
      ""
    )
    out = out.replace(Regex("""<w:rsids\\b[\\s\\S]*?</w:rsids>"""), "")
    if (entryPath.equals("[Content_Types].xml", ignoreCase = true)) {
      out = out.replace(
        Regex("""<Override\\b[^>]*PartName="/docProps/[^"]*"[^>]*/>"""),
        ""
      )
    } else if (entryPath.equals("_rels/.rels", ignoreCase = true)) {
      out = out.replace(
        Regex("""<Relationship\\b[^>]*Target="/?docProps/[^"]*"[^>]*/>"""),
        ""
      )
    }
    return out
  }

  /** Settings inside the book information that change how pages are shown or read aloud. */
  private val epubDisplaySetting = Regex(
    """["'](?:rendition:|media:|fixed-layout|original-resolution|primary-writing-mode|orientation-lock|book-type|zero-gutter|zero-margin)"""
  )

  /**
   * Drops the book information (title, author, identifier, dates, ...) and keeps display settings.
   * Scrambled fonts are decoded with the identifier, so it can be kept.
   */
  private fun normalizeEpubOpf(text: String, keepIdentifier: Boolean): String =
    Regex("""<metadata(?=[\\s>])([\\s\\S]*?)</metadata>""").replace(normalizeLineEndings(text)) { block ->
      block.groupValues[1].split("<").drop(1).filter { element ->
        (element.startsWith("meta") && epubDisplaySetting.containsMatchIn(element)) ||
          (keepIdentifier && element.startsWith("dc:identifier"))
      }.joinToString("") { "<" + it.trimEnd() }
    }

  /** The EPUB 2 table of contents repeats the identifier, title, and author of the book. */
  private fun normalizeEpubNcx(text: String): String =
    normalizeLineEndings(text).replace(
      Regex("""<(head|docTitle|docAuthor)(?=[\\s>])[\\s\\S]*?</\\1>"""),
      ""
    )

  private fun readAllBytes(docUri: Uri): ByteArray {
    val stream = contentResolver.openInputStream(docUri)
      ?: throw IllegalStateException("Cannot open file")
    stream.use { input ->
      val out = ByteArrayOutputStream()
      val buf = ByteArray(64 * 1024)
      while (true) {
        if (cancelFlag.get()) throw IllegalStateException("Scan cancelled")
        val n = input.read(buf)
        if (n <= 0) break
        out.write(buf, 0, n)
      }
      return out.toByteArray()
    }
  }

  private fun decodeStrictUtf8(bytes: ByteArray): String? {
    return try {
      val decoder = Charsets.UTF_8.newDecoder()
        .onMalformedInput(CodingErrorAction.REPORT)
        .onUnmappableCharacter(CodingErrorAction.REPORT)
      decoder.decode(ByteBuffer.wrap(bytes)).toString()
    } catch (_: CharacterCodingException) {
      null
    }
  }

  private fun canonicalDocumentHash(docUri: Uri, name: String, compare: Set<String>): String {
    val ext = fileExtension(name)
    val plainTextExts = setOf("txt", "md", "csv", "json", "xml", "html", "htm", "tex")
    val ooxmlExts = setOf("docx", "xlsx", "pptx")
    val odfExts = setOf("odt", "ods", "odp")
    val properties = "properties" in compare

    if (ext in plainTextExts) {
      if ("text_encoding" in compare) return streamSha256(docUri).first
      val raw = readAllBytes(docUri)
      val decoded = decodeStrictUtf8(raw)
      val md = MessageDigest.getInstance("SHA-256")
      if (decoded != null) {
        val stripped = if (decoded.startsWith("\\uFEFF")) decoded.substring(1) else decoded
        val normalized = normalizeLineEndings(stripped).toByteArray(Charsets.UTF_8)
        md.update("doc:text:v1\\u0000".toByteArray(Charsets.UTF_8))
        md.update(normalized)
      } else {
        md.update("doc:raw-text:v1\\u0000".toByteArray(Charsets.UTF_8))
        md.update(raw)
      }
      return updateDigestHex(md)
    }

    if (ext in ooxmlExts || ext in odfExts || ext == "epub") {
      val entries = TreeMap<String, ByteArray>()
      val stream = contentResolver.openInputStream(docUri)
        ?: throw IllegalStateException("Cannot open container")
      stream.use { input ->
        ZipInputStream(input).use { zip ->
          val buf = ByteArray(16 * 1024)
          while (true) {
            if (cancelFlag.get()) throw IllegalStateException("Scan cancelled")
            val entry = zip.nextEntry ?: break
            if (entry.isDirectory) continue
            val normPath = entry.name.replace('\\\\', '/').trimStart('/')
            val lower = normPath.lowercase()
            val skip = when {
              ext in ooxmlExts -> lower.startsWith("docprops/") &&
                (!properties || lower.startsWith("docprops/thumbnail"))
              ext in odfExts -> (lower == "meta.xml" && !properties) || lower.startsWith("thumbnails/")
              else -> false
            }
            if (skip) continue
            val out = ByteArrayOutputStream()
            while (true) {
              val n = zip.read(buf)
              if (n <= 0) break
              out.write(buf, 0, n)
            }
            var data = out.toByteArray()
            if (ext in ooxmlExts && (lower.endsWith(".xml") || lower.endsWith(".rels"))) {
              val text = decodeStrictUtf8(data)
              if (text != null) {
                data = normalizeOoxmlXml(normPath, text).toByteArray(Charsets.UTF_8)
              }
            }
            entries[normPath] = data
          }
        }
      }
      if (entries.isEmpty()) {
        throw IllegalStateException("Invalid or empty document container")
      }
      if (ext == "epub" && !properties) {
        val keepIdentifier = entries.containsKey("META-INF/encryption.xml")
        for (entry in entries.entries) {
          val lower = entry.key.lowercase()
          val opf = lower.endsWith(".opf")
          if (!opf && !lower.endsWith(".ncx")) continue
          val text = decodeStrictUtf8(entry.value) ?: continue
          val normalized = if (opf) normalizeEpubOpf(text, keepIdentifier) else normalizeEpubNcx(text)
          entry.setValue(normalized.toByteArray(Charsets.UTF_8))
        }
      }
      val md = MessageDigest.getInstance("SHA-256")
      val prefix = when {
        ext in ooxmlExts -> "doc:ooxml:$ext:v1\\u0000"
        ext in odfExts -> "doc:odf:$ext:v1\\u0000"
        else -> "doc:epub:v1\\u0000"
      }
      md.update(prefix.toByteArray(Charsets.UTF_8))
      val countBuf = ByteBuffer.allocate(8)
      val countLong = entries.size.toLong()
      for (shift in 0 until 64 step 8) {
        countBuf.put(((countLong ushr shift) and 0xFFL).toByte())
      }
      md.update(countBuf.array())
      for ((entryPath, data) in entries) {
        updateLengthPrefixed(md, entryPath.toByteArray(Charsets.UTF_8))
        updateLengthPrefixed(md, data)
      }
      return updateDigestHex(md)
    }

    val raw = readAllBytes(docUri)
    val md = MessageDigest.getInstance("SHA-256")
    md.update("doc:raw:$ext:v1\\u0000".toByteArray(Charsets.UTF_8))
    md.update(raw)
    return updateDigestHex(md)
  }

  /** Filled-in document properties; null for formats that only match when these are equal. */
  private fun documentDetails(docUri: Uri, name: String): JSONArray? {
    val ext = fileExtension(name)
    val ooxml = ext in setOf("docx", "xlsx", "pptx")
    val epub = ext == "epub"
    if (!ooxml && !epub && ext !in setOf("odt", "ods", "odp")) return null
    val part = if (ooxml) "docprops/core.xml" else if (epub) ".opf" else "meta.xml"
    val fields = if (ooxml) {
      listOf(
        "Title" to "dc:title", "Author" to "dc:creator", "Subject" to "dc:subject",
        "Keywords" to "cp:keywords", "Description" to "dc:description", "Category" to "cp:category"
      )
    } else if (epub) {
      listOf(
        "Title" to "dc:title", "Author" to "dc:creator", "Subject" to "dc:subject",
        "Description" to "dc:description", "Publisher" to "dc:publisher", "Date" to "dc:date"
      )
    } else {
      listOf(
        "Title" to "dc:title", "Author" to "(?:dc:creator|meta:initial-creator)",
        "Subject" to "dc:subject", "Keywords" to "meta:keyword", "Description" to "dc:description"
      )
    }
    var xml = ""
    contentResolver.openInputStream(docUri)?.use { input ->
      ZipInputStream(input).use { zip ->
        while (true) {
          val entry = zip.nextEntry ?: break
          val lower = entry.name.replace('\\\\', '/').trimStart('/').lowercase()
          if (lower == part || (epub && lower.endsWith(part))) {
            xml = String(zip.readBytes(), Charsets.UTF_8)
            break
          }
        }
      }
    }
    val out = JSONArray()
    for ((label, tag) in fields) {
      if (Regex("<" + tag + "(?:\\\\s[^>]*)?>\\\\s*[^<\\\\s]").containsMatchIn(xml)) out.put(label)
    }
    return out
  }

  private fun bucketValid(items: List<Boolean>, compareMode: Boolean): Boolean {
    if (items.size < 2) return false
    if (!compareMode) return true
    return items.any { it } && items.any { !it }
  }

  private val overlapMessage = "Choose separate folders without nested or duplicate paths"

  /** Identifies a document independently of the picked tree (Downloads exposes raw file paths). */
  private fun documentKey(treeUri: Uri, docId: String): String {
    val rawPrefix = "raw:/storage/emulated/0"
    if (docId.startsWith(rawPrefix)) {
      return "com.android.externalstorage.documents|primary:" + docId.removePrefix(rawPrefix).trim('/')
    }
    return "\${treeUri.authority}|\${docId.trimEnd('/')}"
  }

  private fun keysOverlap(a: String, b: String): Boolean {
    fun contains(parent: String, child: String): Boolean =
      child == parent || child.startsWith(if (parent.endsWith(":")) parent else "$parent/")
    return contains(a, b) || contains(b, a)
  }

  /** Trashed files must never be offered as the copy to keep. */
  private fun isSystemTrashName(name: String): Boolean {
    val lower = name.lowercase()
    return lower == ".trash" || lower == ".trashes" || lower.startsWith(".trash-") ||
      lower.startsWith(".trashed-") || lower == "\\$recycle.bin" || lower == "system volume information"
  }

  private fun runSafScan(rootsJson: String, optionsJson: String) {
    Thread {
      try {
        cancelFlag.set(false)
        setProgress("Finding files", 0, 0)

        val rootsArr = JSONArray(rootsJson)
        val opts = JSONObject(optionsJson)
        val includeSubfolders = opts.optBoolean("include_subfolders", true)
        val includeHidden = opts.optBoolean("include_hidden", false)
        val minSize = opts.optLong("min_size", 0L).coerceAtLeast(0L)
        val scanMode = opts.optString("mode", "fast")
        val useCanonicalDoc = canonicalMode == "document" && scanMode == "standard"
        val extArr = opts.optJSONArray("extensions") ?: JSONArray()
        val allowedExt = HashSet<String>()
        for (i in 0 until extArr.length()) {
          val e = extArr.optString(i, "").lowercase()
          if (e.isNotEmpty()) allowedExt.add(e)
        }
        val exclArr = opts.optJSONArray("excluded_extensions") ?: JSONArray()
        val excludedExt = HashSet<String>()
        for (i in 0 until exclArr.length()) {
          val e = exclArr.optString(i, "").lowercase()
          if (e.isNotEmpty()) excludedExt.add(e)
        }
        val allowAll = allowedExt.isEmpty()
        val compareArr = opts.optJSONArray("compare") ?: JSONArray()
        val compare = HashSet<String>()
        for (i in 0 until compareArr.length()) compare.add(compareArr.optString(i, ""))

        val rootUris = ArrayList<String>()
        var compareMode = false
        for (i in 0 until rootsArr.length()) {
          val r = rootsArr.getJSONObject(i)
          rootUris.add(r.getString("path"))
          if (r.optBoolean("protected", false)) compareMode = true
        }

        // The same file reached through two roots would look like a duplicate of itself, and
        // removing that "copy" would delete the only original.
        val rootKeys = rootUris.map { raw ->
          val uri = Uri.parse(raw)
          documentKey(uri, DocumentsContract.getTreeDocumentId(uri))
        }
        for (i in rootKeys.indices) {
          for (j in 0 until i) {
            if (keysOverlap(rootKeys[i], rootKeys[j])) throw IllegalStateException(overlapMessage)
          }
        }
        // Providers with opaque ids cannot be compared by path; catch those while walking.
        val seenDocuments = HashSet<String>(rootKeys)

        val errors = JSONArray()
        val discovered = ArrayList<DiscoveredSafItem>()
        val projection = arrayOf(
          DocumentsContract.Document.COLUMN_DOCUMENT_ID,
          DocumentsContract.Document.COLUMN_DISPLAY_NAME,
          DocumentsContract.Document.COLUMN_MIME_TYPE,
          DocumentsContract.Document.COLUMN_SIZE,
          DocumentsContract.Document.COLUMN_LAST_MODIFIED
        )

        fun walkDir(
          treeUri: Uri,
          dirDocId: String,
          relPrefix: String,
          ancestors: List<String>,
          rank: Int,
          isProtected: Boolean
        ) {
          val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, dirDocId)
          try {
            contentResolver.query(childrenUri, projection, null, null, null)?.use { cursor ->
              while (cursor.moveToNext()) {
                if (cancelFlag.get()) throw IllegalStateException("Scan cancelled")
                val childDocId = cursor.getString(0) ?: continue
                val name = cursor.getString(1) ?: continue
                val mime = cursor.getString(2) ?: ""
                val size = if (cursor.isNull(3)) 0L else cursor.getLong(3)
                val lastMod = if (cursor.isNull(4)) 0L else cursor.getLong(4)

                if (isSystemTrashName(name)) continue
                if (!includeHidden && name.startsWith(".")) continue
                if (!seenDocuments.add(documentKey(treeUri, childDocId))) {
                  throw IllegalStateException(overlapMessage)
                }
                val relPath = if (relPrefix.isEmpty()) name else "$relPrefix/$name"
                if (mime == DocumentsContract.Document.MIME_TYPE_DIR) {
                  if (includeSubfolders) {
                    walkDir(treeUri, childDocId, relPath, ancestors + childDocId, rank, isProtected)
                  }
                  continue
                }
                val ext = fileExtension(name)
                if (!allowAll) {
                  if (ext.isEmpty() || !allowedExt.contains(ext)) continue
                } else if (excludedExt.isNotEmpty() && ext.isNotEmpty() && excludedExt.contains(ext)) {
                  continue
                }
                if (size <= 0L || size < minSize) continue
                val docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, childDocId)
                discovered.add(
                  DiscoveredSafItem(
                    docUri = docUri,
                    treeUri = treeUri,
                    docId = childDocId,
                    parentDocIds = ancestors,
                    name = name,
                    displayPath = relPath,
                    rank = rank,
                    isProtected = isProtected,
                    size = size,
                    lastModified = lastMod
                  )
                )
                progDone.set(discovered.size)
              }
            }
          } catch (e: IllegalStateException) {
            if (e.message == "Scan cancelled" || e.message == overlapMessage) throw e
            errors.put("$relPrefix — \${e.message ?: "Cannot read folder"}")
          } catch (e: Exception) {
            errors.put("$relPrefix — \${e.message ?: "Cannot read folder"}")
          }
        }

        for (rank in 0 until rootsArr.length()) {
          val r = rootsArr.getJSONObject(rank)
          val treeUri = Uri.parse(r.getString("path"))
          val isProt = r.optBoolean("protected", false)
          val rootDocId = DocumentsContract.getTreeDocumentId(treeUri)
          val label = r.optString("label").ifEmpty { describeSafTreeUri(treeUri) }
          walkDir(treeUri, rootDocId, label, emptyList(), rank, isProt)
        }

        // Stage 2: Exact-file mode uses size bucket -> 4 KiB head/tail quick sample (> 8 KiB).
        val hashCandidates = ArrayList<DiscoveredSafItem>()
        if (useCanonicalDoc) {
          hashCandidates.addAll(discovered)
        } else {
          val bySize = HashMap<Long, ArrayList<DiscoveredSafItem>>()
          for (item in discovered) {
            bySize.getOrPut(item.size) { ArrayList() }.add(item)
          }
          val sizeSurvivors = ArrayList<DiscoveredSafItem>()
          for (bucket in bySize.values) {
            if (bucketValid(bucket.map { it.isProtected }, compareMode)) {
              sizeSurvivors.addAll(bucket)
            }
          }

          val smallItems = sizeSurvivors.filter { it.size <= 8192L }
          val largeItems = sizeSurvivors.filter { it.size > 8192L }
          hashCandidates.addAll(smallItems)

          if (largeItems.isNotEmpty()) {
            setProgress("Sampling candidates", 0, largeItems.size)
            val byQuick = HashMap<String, ArrayList<DiscoveredSafItem>>()
            for ((idx, item) in largeItems.withIndex()) {
              if (cancelFlag.get()) throw IllegalStateException("Scan cancelled")
              try {
                val key = "\${item.size}:\${quickSampleHash(item.docUri, item.size)}"
                byQuick.getOrPut(key) { ArrayList() }.add(item)
              } catch (e: Exception) {
                errors.put("\${item.displayPath} — \${e.message ?: "Read failed"}")
              }
              progDone.set(idx + 1)
            }
            for (bucket in byQuick.values) {
              if (bucketValid(bucket.map { it.isProtected }, compareMode)) {
                hashCandidates.addAll(bucket)
              }
            }
          }
        }

        // Stage 3: Full streaming SHA-256 (exact-file) or canonical document fingerprint (Standard)
        setProgress(if (useCanonicalDoc) "Analyzing documents" else "Hashing files", 0, hashCandidates.size)
        val byHash = HashMap<String, ArrayList<SafEntry>>()
        for ((idx, item) in hashCandidates.withIndex()) {
          if (cancelFlag.get()) throw IllegalStateException("Scan cancelled")
          try {
            val hashHex = if (useCanonicalDoc) {
              canonicalDocumentHash(item.docUri, item.name, compare)
            } else {
              val (rawHash, readSize) = streamSha256(item.docUri)
              if (readSize != item.size) {
                errors.put("\${item.displayPath} — File changed during scan")
                progDone.set(idx + 1)
                continue
              }
              rawHash
            }
            val id = nextId.getAndIncrement()
            val entry = SafEntry(
              id = id,
              docUri = item.docUri,
              treeUri = item.treeUri,
              docId = item.docId,
              parentDocIds = item.parentDocIds,
              name = item.name,
              displayPath = item.displayPath,
              rank = item.rank,
              isProtected = item.isProtected,
              size = item.size,
              lastModified = item.lastModified,
              sha256 = hashHex
            )
            byHash.getOrPut(hashHex) { ArrayList() }.add(entry)
          } catch (e: IllegalStateException) {
            if (e.message == "Scan cancelled") throw e
            errors.put("\${item.displayPath} — \${e.message ?: "Hash failed"}")
          } catch (e: Exception) {
            errors.put("\${item.displayPath} — \${e.message ?: "Hash failed"}")
          }
          progDone.set(idx + 1)
        }

        val groups = ArrayList<List<SafEntry>>()
        val groupsJson = JSONArray()
        for (bucket in byHash.values) {
          if (!bucketValid(bucket.map { it.isProtected }, compareMode)) continue
          groups.add(bucket)
          val gArr = JSONArray()
          for (e in bucket) {
            if (cancelFlag.get()) throw IllegalStateException("Scan cancelled")
            val details = if (useCanonicalDoc) {
              try { documentDetails(e.docUri, e.name) } catch (_: Exception) { null }
            } else {
              null
            }
            gArr.put(
              JSONObject()
                .put("id", e.id)
                .put("path", e.displayPath)
                .put("name", e.name)
                .put("rank", e.rank)
                .put("protected", e.isProtected)
                .put("size", e.size)
                .put("modified", e.lastModified)
                .put("created", e.lastModified)
                .put("width", 0)
                .put("height", 0)
                .put("frames", 1)
                .putOpt("details", details)
            )
          }
          groupsJson.put(gArr)
        }
        // Published only now, so a failed or cancelled scan leaves the previous results usable.
        sessionRootTreeUris = rootUris
        sessionExactFile = !useCanonicalDoc
        sessionCompare = compare
        sessionCompareMode = compareMode
        sessionGroups = groups

        val report = JSONObject()
          .put("count", discovered.size)
          .put("errors", errors)
          .put("groups", groupsJson)
        val payload = JSONObject()
          .put("ok", true)
          .put("report", report)
          .toString()
        dispatchCustomEvent("android-saf-scan-done", payload)
      } catch (e: Exception) {
        val payload = JSONObject()
          .put("ok", false)
          .put("error", e.message ?: "Scan failed")
          .toString()
        dispatchCustomEvent("android-saf-scan-done", payload)
      }
    }.start()
  }

  private fun queryDocMeta(docUri: Uri): Pair<Long, Long>? {
    val proj = arrayOf(
      DocumentsContract.Document.COLUMN_SIZE,
      DocumentsContract.Document.COLUMN_LAST_MODIFIED
    )
    return try {
      contentResolver.query(docUri, proj, null, null, null)?.use { c ->
        if (!c.moveToFirst()) return null
        val size = if (c.isNull(0)) -1L else c.getLong(0)
        val mod = if (c.isNull(1)) 0L else c.getLong(1)
        Pair(size, mod)
      }
    } catch (_: Exception) {
      null
    }
  }

  private fun childExistsInTree(treeUri: Uri, parentDocId: String, name: String): Boolean {
    val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId)
    val proj = arrayOf(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
    return try {
      contentResolver.query(childrenUri, proj, null, null, null)?.use { c ->
        while (c.moveToNext()) {
          if (c.getString(0) == name) return true
        }
        false
      } ?: false
    } catch (_: Exception) {
      false
    }
  }

  private fun findAvailableSafName(treeUri: Uri, parentDocId: String, desired: String): String {
    if (!childExistsInTree(treeUri, parentDocId, desired)) return desired
    val dot = desired.lastIndexOf('.')
    val stem = if (dot > 0 && dot < desired.length - 1) desired.substring(0, dot) else desired
    val ext = if (dot > 0 && dot < desired.length - 1) desired.substring(dot) else ""
    for (i in 1 until 10000) {
      val candidate = "$stem ($i)$ext"
      if (!childExistsInTree(treeUri, parentDocId, candidate)) return candidate
    }
    throw IllegalStateException("Too many filename collisions in destination folder")
  }

  private fun isDirDocEmpty(treeUri: Uri, dirDocId: String): Boolean {
    val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, dirDocId)
    val proj = arrayOf(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
    return try {
      contentResolver.query(childrenUri, proj, null, null, null)?.use { c -> !c.moveToFirst() } ?: false
    } catch (_: Exception) {
      false
    }
  }

  private fun runSafCleanupBg(
    idsJson: String,
    actionKind: String,
    destTreeUriStr: String,
    pruneEmpty: Boolean
  ) {
    Thread {
      try {
        cancelFlag.set(false)
        val idsArr = JSONArray(idsJson)
        val selected = HashSet<Int>()
        for (i in 0 until idsArr.length()) selected.add(idsArr.getInt(i))

        val destTreeUri = if (actionKind == "folder") Uri.parse(destTreeUriStr) else null
        val destDocId = if (destTreeUri != null) {
          val destId = DocumentsContract.getTreeDocumentId(destTreeUri)
          val destKey = documentKey(destTreeUri, destId)
          val overlaps = sessionRootTreeUris.any { raw ->
            val uri = Uri.parse(raw)
            keysOverlap(destKey, documentKey(uri, DocumentsContract.getTreeDocumentId(uri)))
          }
          if (overlaps) {
            throw IllegalStateException("Choose a folder separate from all scan folders")
          }
          destId
        } else null

        val plan = ArrayList<Pair<SafEntry, SafEntry>>()
        for (group in sessionGroups) {
          val victims = group.filter { selected.contains(it.id) }
          if (victims.isEmpty()) continue
          if (victims.any { it.isProtected }) {
            throw IllegalStateException("Protected reference files cannot be removed")
          }
          val keeper = group.firstOrNull { it.isProtected }
            ?: group.firstOrNull { !selected.contains(it.id) }
            ?: throw IllegalStateException("Keep at least one copy in every group")
          for (v in victims) plan.add(Pair(v, keeper))
        }

        setProgress("Removing duplicates", 0, plan.size)
        val errors = JSONArray()
        val removed = LinkedHashSet<Int>()

        for ((idx, pair) in plan.withIndex()) {
          if (cancelFlag.get()) {
            errors.put("Stopped by user")
            break
          }
          val (victim, keeper) = pair
          try {
            if (documentKey(victim.treeUri, victim.docId) == documentKey(keeper.treeUri, keeper.docId)) {
              throw IllegalStateException("Both entries are the same file")
            }
            val kMeta = queryDocMeta(keeper.docUri) ?: throw IllegalStateException("Keep copy missing")
            val vMeta = queryDocMeta(victim.docUri) ?: throw IllegalStateException("File missing")
            if (kMeta.first != keeper.size || vMeta.first != victim.size) {
              throw IllegalStateException("File changed since scan")
            }
            val exactMode = sessionExactFile
            val kHash = if (exactMode) streamSha256(keeper.docUri).first else canonicalDocumentHash(keeper.docUri, keeper.name, sessionCompare)
            val vHash = if (exactMode) streamSha256(victim.docUri).first else canonicalDocumentHash(victim.docUri, victim.name, sessionCompare)
            if (kHash != keeper.sha256 || vHash != victim.sha256 || kHash != vHash) {
              throw IllegalStateException("File content changed since scan")
            }
            val expectedRawHash = if (exactMode) victim.sha256 else streamSha256(victim.docUri).first

            if (actionKind == "folder" && destTreeUri != null && destDocId != null) {
              val parentUri = DocumentsContract.buildDocumentUriUsingTree(destTreeUri, destDocId)
              val ext = fileExtension(victim.name)
              val mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext)
                ?: "application/octet-stream"
              val targetName = findAvailableSafName(destTreeUri, destDocId, victim.name)
              val createdUri = DocumentsContract.createDocument(
                contentResolver,
                parentUri,
                mime,
                targetName
              ) ?: throw IllegalStateException("Could not create destination file")
              try {
                val input = contentResolver.openInputStream(victim.docUri)
                  ?: throw IllegalStateException("Cannot read source file")
                val output = contentResolver.openOutputStream(createdUri)
                  ?: throw IllegalStateException("Cannot write destination file")
                var copied = 0L
                val buf = ByteArray(64 * 1024)
                input.use { src ->
                  output.use { dst ->
                    while (true) {
                      val n = src.read(buf)
                      if (n <= 0) break
                      dst.write(buf, 0, n)
                      copied += n
                    }
                    dst.flush()
                  }
                }
                if (copied != victim.size) {
                  throw IllegalStateException("Incomplete copy to destination")
                }
                val (dstHash, dstLen) = streamSha256(createdUri)
                if (dstLen != victim.size || dstHash != expectedRawHash) {
                  throw IllegalStateException("Copied file verification failed")
                }
              } catch (e: Exception) {
                try { DocumentsContract.deleteDocument(contentResolver, createdUri) } catch (_: Exception) {}
                throw e
              }
              if (!DocumentsContract.deleteDocument(contentResolver, victim.docUri)) {
                throw IllegalStateException("Copied, but could not remove original file")
              }
            } else {
              if (!DocumentsContract.deleteDocument(contentResolver, victim.docUri)) {
                throw IllegalStateException("Could not delete file")
              }
            }

            removed.add(victim.id)

            if (pruneEmpty) {
              for (parentDocId in victim.parentDocIds.asReversed()) {
                if (!isDirDocEmpty(victim.treeUri, parentDocId)) break
                val dirUri = DocumentsContract.buildDocumentUriUsingTree(victim.treeUri, parentDocId)
                if (!DocumentsContract.deleteDocument(contentResolver, dirUri)) break
              }
            }
          } catch (e: Exception) {
            errors.put("\${victim.displayPath} — \${e.message ?: "Operation failed"}")
          }
          progDone.set(idx + 1)
        }

        sessionGroups = sessionGroups
          .map { group -> group.filter { !removed.contains(it.id) } }
          .filter { group -> bucketValid(group.map { it.isProtected }, sessionCompareMode) }
        val report = JSONObject()
          .put("count", removed.size)
          .put("removed", JSONArray(removed.toList()))
          .put("errors", errors)
          .put("groups", JSONArray())
        dispatchCustomEvent(
          "android-saf-cleanup-done",
          JSONObject().put("ok", true).put("report", report).toString()
        )
      } catch (e: Exception) {
        dispatchCustomEvent(
          "android-saf-cleanup-done",
          JSONObject().put("ok", false).put("error", e.message ?: "Cleanup failed").toString()
        )
      }
    }.start()
  }

  private fun copyTextToClipboard(text: String): Boolean {
    return try {
      val manager = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return false
      manager.setPrimaryClip(ClipData.newPlainText("${appName}", text))
      true
    } catch (_: Exception) {
      false
    }
  }

  private fun openExternalUrl(url: String): Boolean {
    if (!url.startsWith("https://github.com/${repoSlug}")) return false
    return try {
      val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      startActivity(intent)
      true
    } catch (_: Exception) {
      false
    }
  }

  private fun canInstallUpdates(): Boolean {
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      packageManager.canRequestPackageInstalls()
    } else true
  }

  private fun openInstallPermissionSettings() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      try {
        val intent = Intent(
          Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
          Uri.parse("package:$packageName")
        ).apply { addFlags(Intent.FLAG_ACTIVITY_NEW_TASK) }
        startActivity(intent)
      } catch (_: Exception) {
      }
    }
  }

  private fun isFamilyAppInstalled(pkg: String): Boolean {
    if (pkg !in familyPackages) return false
    return try {
      packageManager.getLaunchIntentForPackage(pkg) != null
    } catch (_: Exception) {
      false
    }
  }

  private fun launchFamilyApp(pkg: String): Boolean {
    if (pkg !in familyPackages) return false
    return try {
      val intent = packageManager.getLaunchIntentForPackage(pkg) ?: return false
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      startActivity(intent)
      true
    } catch (_: Exception) {
      false
    }
  }

  private fun notifyInstallPermissionState() {
    val payload = JSONObject().put("allowed", canInstallUpdates()).toString()
    dispatchCustomEvent("android-install-permission-changed", payload)
  }

  private fun deleteUpdateFile(filePath: String) {
    try {
      val updatesDir = File(cacheDir, "updates").canonicalFile
      val target = File(filePath).canonicalFile
      if (target.parentFile == updatesDir) {
        if (target.isFile) target.delete()
        val sums = File(updatesDir, "\${target.name}.SHA256SUMS.txt")
        val sig = File(updatesDir, "\${target.name}.SHA256SUMS.txt.sig")
        if (sums.isFile) sums.delete()
        if (sig.isFile) sig.delete()
      }
    } catch (_: Exception) {
    }
  }

  private fun emitUpdateProgress(phase: String, done: Long, total: Long) {
    val payload = JSONObject()
      .put("phase", phase)
      .put("done", done)
      .put("total", total)
      .toString()
    dispatchCustomEvent("android-update-progress", payload)
  }

  private fun emitUpdateDownloaded(
    ok: Boolean,
    slug: String,
    tag: String,
    assetName: String,
    filePath: String,
    sumsText: String,
    sigB64: String,
    error: String
  ) {
    val payload = JSONObject()
      .put("ok", ok)
      .put("slug", slug)
      .put("tag", tag)
      .put("assetName", assetName)
      .put("filePath", filePath)
      .put("sumsText", sumsText)
      .put("sigB64", sigB64)
      .put("error", error)
      .toString()
    dispatchCustomEvent("android-update-downloaded", payload)
  }

  private fun openHttpConnection(urlStr: String): HttpURLConnection {
    var currentUrl = urlStr
    for (i in 0 until 6) {
      val conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
        instanceFollowRedirects = true
        connectTimeout = 15000
        readTimeout = 60000
        setRequestProperty("User-Agent", "${slug}-updater")
      }
      val code = conn.responseCode
      if (code in listOf(301, 302, 303, 307, 308)) {
        val loc = conn.getHeaderField("Location")
        conn.disconnect()
        if (loc.isNullOrBlank()) throw IllegalStateException("Redirect missing Location header")
        currentUrl = loc
        continue
      }
      return conn
    }
    throw IllegalStateException("Too many redirects while downloading update")
  }

  private fun fetchText(urlStr: String): String {
    val conn = openHttpConnection(urlStr)
    try {
      if (conn.responseCode !in 200..299) {
        throw IllegalStateException("HTTP \${conn.responseCode} fetching update metadata")
      }
      return conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
    } finally {
      conn.disconnect()
    }
  }

  private fun startAndroidReleaseDownload(targetSlug: String, tag: String, assetName: String) {
    Thread {
      var partFile: File? = null
      try {
        val targetRepo = familyRepos[targetSlug]
        if (targetRepo == null) {
          emitUpdateDownloaded(false, targetSlug, tag, assetName, "", "", "", "Unknown app package")
          return@Thread
        }
        val validTag = Regex("^v[0-9]+\\\\.[0-9]+\\\\.[0-9]+([.-][0-9A-Za-z.]+)?$").matches(tag)
        val validAsset = Regex("^\${Regex.escape(targetSlug)}-v[0-9A-Za-z.-]+-android-(arm64|x64)\\\\.apk$").matches(assetName)
        if (!validTag || !validAsset) {
          emitUpdateDownloaded(false, targetSlug, tag, assetName, "", "", "", "Invalid update target")
          return@Thread
        }
        emitUpdateProgress("Preparing download", 0L, 0L)
        val base = "https://github.com/\$targetRepo/releases/download/\$tag"
        val sumsText = fetchText("\$base/SHA256SUMS.txt")
        val sigB64 = fetchText("\$base/SHA256SUMS.txt.sig").trim()

        val updatesDir = File(cacheDir, "updates")
        if (!updatesDir.exists()) updatesDir.mkdirs()
        val prefix = "\$targetSlug-"
        updatesDir.listFiles()?.forEach { f ->
          if (
            f.isFile &&
            f.name.startsWith(prefix) &&
            (f.name.endsWith(".apk") ||
              f.name.endsWith(".apk.part") ||
              f.name.endsWith(".SHA256SUMS.txt") ||
              f.name.endsWith(".SHA256SUMS.txt.sig"))
          ) {
            f.delete()
          }
        }
        val outFile = File(updatesDir, assetName)
        val tempFile = File(updatesDir, "\$assetName.part")
        partFile = tempFile

        val conn = openHttpConnection("\$base/\$assetName")
        try {
          if (conn.responseCode !in 200..299) {
            emitUpdateDownloaded(false, targetSlug, tag, assetName, "", "", "", "HTTP \${conn.responseCode} downloading APK")
            return@Thread
          }
          val total = conn.contentLengthLong.coerceAtLeast(0L)
          var done = 0L
          var lastEmit = 0L
          emitUpdateProgress("Downloading APK", 0L, total)
          val buffer = ByteArray(64 * 1024)
          conn.inputStream.use { input ->
            FileOutputStream(tempFile).use { output ->
              while (true) {
                val n = input.read(buffer)
                if (n <= 0) break
                output.write(buffer, 0, n)
                done += n
                val now = System.currentTimeMillis()
                if (now - lastEmit >= 120L || (total > 0L && done >= total)) {
                  lastEmit = now
                  emitUpdateProgress("Downloading APK", done, total)
                }
              }
              output.flush()
            }
          }
        } finally {
          conn.disconnect()
        }

        if (outFile.exists()) outFile.delete()
        if (!tempFile.renameTo(outFile)) {
          tempFile.copyTo(outFile, overwrite = true)
          tempFile.delete()
        }
        partFile = null

        File(updatesDir, "\$assetName.SHA256SUMS.txt").writeText(sumsText, Charsets.UTF_8)
        File(updatesDir, "\$assetName.SHA256SUMS.txt.sig").writeText(sigB64, Charsets.UTF_8)

        emitUpdateProgress("Verifying signature", 0L, 0L)
        emitUpdateDownloaded(true, targetSlug, tag, assetName, outFile.absolutePath, sumsText, sigB64, "")
      } catch (e: Exception) {
        partFile?.let { if (it.exists()) it.delete() }
        emitUpdateDownloaded(false, targetSlug, tag, assetName, "", "", "", e.message ?: "Download failed")
      }
    }.start()
  }

  private fun getPendingUpdateApksJson(): String {
    val result = JSONArray()
    try {
      val updatesDir = File(cacheDir, "updates")
      if (!updatesDir.isDirectory) return result.toString()
      val pattern = Regex("^(duplicate-[a-z]+-cleaner)-(v[0-9A-Za-z.-]+)-android-(arm64|x64)\\\\.apk$")
      updatesDir.listFiles()?.forEach { apk ->
        if (!apk.isFile || !apk.name.endsWith(".apk")) return@forEach
        val match = pattern.matchEntire(apk.name) ?: return@forEach
        val appSlug = match.groupValues[1]
        val appTag = match.groupValues[2]
        if (appSlug !in familyRepos) return@forEach
        val sumsFile = File(updatesDir, "\${apk.name}.SHA256SUMS.txt")
        val sigFile = File(updatesDir, "\${apk.name}.SHA256SUMS.txt.sig")
        if (!sumsFile.isFile || !sigFile.isFile) return@forEach
        val sumsText = sumsFile.readText(Charsets.UTF_8)
        val sigB64 = sigFile.readText(Charsets.UTF_8).trim()
        if (sumsText.isBlank() || sigB64.isBlank()) return@forEach
        result.put(
          JSONObject()
            .put("slug", appSlug)
            .put("tag", appTag)
            .put("assetName", apk.name)
            .put("filePath", apk.absolutePath)
            .put("sumsText", sumsText)
            .put("sigB64", sigB64)
        )
      }
    } catch (_: Exception) {
    }
    return result.toString()
  }

  private fun installAndroidApk(filePath: String): String {
    if (!canInstallUpdates()) return "needs_permission"
    return try {
      val updatesDir = File(cacheDir, "updates").canonicalFile
      val target = File(filePath).canonicalFile
      if (target.parentFile != updatesDir || !target.isFile) {
        return "error:Update file unavailable"
      }
      val authority = ${fileProviderAuthorityExpr}
      val apkUri = FileProvider.getUriForFile(this, authority, target)
      val intent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(apkUri, "application/vnd.android.package-archive")
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
      }
      startActivity(intent)
      "started"
    } catch (e: Exception) {
      "error:\${e.message ?: "Could not launch APK installer"}"
    }
  }

  private fun applySystemBarStyle(surfaceHex: String, isDark: Boolean) {
    try {
      val color = Color.parseColor(surfaceHex)
      window.decorView.setBackgroundColor(color)
      findViewById<View>(android.R.id.content)?.setBackgroundColor(color)
    } catch (_: IllegalArgumentException) {
    }
    val controller = WindowCompat.getInsetsController(window, window.decorView)
    controller.isAppearanceLightStatusBars = !isDark
    controller.isAppearanceLightNavigationBars = !isDark
  }

  inner class SystemBarsBridge {
    @JavascriptInterface
    fun setTheme(surfaceHex: String, isDark: Boolean) {
      runOnUiThread { applySystemBarStyle(surfaceHex, isDark) }
    }

    @JavascriptInterface
    fun apiLevel(): Int = Build.VERSION.SDK_INT

    @JavascriptInterface
    fun supportsTrash(): Boolean = false

    @JavascriptInterface
    fun copyText(text: String): Boolean = copyTextToClipboard(text)

    @JavascriptInterface
    fun openUrl(url: String): Boolean = openExternalUrl(url)

    @JavascriptInterface
    fun pickSafFolder() {
      runOnUiThread { launchSafFolderPicker() }
    }

    @JavascriptInterface
    fun startSafScan(rootsJson: String, optionsJson: String) {
      runSafScan(rootsJson, optionsJson)
    }

    @JavascriptInterface
    fun getSafProgress(): String {
      return JSONObject()
        .put("phase", progPhase.get())
        .put("done", progDone.get())
        .put("total", progTotal.get())
        .toString()
    }

    @JavascriptInterface
    fun cancelSafOperation() {
      cancelFlag.set(true)
    }

    @JavascriptInterface
    fun runSafCleanup(idsJson: String, actionKind: String, destTreeUri: String, pruneEmpty: Boolean) {
      runSafCleanupBg(idsJson, actionKind, destTreeUri, pruneEmpty)
    }

    @JavascriptInterface
    fun canInstallUpdates(): Boolean = this@MainActivity.canInstallUpdates()

    @JavascriptInterface
    fun openInstallPermissionSettings() {
      runOnUiThread { this@MainActivity.openInstallPermissionSettings() }
    }

    @JavascriptInterface
    fun isAppInstalled(packageName: String): Boolean = isFamilyAppInstalled(packageName)

    @JavascriptInterface
    fun launchApp(packageName: String): Boolean = launchFamilyApp(packageName)

    @JavascriptInterface
    fun downloadUpdate(tag: String, assetName: String) {
      startAndroidReleaseDownload("${slug}", tag, assetName)
    }

    @JavascriptInterface
    fun downloadReleaseApk(targetSlug: String, tag: String, assetName: String) {
      startAndroidReleaseDownload(targetSlug, tag, assetName)
    }

    @JavascriptInterface
    fun getPendingUpdateApks(): String = getPendingUpdateApksJson()

    @JavascriptInterface
    fun installUpdateApk(filePath: String): String = installAndroidApk(filePath)

    @JavascriptInterface
    fun deleteUpdateFile(filePath: String) {
      this@MainActivity.deleteUpdateFile(filePath)
    }
  }
}
`;

  fs.writeFileSync(mainActivityPath, mainActivityKt, "utf8");
  console.log(`Updated ${mainActivityPath} with SAF-only scanner, cleaner, and updater bridge.`);

  copyAdaptiveIcons(resRoot, iconSrcRoot);
}
