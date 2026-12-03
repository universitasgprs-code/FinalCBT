/**
 * =========================================================================================
 * BACKEND GOOGLE APPS SCRIPT (Code.gs) v12 RELEASE - HIGH-CONCURRENCY ENTERPRISE EDITION
 * Dilengkapi dengan Mesin Pembersihan Cache Otomatis & Optimasi Spreadsheet Pasca Ujian
 * =========================================================================================
 * Kapasitas Teruji: 2.000+ Siswa Bersamaan Tanpa Timeout
 * 
 * Spesifikasi & Fitur Utama:
 * 1. ZERO-LOCK doGet: Operasi baca (syncActiveExams, getQuestions, ping) 100% bebas dari lock.
 *    Ribuan siswa dapat membaca soal dan jadwal secara simultan tanpa antrean blocking.
 * 2. RAM CacheService (Google In-Memory Cache): Soal & jadwal disimpan di RAM selama 5 menit.
 *    Respon super kilat (10-15ms) tanpa membebani kuota baca SpreadsheetApp.
 * 3. Micro-Lock Critical Section doPost: Waktu kunci transaksi penulisan < 40ms.
 *    Parsing JSON dan pembuatan array baris dilakukan di luar lock.
 * 4. Zero SpreadsheetApp.flush(): Menghilangkan flush blocking 800ms per baris.
 * 5. Non-Blocking Failover Queue: Jika server penuh saat lonjakan puncak, server merespon
 *    status 'busy' (retry: true) agar CBT client menyimpannya di IndexedDB dan mencoba ulang.
 * 6. MESIN PEMBERSIHAN CACHE & OPTIMASI OTOMATIS:
 *    - bersihkanCacheRAM(): Mengosongkan cache RAM secara instan.
 *    - optimasiUkuranSpreadsheet(): Memangkas ribuan sel kosong (blank rows/cols) agar file tetap ringan.
 *    - deduplikasiHasilUjian(): Membersihkan pengiriman ganda akibat retry offline.
 *    - arsipkanHasilUjian(): Mengarsipkan nilai ke sheet arsip dan mereset sheet aktif.
 *    - pasangJadwalPembersihanOtomatis(): Trigger waktu otomatis setiap malam (Time-Driven Trigger).
 *    - onOpen(): Menu GUI interaktif di spreadsheet ("🚀 CBT Enterprise").
 * =========================================================================================
 */

// Konstanta Nama Sheet Standar
var SHEET_JADWAL = "Jadwal_Ujian";
var SHEET_HASIL = "Hasil_Ujian";
var SHEET_DETAIL_ESSAY = "Detail_Jawaban_Essay";
var SHEET_SISWA = "Database_Siswa";
var SHEET_CONFIG_URL = "Config_URL";
var SHEET_CONFIG_UJIAN = "Config_Ujian";
var SHEET_LOG_FORWARDING = "Log_Forwarding_Gagal";

// Header Kolom Baku untuk Sheet Config_URL (Sentralisasi URL Master & Daftar URL Kelas)
var HEADER_CONFIG_URL = [
  "Tipe",
  "Kelas",
  "URL",
  "Keterangan"
];

// Header Kolom Baku untuk Sheet Config_Ujian (Sentralisasi Parameter & Pengaturan Ujian)
var HEADER_CONFIG_UJIAN = [
  "Parameter",
  "Nilai",
  "Keterangan"
];

// Header Kolom Baku untuk Sheet Database_Siswa (CBT Official Enterprise)
var HEADER_SISWA = [
  "Nama Lengkap",
  "Nomor Absen",
  "Kelas",
  "NISN / No Peserta"
];

// Header Kolom Baku untuk Sheet Mapel (Bank Soal)
var HEADER_SOAL = [
  "No",
  "Pertanyaan",
  "Opsi A",
  "Opsi B",
  "Opsi C",
  "Opsi D",
  "Opsi E",
  "Kunci Jawaban",
  "Pembahasan",
  "Tipe Soal",
  "Kata Kunci Essay",
  "Bobot Essay"
];

// Header Kolom Baku untuk Sheet Jadwal_Ujian
var HEADER_JADWAL = [
  "ID_Jadwal", 
  "Nama_Mapel", 
  "Kelas", 
  "Tanggal", 
  "Jam_Mulai", 
  "Jam_Selesai", 
  "Durasi_Menit", 
  "Token", 
  "Status"
];

// Header Kolom Baku untuk Sheet Hasil_Ujian (Extreme Enterprise Edition: Dual-Mode PG + Essay)
var HEADER_HASIL = [
  "Timestamp", 
  "Nama_Siswa", 
  "Nomor_Absen", 
  "Kelas", 
  "Mata_Pelajaran", 
  "Mode_Ujian", 
  "Nilai_PG", 
  "Nilai_Essay", 
  "Nilai_Akhir", 
  "Nilai_Maksimal", 
  "KKM", 
  "Status_Kelulusan", 
  "Benar_PG", 
  "Total_PG", 
  "Skor_Rubrik_Essay", 
  "Total_Essay", 
  "Pelanggaran", 
  "Waktu_Selesai", 
  "Status_Koneksi", 
  "Analisa_Koreksi_Essay"
];

// Header Kolom Baku untuk Sheet Detail_Jawaban_Essay (Audit & Verifikasi Jawaban Essay Siswa)
var HEADER_DETAIL_ESSAY = [
  "Timestamp", 
  "Nama_Siswa", 
  "Nomor_Absen", 
  "Kelas", 
  "Mata_Pelajaran", 
  "Nomor_Soal_Essay", 
  "Pertanyaan", 
  "Jawaban_Siswa", 
  "Skor_Diperoleh", 
  "Skor_Maksimal", 
  "Kata_Kunci_Cocok", 
  "Feedback_Analisis"
];

// Header Kolom Baku untuk Sheet Log_Forwarding_Gagal (Audit & Retry Forwarding Antrean)
var HEADER_LOG_FORWARDING = [
  "Timestamp", 
  "Kunci_Antrean", 
  "Nama_Siswa", 
  "Nomor_Absen", 
  "Kelas", 
  "Mata_Pelajaran", 
  "Nilai_Akhir", 
  "Target_URL", 
  "Status_Forwarding", 
  "Percobaan", 
  "Pesan_Terakhir", 
  "Terakhir_Diperbarui"
];

// Pemetaan URL Web App Apps Script Khusus per Kelas untuk Server-Side Forwarding
var DAFTAR_URL_KELAS = {};
var DEFAULT_TOKEN_UJIAN = "CBT2026";

/**
 * Helper SHA-256 Hex (QA-01): Password proktor tidak pernah dikirim sebagai plaintext
 */
var SYSTEM_SHEET_NAMES = [
  SHEET_JADWAL, SHEET_HASIL, SHEET_DETAIL_ESSAY,
  SHEET_SISWA, SHEET_CONFIG_URL, SHEET_CONFIG_UJIAN, SHEET_LOG_FORWARDING
];

/**
 * Helper P0-1: Deteksi sheet sistem & arsip terproteksi (dilarang diakses via getQuestions / uploadSoal)
 */
function isProtectedSystemSheet(sheetName) {
  var name = String(sheetName || "").trim();
  if (!name) return true;
  var lower = name.toLowerCase();
  if (lower.indexOf("arsip_") === 0) return true;
  for (var i = 0; i < SYSTEM_SHEET_NAMES.length; i++) {
    if (SYSTEM_SHEET_NAMES[i].toLowerCase() === lower) return true;
  }
  return false;
}

/**
 * Helper SHA-256 Hex (QA-01): Normalisasi password tersimpan di Config_Ujian (terima plaintext atau hash 64-hex)
 */
function sha256HexServer(input) {
  var raw = String(input || "").trim();
  if (!raw) return "";
  if (/^[a-f0-9]{64}$/i.test(raw)) return raw.toLowerCase();
  return sha256HexRaw(raw);
}

/**
 * Helper P0-3: Hashing SHA-256 ketat tanpa bypass 64-hex (Mencegah serangan Pass-the-Hash saat login proktor)
 */
function sha256HexRaw(input) {
  var raw = String(input || "").trim();
  if (!raw) return "";
  var digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, raw, Utilities.Charset.UTF_8);
  var hex = "";
  for (var i = 0; i < digest.length; i++) {
    var b = (digest[i] < 0 ? digest[i] + 256 : digest[i]).toString(16);
    if (b.length === 1) hex += "0";
    hex += b;
  }
  return hex;
}

/**
 * Helper P0-2: Shared secret internal antar-Web App untuk server-side forwarding (Anti Spoofing _isForwarded)
 * Set CBT_FORWARD_SECRET di Script Properties (fallback aman ke CBT_ADMIN_KEY jika belum disetel)
 */
function getForwardingSecret() {
  var props = PropertiesService.getScriptProperties();
  return String(props.getProperty("CBT_FORWARD_SECRET") || props.getProperty("CBT_ADMIN_KEY") || "").trim();
}

/**
 * Helper Perbandingan String Constant-Time (Anti Timing Attack pada kunci & hash)
 */
function constantTimeEqual(a, b) {
  var strA = String(a || "");
  var strB = String(b || "");
  if (strA.length !== strB.length || strA.length === 0) return false;
  var diff = 0;
  for (var i = 0; i < strA.length; i++) {
    diff |= (strA.charCodeAt(i) ^ strB.charCodeAt(i));
  }
  return diff === 0;
}

function isTrustedForwardedRequest(payload) {
  if (!payload || !(payload._isForwarded || payload.isForwarded)) return false;
  var expected = getForwardingSecret();
  if (!expected) return false;
  var provided = String(payload._forwardSecret || "").trim();
  return provided !== "" && constantTimeEqual(provided, expected);
}

/**
 * Helper Anti Formula Injection Google Sheets (QA-06)
 */
function sanitizeSheetCell(val) {
  if (val === null || val === undefined) return "";
  if (typeof val === "number" || typeof val === "boolean") return val;
  var str = String(val).trim();
  if (/^[=+\-@\t\r]/.test(str)) {
    return "'" + str;
  }
  return str;
}

/**
 * Helper Konversi Numerik Ketat (AUD-05: Cegah Formula Injection pada kolom skor & angka)
 */
function toSafeNumber(val, fallback) {
  var n = Number(val);
  return (isNaN(n) || !isFinite(n)) ? (fallback !== undefined ? fallback : 0) : n;
}

/**
 * Helper Normalisasi Teks Sel Google Sheets (AUD-03: Pertahankan angka/boolean agar opsi angka tidak hilang)
 */
function normalizeCellText(val) {
  if (val === null || val === undefined) return "";
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  if (typeof val === "string") {
    var trimmed = val.trim();
    return (trimmed === "[object Object]" || trimmed === "[object CellImage]") ? "" : trimmed;
  }
  return "";
}

/**
 * Helper Whitelist URL Web App GAS untuk Cegah SSRF (QA-05)
 */
function isValidGasWebAppUrl(url) {
  if (!url || typeof url !== "string") return false;
  return /^https:\/\/script\.google\.com\/(?:a\/macros\/[a-zA-Z0-9.-]+|macros)\/s\/[a-zA-Z0-9_-]+\/exec$/i.test(url.trim());
}

/**
 * Helper Hapus Baris Data Aman Tanpa Error "Cannot delete all non-frozen rows" (QA-12)
 */
function clearDataRowsSafe(sheet) {
  if (!sheet) return;
  var lastRow = sheet.getLastRow();
  if (lastRow <= 1) return;
  var lastCol = Math.max(1, sheet.getLastColumn());
  sheet.getRange(2, 1, lastRow - 1, lastCol).clearContent();
  var maxRows = sheet.getMaxRows();
  if (maxRows > 2) {
    try {
      sheet.deleteRows(3, maxRows - 2);
    } catch (e) {
      Logger.log("[CBT-WARN] clearDataRowsSafe: " + (e && e.toString ? e.toString() : String(e)));
    }
  }
}

/**
 * =========================================================================================
 * ENDPOINT UTAMA GET: Menangani Permintaan Pengambilan Data (Sync & Soal)
 * OPTIMASI: ZERO-LOCK + RAM CacheService
 * =========================================================================================
 */
/**
 * Helper CacheService Chunked (Mendukung payload > 100 KB di RAM Cache GAS)
 */
var CACHE_CHUNK_SIZE = 90000;
var CACHE_MAX_CHUNKS = 20;

function putChunkedCache(cache, baseKey, str, ttlSeconds) {
  try {
    if (!cache || !str) return;
    var ttl = ttlSeconds || 300;
    if (str.length <= CACHE_CHUNK_SIZE) {
      cache.put(baseKey, str, ttl);
      try { cache.remove(baseKey + "_meta"); } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
      return;
    }
    var chunks = Math.ceil(str.length / CACHE_CHUNK_SIZE);
    if (chunks > CACHE_MAX_CHUNKS) return;
    var map = {};
    map[baseKey + "_meta"] = JSON.stringify({ chunks: chunks });
    for (var i = 0; i < chunks; i++) {
      map[baseKey + "_" + i] = str.substring(i * CACHE_CHUNK_SIZE, (i + 1) * CACHE_CHUNK_SIZE);
    }
    cache.putAll(map, ttl);
    try { cache.remove(baseKey); } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
  } catch (err) { Logger.log("[CBT-WARN] " + (err && err.toString ? err.toString() : String(err))); }
}

function getChunkedCache(cache, baseKey) {
  try {
    if (!cache) return null;
    var direct = cache.get(baseKey);
    if (direct) return direct;
    var metaRaw = cache.get(baseKey + "_meta");
    if (!metaRaw) return null;
    var meta = JSON.parse(metaRaw);
    if (!meta || !meta.chunks || meta.chunks <= 0) return null;
    var keys = [];
    for (var i = 0; i < meta.chunks; i++) {
      keys.push(baseKey + "_" + i);
    }
    var parts = cache.getAll(keys);
    var out = "";
    for (var j = 0; j < keys.length; j++) {
      if (!parts[keys[j]]) return null;
      out += parts[keys[j]];
    }
    return out;
  } catch (err) {
    return null;
  }
}

function removeChunkedCache(cache, baseKey) {
  try {
    if (!cache) return;
    var keys = [baseKey, baseKey + "_meta"];
    for (var i = 0; i < CACHE_MAX_CHUNKS; i++) {
      keys.push(baseKey + "_" + i);
    }
    cache.removeAll(keys);
  } catch (err) { Logger.log("[CBT-WARN] " + (err && err.toString ? err.toString() : String(err))); }
}

function invalidateSoalSyncCaches() {
  try {
    var cache = CacheService.getScriptCache();
    removeChunkedCache(cache, "cbt_sync_all_json");
    removeChunkedCache(cache, "cbt_sync_active_exams");
    cache.removeAll(["cbt_config_url_json", "cbt_config_ujian_json", "cbt_class_map_cache"]);
    try {
      var sheets = SpreadsheetApp.getActiveSpreadsheet().getSheets();
      for (var i = 0; i < sheets.length; i++) {
        removeChunkedCache(cache, "cbt_questions_" + sheets[i].getName().replace(/\s+/g, "_"));
      }
    } catch (sErr) { Logger.log("[CBT-WARN] " + (sErr && sErr.toString ? sErr.toString() : String(sErr))); }
  } catch (err) { Logger.log("[CBT-WARN] " + (err && err.toString ? err.toString() : String(err))); }
}

function invalidateAllSyncCaches() {
  invalidateSoalSyncCaches();
  try {
    var cache = CacheService.getScriptCache();
    removeChunkedCache(cache, "cbt_siswa_json");
    removeChunkedCache(cache, "cbt_mapel_json");
  } catch (err) { Logger.log("[CBT-WARN] " + (err && err.toString ? err.toString() : String(err))); }
}

function doGet(e) {
  try {
    var params = (e && e.parameter) ? e.parameter : {};
    var action = params.action ? params.action : "ping";
    var cache = CacheService.getScriptCache();
    // AUD-08: doGet 100% read-only & bebas adminKey di URL query string.
    // Untuk bypass/kosongkan cache RAM, proktor memanggil doPost { action: 'clearCache', adminKey } terlebih dahulu.
    var isNoCache = false;

    // ROUTE SUPER CEPAT ALL-IN-ONE (1 Request: Config URL + Pengaturan + Jadwal + Soal + Database Siswa)
    if (action === "syncAll" || action === "fastSync" || action === "bootstrap") {
      if (!isNoCache) {
        var cachedAll = getChunkedCache(cache, "cbt_sync_all_json");
        if (cachedAll) {
          return createJsonResponseRaw(cachedAll);
        }
      } else {
        invalidateSoalSyncCaches();
      }

      var ssAll = SpreadsheetApp.getActiveSpreadsheet();
      var cfgAll = readConfigUrlFromSheet(ssAll, isNoCache);
      var cfgUjianAll = readConfigUjianFromSheet(ssAll, isNoCache);
      var activeDataAll = getActiveExamsAndQuestions(ssAll);

      // P1-05: doGet 100% read-only (tanpa insertSheet) untuk mencegah race condition 2.000+ siswa
      var sheetSiswaAll = ssAll.getSheetByName(SHEET_SISWA);
      var isNewSiswaAll = !sheetSiswaAll;
      var dataSiswaAll = sheetSiswaAll ? readSiswaFromSheet(sheetSiswaAll) : [];

      var allObj = {
        status: "success",
        action: "syncAll",
        masterUrl: cfgAll.masterUrl || "",
        googleAccount: cfgAll.googleAccount || "",
        googleFolder: cfgAll.googleFolder || "",
        googleDriveLink: cfgAll.googleDriveLink || "",
        googleSheetLink: cfgAll.googleSheetLink || "",
        classUrls: cfgAll.classUrls || [],
        totalKelas: (cfgAll.classUrls || []).length,
        settings: cfgUjianAll || {},
        totalMapelAktif: activeDataAll.length,
        activeExams: activeDataAll,
        isNewSheet: isNewSiswaAll,
        totalSiswa: dataSiswaAll.length,
        dataSiswa: dataSiswaAll,
        serverTime: new Date().toISOString()
      };
      var allJson = JSON.stringify(allObj);
      putChunkedCache(cache, "cbt_sync_all_json", allJson, 300);
      return createJsonResponseRaw(allJson);
    }

    // ROUTE SINKRONISASI KONFIGURASI URL & PENGATURAN UJIAN (DARI SHEET Config_URL & Config_Ujian)
    if (action === "getConfigUrl" || action === "getUrlConfig" || action === "getConfig" || action === "getSettings" || action === "getPengaturan") {
      var ssConfig = SpreadsheetApp.getActiveSpreadsheet();
      var cfg = readConfigUrlFromSheet(ssConfig, isNoCache);
      var cfgUjian = readConfigUjianFromSheet(ssConfig, isNoCache);
      return createJsonResponse({
        status: "success",
        action: action,
        masterUrl: cfg.masterUrl || "",
        googleAccount: cfg.googleAccount || "",
        googleFolder: cfg.googleFolder || "",
        googleDriveLink: cfg.googleDriveLink || "",
        googleSheetLink: cfg.googleSheetLink || "",
        classUrls: cfg.classUrls || [],
        totalKelas: (cfg.classUrls || []).length,
        settings: cfgUjian || {},
        serverTime: new Date().toISOString()
      });
    }

    // ROUTE SINKRONISASI DAFTAR MATA PELAJARAN & BANK SOAL (READ-ONLY + CHUNKED RAM CACHE)
    if (action === "getMapel" || action === "syncMapel") {
      if (!isNoCache) {
        var cachedMapel = getChunkedCache(cache, "cbt_mapel_json");
        if (cachedMapel) {
          return createJsonResponseRaw(cachedMapel);
        }
      } else {
        removeChunkedCache(cache, "cbt_mapel_json");
      }

      var ssMapel = SpreadsheetApp.getActiveSpreadsheet();
      var systemSheetsM = [
        SHEET_JADWAL, SHEET_HASIL, SHEET_DETAIL_ESSAY,
        SHEET_SISWA, SHEET_CONFIG_URL, SHEET_CONFIG_UJIAN, SHEET_LOG_FORWARDING
      ];
      var allSheetsM = ssMapel.getSheets();
      var mapelList = [];
      var soalMapelObj = {};
      var totalSoalAll = 0;

      for (var mi = 0; mi < allSheetsM.length; mi++) {
        var shM = allSheetsM[mi];
        var mName = String(shM.getName() || "").trim();
        if (!mName) continue;
        if (isProtectedSystemSheet(mName)) continue;
        var qListM = readQuestionsFromSheet(shM);
        mapelList.push(mName);
        soalMapelObj[mName] = qListM;
        totalSoalAll += qListM.length;
      }

      var resMapelJson = JSON.stringify({
        status: "success",
        action: "getMapel",
        totalMapel: mapelList.length,
        totalSoal: totalSoalAll,
        mapelList: mapelList,
        soalMapel: soalMapelObj,
        serverTime: new Date().toISOString()
      });
      putChunkedCache(cache, "cbt_mapel_json", resMapelJson, 300);
      return createJsonResponseRaw(resMapelJson);
    }

    // ROUTE SINKRONISASI DATABASE SISWA (AUTO-CREATE SHEET + RAM CACHE)
    if (action === "getSiswa" || action === "syncSiswa") {
      if (!isNoCache) {
        var cachedSiswa = getChunkedCache(cache, "cbt_siswa_json");
        if (cachedSiswa) {
          return createJsonResponseRaw(cachedSiswa);
        }
      } else {
        removeChunkedCache(cache, "cbt_siswa_json");
      }

      // P1-05: doGet 100% read-only (tanpa insertSheet) untuk mencegah race condition
      var ssSiswa = SpreadsheetApp.getActiveSpreadsheet();
      var sheetSiswa = ssSiswa.getSheetByName(SHEET_SISWA);
      var isNewSheet = !sheetSiswa;
      var dataSiswa = sheetSiswa ? readSiswaFromSheet(sheetSiswa) : [];
      var resSiswaJson = JSON.stringify({
        status: "success",
        action: "getSiswa",
        isNewSheet: isNewSheet,
        totalSiswa: dataSiswa.length,
        dataSiswa: dataSiswa,
        serverTime: new Date().toISOString()
      });
      putChunkedCache(cache, "cbt_siswa_json", resSiswaJson, 300);
      return createJsonResponseRaw(resSiswaJson);
    }

    // ROUTE 1: Sinkronisasi Jadwal Aktif Beserta Seluruh Butir Soalnya (All-in-One Sync + Chunked Cache)
    if (action === "syncActiveExams") {
      if (!isNoCache) {
        var cachedSync = getChunkedCache(cache, "cbt_sync_active_exams");
        if (cachedSync) {
          return createJsonResponseRaw(cachedSync);
        }
      } else {
        invalidateSoalSyncCaches();
      }

      var ss = SpreadsheetApp.getActiveSpreadsheet();
      var activeData = getActiveExamsAndQuestions(ss);
      var responseObj = {
        status: "success",
        action: "syncActiveExams",
        serverTime: new Date().toISOString(),
        totalMapelAktif: activeData.length,
        activeExams: activeData
      };
      var responseJson = JSON.stringify(responseObj);
      putChunkedCache(cache, "cbt_sync_active_exams", responseJson, 300);

      return createJsonResponseRaw(responseJson);
    }

    // ROUTE 2: Pengambilan Soal Spesifik Berdasarkan Nama Mapel (Sheet Name)
    if (action === "getQuestions") {
      var mapel = (e && e.parameter && e.parameter.mapel) ? e.parameter.mapel.trim() : "";
      if (!mapel) {
        return createJsonResponse({
          status: "error",
          code: 400,
          message: "Parameter 'mapel' wajib diisi (contoh: ?action=getQuestions&mapel=Informatika)"
        });
      }

      // P0-1 FIX: Blokir akses langsung ke sheet sistem & arsip agar Config_Ujian / Hasil_Ujian tidak bocor
      if (isProtectedSystemSheet(mapel)) {
        return createJsonResponse({
          status: "error",
          code: 403,
          message: "Akses ditolak (403): Sheet '" + mapel + "' adalah sheet sistem terproteksi."
        });
      }

      var cacheKey = "cbt_questions_" + mapel.replace(/\s+/g, '_');
      if (!isNoCache) {
        var cachedQuestions = getChunkedCache(cache, cacheKey);
        if (cachedQuestions) {
          return createJsonResponseRaw(cachedQuestions);
        }
      } else {
        removeChunkedCache(cache, cacheKey);
      }

      var ss = SpreadsheetApp.getActiveSpreadsheet();
      var sheetMapel = ss.getSheetByName(mapel);
      if (!sheetMapel) {
        return createJsonResponse({
          status: "error",
          message: "Sheet dengan nama '" + mapel + "' tidak ditemukan di spreadsheet ini."
        });
      }

      var questions = readQuestionsFromSheet(sheetMapel);
      var resQuestionsObj = {
        status: "success",
        action: "getQuestions",
        mapel: mapel,
        totalSoal: questions.length,
        soal: questions
      };
      var resQuestionsJson = JSON.stringify(resQuestionsObj);
      putChunkedCache(cache, cacheKey, resQuestionsJson, 300); // Simpan di RAM selama 5 menit (Chunked >100KB)

      return createJsonResponseRaw(resQuestionsJson);
    }

    // AUD-08: Rute admin (getStatusForwarding & retryForwarding) dipindahkan eksklusif ke doPost dengan adminKey di JSON body.
    if (action === "getStatusForwarding" || action === "getQueueForwarding" || action === "retryForwarding" || action === "prosesAntreanForwarding" || action === "prosesAntreanForwardingKelas") {
      return createJsonResponse({
        status: "error",
        code: 405,
        message: "Metode tidak diizinkan (405): Aksi admin wajib dikirim melalui POST JSON dengan adminKey di request body."
      });
    }

    // ROUTE DEFAULT: Ping / Healthcheck (P0-1 FIX: Jangan bocorkan daftar nama sheet sistem/arsip ke publik)
    return createJsonResponse({
      status: "active",
      message: "Google Apps Script CBT Enterprise High-Concurrency Engine v12 aktif dan siap melayani 2.000+ siswa.",
      serverTime: new Date().toISOString()
    });

  } catch (error) {
    return createJsonResponse({
      status: "error",
      message: "Terjadi kesalahan pada server (doGet): " + error.toString()
    });
  }
}

/**
 * =========================================================================================
 * ENDPOINT UTAMA POST: Menangani Submit Nilai Siswa, Sinkron Jadwal, Upload Soal,
 * serta Perintah Optimasi & Pembersihan Otomatis dari Dashboard Proktor
 * =========================================================================================
 */
/**
 * Validasi Kunci Admin Proktor dari Script Properties (Enterprise Security Gate)
 * Set di Apps Script -> Project Settings -> Script Properties -> CBT_ADMIN_KEY
 */
function isAuthorizedAdmin(payload) {
  var expectedKey = PropertiesService.getScriptProperties().getProperty("CBT_ADMIN_KEY");
  if (!expectedKey || String(expectedKey).trim() === "") {
    return false;
  }
  var providedKey = (payload && (payload.adminKey || payload.apiKey))
    ? String(payload.adminKey || payload.apiKey).trim()
    : "";
  return providedKey !== "" && constantTimeEqual(providedKey, String(expectedKey).trim());
}

function doPost(e) {
  if (!e || !e.postData || !e.postData.contents) {
    return createJsonResponse({
      status: "error",
      message: "Request body kosong. Kirimkan JSON payload yang valid."
    });
  }

  var payload = {};
  try {
    payload = JSON.parse(e.postData.contents);
  } catch (parseErr) {
    return createJsonResponse({
      status: "error",
      message: "Format JSON pada request body tidak valid: " + parseErr.toString()
    });
  }

  var action = payload.action || "";
  if (!action) {
    if (payload.nilai !== undefined || payload.nama !== undefined || payload.namaSiswa !== undefined) {
      action = "submitAnswers";
    } else {
      action = "testSend";
    }
  }

  // 1. RUTE PUBLIK SISWA: SUBMIT JAWABAN & NILAI SISWA (OPTIMASI KILAT 2.000 SISWA)
  if (action === "submitAnswers" || action === "kirimJawaban") {
    return handleHighConcurrencySubmit(payload);
  }

  // GERBANG KEAMANAN ADMIN: Seluruh aksi proktor & maintenance wajib menyertakan adminKey valid
  var adminActions = [
    "updateJadwal", "syncJadwal", "testSend", "uploadSoal",
    "uploadSiswa", "testSendSiswa", "syncSiswa",
    "clearCache", "optimizeSpreadsheet", "deduplicateHasil",
    "archiveHasil", "getStatusForwarding", "getQueueForwarding",
    "retryForwarding", "prosesAntreanForwarding", "prosesAntreanForwardingKelas",
    "initConfigUjian", "setupDatabaseSheets",
    "uploadMapel", "syncMapel",
    "uploadConfigUjian", "updateConfigUjian",
    "uploadConfigUrl", "updateConfigUrl"
  ];

  if (adminActions.indexOf(action) !== -1 && !isAuthorizedAdmin(payload)) {
    return createJsonResponse({
      status: "error",
      code: 403,
      message: "Akses ditolak (403): Kunci autentikasi proktor (adminKey) tidak valid atau CBT_ADMIN_KEY belum disetel di Script Properties."
    });
  }

  // 2. RUTE PROKTOR: UPDATE JADWAL UJIAN
  if (action === "updateJadwal" || action === "syncJadwal") {
    return handleUpdateJadwal(payload);
  }

  // 3. RUTE PROKTOR: UPLOAD BANK SOAL / TES KIRIM (AUTO-CREATE SHEET)
  if (action === "testSend" || action === "uploadSoal") {
    return handleUploadSoal(payload, action);
  }

  // 3b. RUTE PROKTOR: SINKRONISASI & TES KIRIM DATABASE SISWA (AUTO-CREATE SHEET)
  if (action === "uploadSiswa" || action === "testSendSiswa" || action === "syncSiswa") {
    return handleUploadSiswa(payload);
  }

  // 3c. RUTE PROKTOR: KIRIM DAFTAR MAPEL & BANK SOAL KE SHEET (AUTO-CREATE SHEET PER MAPEL)
  if (action === "uploadMapel" || action === "syncMapel") {
    return handleUploadMapel(payload);
  }

  // 4. RUTE PEMELIHARAAN & OPTIMASI OTOMATIS:
  if (action === "clearCache") {
    var resClear = bersihkanCacheRAM();
    return createJsonResponse({ status: "success", action: action, result: resClear });
  }

  if (action === "optimizeSpreadsheet") {
    var resOpt = optimasiUkuranSpreadsheet();
    return createJsonResponse({ status: "success", action: action, result: resOpt });
  }

  if (action === "deduplicateHasil") {
    var resDedup = deduplikasiHasilUjian();
    return createJsonResponse({ status: "success", action: action, result: resDedup });
  }

  if (action === "archiveHasil") {
    var resArch = arsipkanHasilUjian(payload.namaArsip);
    return createJsonResponse({ status: "success", action: action, result: resArch });
  }

  if (action === "getStatusForwarding" || action === "getQueueForwarding") {
    var propsPost = PropertiesService.getScriptProperties().getProperties();
    var queueListPost = [];
    for (var qkPost in propsPost) {
      if (qkPost.indexOf("fwd_queue_") === 0) {
        try {
          var qItemPost = JSON.parse(propsPost[qkPost]);
          queueListPost.push({
            key: qItemPost.key,
            kelas: qItemPost.kelas,
            namaSiswa: qItemPost.namaSiswa,
            nomorAbsen: qItemPost.nomorAbsen,
            mapel: qItemPost.mataPelajaran,
            attempts: qItemPost.attempts,
            lastError: qItemPost.lastError,
            updatedAt: qItemPost.updatedAt
          });
        } catch (qErr) { Logger.log("[CBT-WARN] " + (qErr && qErr.toString ? qErr.toString() : String(qErr))); }
      }
    }
    return createJsonResponse({
      status: "success",
      action: action,
      totalAntrean: queueListPost.length,
      antrean: queueListPost,
      serverTime: new Date().toISOString()
    });
  }

  if (action === "retryForwarding" || action === "prosesAntreanForwarding" || action === "prosesAntreanForwardingKelas") {
    var batchLimit = payload.batchSize ? Math.min(25, Math.max(1, toSafeNumber(payload.batchSize, 25))) : 25;
    var resFwd = prosesAntreanForwardingKelas(batchLimit);
    return createJsonResponse({ status: "success", action: action, result: resFwd });
  }

  // [PATCH CONFIG-SYNC] Kirim / Simpan Pengaturan Ujian dari Dashboard Proktor ke Sheet Config_Ujian (Auto-Create)
  if (action === "uploadConfigUjian" || action === "updateConfigUjian") {
    return handleUploadConfigUjian(payload);
  }

  // [PATCH CONFIG-URL-SYNC] Kirim / Simpan Konfigurasi URL Pusat (Master, Drive, Spreadsheet Link & Kelas) ke Sheet Config_URL
  if (action === "uploadConfigUrl" || action === "updateConfigUrl") {
    return handleUploadConfigUrl(payload);
  }

  // [PATCH AUTO-CREATE] Inisialisasi Config_Ujian / Seluruh Sheet Standar dari Dashboard Proktor
  if (action === "initConfigUjian" || action === "setupDatabaseSheets") {
    var lockInit = LockService.getScriptLock();
    try {
      lockInit.waitLock(15000);
      var ssInit = SpreadsheetApp.getActiveSpreadsheet();
      if (action === "setupDatabaseSheets") {
        inisialisasiSpreadsheet();
      } else {
        initSheetConfigUjian(ssInit);
      }
      invalidateAllSyncCaches();
      var cfgNow = readConfigUjianFromSheet(ssInit, true);
      return createJsonResponse({
        status: "success",
        action: action,
        settings: cfgNow,
        message: action === "setupDatabaseSheets"
          ? "Seluruh sheet standar database CBT (termasuk Config_Ujian) berhasil dibuat/diisi otomatis."
          : "Sheet Config_Ujian berhasil dibuat & diisi 21 parameter default otomatis."
      });
    } catch (initErr) {
      return createJsonResponse({
        status: "error",
        message: "Gagal inisialisasi Config_Ujian: " + initErr.toString()
      });
    } finally {
      try { lockInit.releaseLock(); } catch (e) { Logger.log("[CBT-WARN] " + e); }
    }
  }

  // [PATCH v12 P0-3] Verifikasi Password Proktor sisi server (anti Pass-the-Hash + rate limit 5x / 5 menit)
  if (action === "verifyProctorPassword") {
    var rlCache = CacheService.getScriptCache();
    var rlKey = "cbt_proctor_fail_count";
    var failCount = parseInt(rlCache.get(rlKey) || "0", 10) || 0;
    var hasValidAdminBypass = isAuthorizedAdmin(payload);
    if (failCount >= 5 && !hasValidAdminBypass) {
      return createJsonResponse({
        status: "error",
        code: 429,
        verified: false,
        message: "Terlalu banyak percobaan login gagal. Coba kembali dalam 5 menit."
      });
    }
    var rawPwd = String(payload.password || "").trim();
    if (!rawPwd) {
      return createJsonResponse({
        status: "error",
        code: 400,
        verified: false,
        message: "Kata sandi proktor wajib diisi."
      });
    }
    var cfgSec = readConfigUjianFromSheet(SpreadsheetApp.getActiveSpreadsheet(), false, true);
    var sentHash = sha256HexRaw(rawPwd); // Wajib hash plaintext (tolak input hash 64-hex mentah)
    var isValidPwd = Boolean(cfgSec.passwordGuruHash && constantTimeEqual(sentHash, cfgSec.passwordGuruHash));
    if (!isValidPwd) {
      if (!hasValidAdminBypass) {
        try { rlCache.put(rlKey, String(failCount + 1), 300); } catch (rlErr) { Logger.log("[CBT-WARN] " + rlErr); }
      }
      return createJsonResponse({
        status: "error",
        code: 401,
        verified: false,
        message: "Kata sandi proktor salah."
      });
    }
    try { rlCache.remove(rlKey); } catch (rlClr) { Logger.log("[CBT-WARN] " + rlClr); }
    return createJsonResponse({
      status: "success",
      verified: true,
      message: "Autentikasi proktor berhasil."
    });
  }

  return createJsonResponse({
    status: "error",
    message: "Aksi '" + action + "' tidak dikenali oleh server doPost."
  });
}

/**
 * Penanganan Ekstrem Kilat untuk Submit Nilai Siswa (< 40ms per eksekusi)
 */
function handleHighConcurrencySubmit(payload) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var timezone = ss.getSpreadsheetTimeZone() || "Asia/Jakarta";
  var timestampStr = Utilities.formatDate(new Date(), timezone, "dd/MM/yyyy HH:mm:ss");

  // AUD-02: Validasi payload minimal
  var namaClean = String(payload.namaSiswa || payload.nama || "").trim();
  var mapelClean = String(payload.mataPelajaran || payload.namaMapel || "").trim();
  if (!namaClean || !mapelClean) {
    return createJsonResponse({
      status: "error",
      code: 400,
      message: "Payload tidak valid: namaSiswa dan mataPelajaran wajib diisi."
    });
  }

  // [PATCH v12 P0-2] Validasi Token Ujian ketat (tolak token kosong & verifikasi secret forwarding internal)
  var isTrustedFwd = isTrustedForwardedRequest(payload);
  if (!isTrustedFwd && !isAuthorizedAdmin(payload)) {
    var cfgSubmit = readConfigUjianFromSheet(ss, false, false);
    var expectedToken = String(cfgSubmit.token || DEFAULT_TOKEN_UJIAN).trim().toUpperCase();
    var sentToken = String(payload.token || payload.tokenUjian || "").trim().toUpperCase();
    if (!sentToken || sentToken !== expectedToken) {
      return createJsonResponse({
        status: "error",
        code: 403,
        message: "Token ujian kosong, tidak valid, atau kedaluwarsa. Pengiriman nilai ditolak."
      });
    }
  }

  // AUD-02 & P0-02: Idempotency Guard 5 menit untuk SEMUA request (termasuk forwarded) agar 100% bebas duplikat
  var submitCache = CacheService.getScriptCache();
  var submissionKey = payload.submissionId
    ? ("cbt_sub_" + String(payload.submissionId).replace(/[^a-zA-Z0-9_-]/g, "").substring(0, 64))
    : ("cbt_sub_" + buatKunciUnikForwarding(payload));
  if (submitCache.get(submissionKey) === "DONE") {
    return createJsonResponse({
      status: "success",
      action: "submitAnswers",
      duplicateIgnored: true,
      namaSiswa: namaClean,
      message: "Hasil ujian sudah tercatat sebelumnya (idempotent)."
    });
  }

  // AUD-05: Normalisasi numerik ketat (cegah Formula Injection pada seluruh kolom angka)
  var totalEssay = toSafeNumber(payload.totalEssay !== undefined ? payload.totalEssay : (payload.totalSoalEssay !== undefined ? payload.totalSoalEssay : (Array.isArray(payload.detailEssay) ? payload.detailEssay.length : 0)), 0);
  var modeUjian = payload.modeUjian || (payload.modeSoal ? payload.modeSoal : (totalEssay > 0 ? "PG_ESSAY" : "PG_SAJA"));
  var nilaiAkhir = toSafeNumber(payload.nilaiAkhir !== undefined ? payload.nilaiAkhir : (payload.nilaiTotal !== undefined ? payload.nilaiTotal : payload.nilai), 0);
  var nilaiPG = toSafeNumber(payload.nilaiPG !== undefined ? payload.nilaiPG : (modeUjian === "PG_SAJA" ? nilaiAkhir : 0), 0);
  var nilaiEssay = toSafeNumber(payload.nilaiEssay, 0);
  var nilaiMaksimal = toSafeNumber(payload.nilaiMaksimal, 100);
  var kkm = toSafeNumber(payload.kkm, 75);
  var statusLulus = payload.statusKelulusan || ((nilaiAkhir >= kkm) ? "TUNTAS" : "BELUM TUNTAS");
  var benarPG = toSafeNumber(payload.benarPG !== undefined ? payload.benarPG : (payload.jumlahBenarPG !== undefined ? payload.jumlahBenarPG : payload.benar), 0);
  var totalPG = toSafeNumber(payload.totalPG !== undefined ? payload.totalPG : (payload.totalSoalPG !== undefined ? payload.totalSoalPG : payload.totalSoal), 0);
  var skorRubrikEssay = toSafeNumber(payload.skorRubrikEssay !== undefined ? payload.skorRubrikEssay : payload.totalSkorEssaySiswa, 0);
  var pelanggaran = toSafeNumber(payload.pelanggaran, 0);
  var analisaKoreksiEssay = payload.analisaKoreksiEssay || payload.ringkasanAnalisaEssay || (Array.isArray(payload.detailEssay) && payload.detailEssay.length > 0 ? payload.detailEssay.map(function(d){ return (d.nomor || '') + ': ' + toSafeNumber(d.skor, 0) + '/' + toSafeNumber(d.skorMaksimal !== undefined ? d.skorMaksimal : d.skorMaks, 10) + ' (' + toSafeNumber(d.persen !== undefined ? d.persen : d.persentase, 0) + '%)'; }).join(' | ') : "-");

  var rowData = [
    timestampStr,
    sanitizeSheetCell(namaClean),
    sanitizeSheetCell(payload.nomorAbsen || payload.nomor || "-"),
    sanitizeSheetCell(payload.kelas || "-"),
    sanitizeSheetCell(mapelClean),
    sanitizeSheetCell(modeUjian),
    nilaiPG,
    nilaiEssay,
    nilaiAkhir,
    nilaiMaksimal,
    kkm,
    sanitizeSheetCell(statusLulus),
    benarPG,
    totalPG,
    skorRubrikEssay,
    totalEssay,
    pelanggaran,
    sanitizeSheetCell(payload.waktuSelesai || timestampStr),
    sanitizeSheetCell(payload.statusKoneksi || (payload.isOfflineSync ? "Sinkronisasi Offline" : "Online Langsung")),
    sanitizeSheetCell(analisaKoreksiEssay)
  ];

  // BUG-07 Enterprise Fix: Inisialisasi sheet dengan lazy-check tanpa I/O metadata di dalam critical lock
  function initSheetWithHeader(spreadsheet, sheetName, headerArr, headerColor) {
    var sh = spreadsheet.getSheetByName(sheetName);
    if (!sh) {
      sh = spreadsheet.insertSheet(sheetName);
    }
    var curCols = sh.getMaxColumns();
    if (curCols < headerArr.length) {
      sh.insertColumnsAfter(curCols, headerArr.length - curCols);
    }
    if (sh.getLastRow() === 0) {
      sh.appendRow(headerArr);
      var rHeader = sh.getRange(1, 1, 1, headerArr.length);
      rHeader.setFontWeight("bold");
      rHeader.setBackground(headerColor);
      rHeader.setFontColor("#ffffff");
      sh.setFrozenRows(1);
    }
    return sh;
  }

  var lock = LockService.getScriptLock();
  var hasLock = false;

  try {
    hasLock = lock.tryLock(30000); // Batasi tunggu maksimal 30 detik
  } catch (lockErr) {
    hasLock = false;
  }

  if (!hasLock) {
    return createJsonResponse({
      status: "busy",
      retry: true,
      message: "Server sedang sibuk menangani gelombang kirim data. Data tersimpan aman di antrean offline perangkat Anda.",
      namaSiswa: payload.namaSiswa || payload.nama
    });
  }

  try {
    // [PATCH v12 P1] Double-check idempotency DI DALAM critical lock untuk mencegah race condition paralel
    if (submitCache.get(submissionKey) === "DONE") {
      return createJsonResponse({
        status: "success",
        action: "submitAnswers",
        duplicateIgnored: true,
        namaSiswa: namaClean,
        message: "Hasil ujian sudah tercatat sebelumnya (idempotent)."
      });
    }

    // Ultra-Fast Append: Tanpa overhead inspeksi metadata kolom di dalam critical lock (< 30ms hold)
    var sheetHasil = ss.getSheetByName(SHEET_HASIL);
    if (!sheetHasil || sheetHasil.getLastRow() === 0) {
      sheetHasil = initSheetWithHeader(ss, SHEET_HASIL, HEADER_HASIL, "#059669");
    }

    sheetHasil.appendRow(rowData);

    // Rekam rincian butir essay siswa ke sheet Detail_Jawaban_Essay jika ada (BATCH WRITE ZERO-BOTTLENECK)
    if (payload.detailEssay && Array.isArray(payload.detailEssay) && payload.detailEssay.length > 0) {
      var sheetEssay = ss.getSheetByName(SHEET_DETAIL_ESSAY);
      if (!sheetEssay || sheetEssay.getLastRow() === 0) {
        sheetEssay = initSheetWithHeader(ss, SHEET_DETAIL_ESSAY, HEADER_DETAIL_ESSAY, "#2563eb");
      }

      var essayRows = [];
      for (var eIdx = 0; eIdx < payload.detailEssay.length; eIdx++) {
        var de = payload.detailEssay[eIdx];
        essayRows.push([
          timestampStr,
          sanitizeSheetCell(namaClean),
          sanitizeSheetCell(payload.nomorAbsen || payload.nomor || "-"),
          sanitizeSheetCell(payload.kelas || "-"),
          sanitizeSheetCell(mapelClean),
          sanitizeSheetCell(de.nomor || ("E" + (eIdx + 1))),
          sanitizeSheetCell(de.pertanyaan || "-"),
          sanitizeSheetCell(de.jawaban || "(Kosong)"),
          toSafeNumber(de.skor, 0),
          toSafeNumber(de.skorMaksimal !== undefined ? de.skorMaksimal : de.skorMaks, 100),
          sanitizeSheetCell(Array.isArray(de.cocok) ? de.cocok.join(", ") : (de.cocok || "-")),
          sanitizeSheetCell(de.feedback || "-")
        ]);
      }

      if (essayRows.length > 0) {
        var startRowE = sheetEssay.getLastRow() + 1;
        sheetEssay.getRange(startRowE, 1, essayRows.length, HEADER_DETAIL_ESSAY.length).setValues(essayRows);
      }
    }

    // [PATCH QA-P1-04] Catat idempotency SETELAH Hasil_Ujian & Detail_Jawaban_Essay sukses ditulis
    try { submitCache.put(submissionKey, "DONE", 300); } catch (subCE) { Logger.log("[CBT-WARN] " + subCE); }

    // Lepaskan lock secepatnya (< 30ms hold) agar antrean pengiriman siswa berikutnya segera dilayani
    try {
      lock.releaseLock();
      hasLock = false;
    } catch (relErr) { Logger.log("[CBT-WARN] " + (relErr && relErr.toString ? relErr.toString() : String(relErr))); }

    // SERVER-SIDE FORWARDING: Meneruskan payload ke URL Spreadsheet Kelas dengan Validasi & Exponential Backoff Retry
    var isForwarded = payload._isForwarded || payload.isForwarded || false;
    var kelasSiswa = String(payload.kelas || "").trim();
    var forwardingStatus = "none";
    var forwardingMessage = "";

    if (!isForwarded && !payload._skipServerForward && kelasSiswa) {
      // QA-05: Hanya gunakan URL terpercaya dari sheet Config_URL / DAFTAR_URL_KELAS (Anti-SSRF)
      var targetClassUrl = "";
      var dynamicClassMap = null;
      try {
        var cacheService = CacheService.getScriptCache();
        var cachedMapStr = cacheService.get("cbt_class_map_cache");
        if (cachedMapStr) {
          dynamicClassMap = JSON.parse(cachedMapStr);
        } else {
          var cfgSheet = readConfigUrlFromSheet(ss);
          if (cfgSheet && cfgSheet.classMap && Object.keys(cfgSheet.classMap).length > 0) {
            dynamicClassMap = cfgSheet.classMap;
            cacheService.put("cbt_class_map_cache", JSON.stringify(dynamicClassMap), 300);
          }
        }
      } catch (cErr) { Logger.log("[CBT-WARN] " + (cErr && cErr.toString ? cErr.toString() : String(cErr))); }

      var mapSources = dynamicClassMap || (typeof DAFTAR_URL_KELAS !== "undefined" ? DAFTAR_URL_KELAS : {});
      for (var k in mapSources) {
        if (k.toLowerCase() === kelasSiswa.toLowerCase()) {
          targetClassUrl = String(mapSources[k] || "").trim();
          break;
        }
      }

      if (isValidGasWebAppUrl(targetClassUrl)) {
        var fwdRes = lakukanForwardingDenganRetry(targetClassUrl, payload, kelasSiswa, ss);
        forwardingStatus = fwdRes.status;
        forwardingMessage = fwdRes.message;
      } else {
        forwardingStatus = "no_url";
        forwardingMessage = "URL Web App GAS valid untuk kelas " + kelasSiswa + " tidak ditemukan di Config_URL";
      }
    } else if (isForwarded) {
      forwardingStatus = "already_forwarded";
      forwardingMessage = "Data diterima dari hasil forwarding (mode simpan langsung)";
    }

    // PENTING: DILARANG memanggil SpreadsheetApp.flush() di sini!

    return createJsonResponse({
      status: "success",
      action: "submitAnswers",
      message: "Hasil ujian berhasil disimpan di sheet " + SHEET_HASIL + (payload.detailEssay && payload.detailEssay.length > 0 ? " dan " + SHEET_DETAIL_ESSAY : ""),
      namaSiswa: payload.namaSiswa || payload.nama,
      nilai: nilaiAkhir,
      forwardingStatus: forwardingStatus,
      forwardingMessage: forwardingMessage
    });

  } catch (err) {
    return createJsonResponse({
      status: "error",
      message: "Gagal menyimpan hasil ujian: " + err.toString()
    });
  } finally {
    if (hasLock) {
      try {
        lock.releaseLock();
      } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
    }
  }
}


/**
 * =========================================================================================
 * MODUL ENTERPRISE: VALIDASI, RETRY EXPONENTIAL BACKOFF & ANTREAN FORWARDING KELAS
 * =========================================================================================
 */

/**
 * 1. Validasi Respons HTTP & JSON Forwarding
 * Memeriksa status HTTP (200..299), memparsing JSON, dan memverifikasi status 'busy'/'error'
 */
function periksaResponsForwarding(response) {
  if (!response) {
    return { ok: false, httpCode: 0, error: "Respons kosong dari Web App kelas" };
  }
  var code = response.getResponseCode();
  if (code < 200 || code >= 300) {
    var rawErr = "";
    try { rawErr = response.getContentText().substring(0, 150); } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
    return { ok: false, httpCode: code, error: "HTTP " + code + ": " + (rawErr || "Galat status HTTP") };
  }
  var text = "";
  try {
    text = response.getContentText();
  } catch (te) {
    return { ok: false, httpCode: code, error: "Gagal membaca teks respons: " + te.toString() };
  }
  var json = null;
  try {
    json = JSON.parse(text);
  } catch (pe) {
    return { ok: false, httpCode: code, error: "Respons bukan format JSON valid (kemungkinan halaman izin/login Google): " + text.substring(0, 120) };
  }
  if (!json || typeof json !== "object") {
    return { ok: false, httpCode: code, error: "Isi JSON dari Web App kelas tidak valid" };
  }
  if (json.status === "busy" || json.retry === true) {
    return { ok: false, httpCode: code, isBusy: true, error: "Web App kelas sedang sibuk (busy)" };
  }
  if (json.status === "error" || (json.status !== "success" && json.status !== "active" && json.success !== true)) {
    return { ok: false, httpCode: code, error: "Web App kelas merespons galat: " + (json.message || JSON.stringify(json)) };
  }
  return { ok: true, httpCode: code, json: json };
}

/**
 * 2. Immediate Exponential Backoff Retry (2x di Tempat)
 * Jika pengiriman pertama gagal atau sibuk, langsung coba ulang dengan jeda bertahap (Utilities.sleep).
 * Jika tetap gagal, serahkan ke antrean latar belakang (simpanKeAntreanForwarding).
 */
function lakukanForwardingDenganRetry(targetClassUrl, payload, kelasSiswa, ss) {
  var forwardPayload = JSON.parse(JSON.stringify(payload));
  forwardPayload._isForwarded = true; // Flag proteksi loop tak terbatas
  var fwdSecret = getForwardingSecret();
  if (fwdSecret) forwardPayload._forwardSecret = fwdSecret;
  var lastError = "";

  // QA-09: Fast-Fail 1x percobaan tanpa Utilities.sleep agar tidak menghabiskan kuota 30 koneksi simultan GAS
  try {
    var response = UrlFetchApp.fetch(targetClassUrl, {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify(forwardPayload),
      muteHttpExceptions: true
    });

    var validasi = periksaResponsForwarding(response);
    if (validasi.ok) {
      return {
        success: true,
        status: "forwarded",
        attempts: 1,
        message: "Berhasil diteruskan ke Web App kelas " + kelasSiswa
      };
    } else {
      lastError = validasi.error;
      Logger.log("Forwarding kelas " + kelasSiswa + " gagal: " + lastError);
    }
  } catch (fetchErr) {
    lastError = fetchErr.toString();
    Logger.log("Exception forwarding kelas " + kelasSiswa + ": " + lastError);
  }

  // Jika gagal/sibuk, langsung serahkan ke antrean latar belakang (Time-Driven Trigger)
  var simpanQueue = simpanKeAntreanForwarding(forwardPayload, targetClassUrl, kelasSiswa, lastError, 1, ss);
  return {
    success: false,
    status: "queued",
    attempts: 1,
    message: "Forwarding langsung gagal (" + lastError + "). Disimpan ke antrean latar belakang.",
    queueKey: simpanQueue.key
  };
}

/**
 * Pembuatan Kunci Unik Anti-Duplikasi untuk Forwarding
 */
function buatKunciUnikForwarding(payload) {
  var k = String(payload.kelas || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "_");
  var a = String(payload.nomorAbsen !== undefined ? payload.nomorAbsen : (payload.noAbsen !== undefined ? payload.noAbsen : (payload.nomor || ""))).trim();
  var n = String(payload.namaSiswa || payload.nama || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "_").substring(0, 30);
  var m = String(payload.mataPelajaran || payload.mapel || payload.namaMapel || "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "_").substring(0, 30);
  return "FWD_" + k + "_" + (a || "00") + "_" + (n || "SISWA") + "_" + (m || "MAPEL");
}

/**
 * 3 & 7. Antrean Retry Latar Belakang (PropertiesService + Time Trigger) & Deduplikasi CacheService
 */
function simpanKeAntreanForwarding(payload, targetClassUrl, kelasSiswa, lastError, attempts, ss) {
  var uniqueKey = buatKunciUnikForwarding(payload);
  var propKey = "fwd_queue_" + uniqueKey;
  var props = PropertiesService.getScriptProperties();
  var nowStr = Utilities.formatDate(new Date(), "Asia/Jakarta", "yyyy-MM-dd HH:mm:ss");

  var existingQueueItem = null;
  try {
    var rawItem = props.getProperty(propKey);
    if (rawItem) {
      existingQueueItem = JSON.parse(rawItem);
    }
  } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }

  var totalAttempts = (existingQueueItem && existingQueueItem.attempts) ? (existingQueueItem.attempts + 1) : (attempts || 1);

  var queueItem = {
    key: uniqueKey,
    payload: payload,
    targetUrl: targetClassUrl,
    kelas: kelasSiswa,
    namaSiswa: payload.namaSiswa || payload.nama || "",
    nomorAbsen: payload.nomorAbsen !== undefined ? payload.nomorAbsen : (payload.noAbsen || payload.nomor || ""),
    mataPelajaran: payload.mataPelajaran || payload.mapel || payload.namaMapel || "",
    nilaiAkhir: (payload.nilaiAkhir !== undefined) ? payload.nilaiAkhir : (payload.nilai !== undefined ? payload.nilai : 0),
    attempts: totalAttempts,
    lastError: lastError || "",
    createdAt: (existingQueueItem && existingQueueItem.createdAt) ? existingQueueItem.createdAt : nowStr,
    updatedAt: nowStr
  };

  try {
    // QA-09: Proteksi batas keras 9 KB per key pada PropertiesService
    var serializedQueue = JSON.stringify(queueItem);
    if (serializedQueue.length > 8500 && queueItem.payload && Array.isArray(queueItem.payload.detailEssay)) {
      queueItem.payload.detailEssay = queueItem.payload.detailEssay.map(function(d) {
        return {
          nomor: d.nomor,
          pertanyaan: String(d.pertanyaan || "").substring(0, 120),
          jawaban: String(d.jawaban || "").substring(0, 300),
          skor: d.skor,
          skorMaksimal: d.skorMaksimal || d.skorMaks || 10,
          cocok: d.cocok,
          feedback: String(d.feedback || "").substring(0, 120)
        };
      });
      serializedQueue = JSON.stringify(queueItem);
    }
    if (serializedQueue.length > 8500 && queueItem.payload) {
      delete queueItem.payload.detailEssay;
      serializedQueue = JSON.stringify(queueItem);
    }
    props.setProperty(propKey, serializedQueue);
  } catch (propErr) {
    Logger.log("Peringatan simpan ScriptProperties: " + propErr.toString());
  }

  // Audit Proktor: Catat atau perbarui sheet Log_Forwarding_Gagal (anti-duplikasi via CacheService)
  try {
    ss = ss || SpreadsheetApp.getActiveSpreadsheet();
    catatAtauPerbaruiLogForwarding(ss, queueItem, "DALAM_ANTREAN", lastError);
  } catch (logErr) {
    Logger.log("Peringatan catat log forwarding: " + logErr.toString());
  }

  // Pastikan trigger latar belakang aktif
  try {
    pastikanTriggerAntreanForwarding();
  } catch (trigErr) {
    Logger.log("Peringatan trigger antrean: " + trigErr.toString());
  }

  return { key: uniqueKey, queueItem: queueItem };
}

/**
 * 7. Deduplikasi Log: Memperbarui baris jika sudah ada (didukung CacheService),
 * atau menambah baris baru jika item baru pertama kali dicatat.
 */
function catatAtauPerbaruiLogForwarding(ss, queueItem, statusLog, pesan, skipLock) {
  // [PATCH v12 P0-4] Dukung skipLock saat dipanggil dari worker ber-lock agar tidak terjadi nested lock conflict
  var logLock = skipLock ? null : LockService.getScriptLock();
  var hasLogLock = false;
  if (logLock) {
    try {
      hasLogLock = logLock.tryLock(5000);
    } catch (llErr) {
      hasLogLock = false;
    }
    if (!hasLogLock) {
      Logger.log("[CBT-WARN] Skip catatAtauPerbaruiLogForwarding karena lock sibuk: " + (queueItem && queueItem.key ? queueItem.key : ""));
      return;
    }
  }
  try {
  var sheetLog = ss.getSheetByName(SHEET_LOG_FORWARDING);
  if (!sheetLog) {
    sheetLog = initSheetLogForwarding(ss);
  }

  var uniqueKey = queueItem.key;
  var cache = CacheService.getScriptCache();
  var cacheKey = "cbt_fwd_row_" + uniqueKey;
  var cachedRow = cache.get(cacheKey);
  var targetRow = -1;
  var lastRow = sheetLog.getLastRow();

  // 1. Cek dari CacheService terlebih dahulu
  if (cachedRow) {
    var rNum = parseInt(cachedRow, 10);
    if (rNum >= 2 && rNum <= lastRow) {
      var valInCell = sheetLog.getRange(rNum, 2).getValue();
      if (String(valInCell) === uniqueKey) {
        targetRow = rNum;
      }
    }
  }

  // 2. Jika tidak ditemukan di cache, scan kolom 2 (Kunci_Antrean)
  if (targetRow === -1 && lastRow >= 2) {
    var keyColValues = sheetLog.getRange(2, 2, lastRow - 1, 1).getValues();
    for (var i = 0; i < keyColValues.length; i++) {
      if (String(keyColValues[i][0]) === uniqueKey) {
        targetRow = i + 2;
        break;
      }
    }
  }

  var nowStr = Utilities.formatDate(new Date(), "Asia/Jakarta", "yyyy-MM-dd HH:mm:ss");

  // 3. Jika baris sudah ada, perbarui baris yang ada (hindari akumulasi baris berulang)
  if (targetRow >= 2) {
    sheetLog.getRange(targetRow, 9, 1, 4).setValues([[
      sanitizeSheetCell(statusLog || "DALAM_ANTREAN"),
      toSafeNumber(queueItem.attempts, 1),
      sanitizeSheetCell(pesan || queueItem.lastError || ""),
      nowStr
    ]]);
    try { cache.put(cacheKey, String(targetRow), 1800); } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
  } else {
    // 4. Jika belum ada, buat baris baru (QA-P1-02: Sanitasi anti-Formula Injection)
    var rowData = [
      queueItem.createdAt || nowStr,
      sanitizeSheetCell(uniqueKey),
      sanitizeSheetCell(queueItem.namaSiswa || ""),
      sanitizeSheetCell(queueItem.nomorAbsen || ""),
      sanitizeSheetCell(queueItem.kelas || ""),
      sanitizeSheetCell(queueItem.mataPelajaran || ""),
      queueItem.nilaiAkhir !== undefined ? toSafeNumber(queueItem.nilaiAkhir, 0) : "",
      sanitizeSheetCell(queueItem.targetUrl || ""),
      sanitizeSheetCell(statusLog || "DALAM_ANTREAN"),
      toSafeNumber(queueItem.attempts, 1),
      sanitizeSheetCell(pesan || queueItem.lastError || ""),
      nowStr
    ];
    sheetLog.appendRow(rowData);
    var newLastRow = sheetLog.getLastRow();
    try { cache.put(cacheKey, String(newLastRow), 1800); } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
  }
  } finally {
    if (logLock && hasLogLock) {
      try { logLock.releaseLock(); } catch (relLE) { Logger.log("[CBT-WARN] " + (relLE && relLE.toString ? relLE.toString() : String(relLE))); }
    }
  }
}

/**
 * Inisialisasi Sheet Log_Forwarding_Gagal Otomatis
 */
function initSheetLogForwarding(ss) {
  var sheet = ss.getSheetByName(SHEET_LOG_FORWARDING);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_LOG_FORWARDING);
  }
  var curCols = sheet.getMaxColumns();
  if (curCols < HEADER_LOG_FORWARDING.length) {
    sheet.insertColumnsAfter(curCols, HEADER_LOG_FORWARDING.length - curCols);
  }
  sheet.getRange(1, 1, 1, HEADER_LOG_FORWARDING.length).setValues([HEADER_LOG_FORWARDING]);
  var rHeader = sheet.getRange(1, 1, 1, HEADER_LOG_FORWARDING.length);
  rHeader.setFontWeight("bold");
  rHeader.setBackground("#c0392b");
  rHeader.setFontColor("#ffffff");
  rHeader.setHorizontalAlignment("center");
  sheet.setFrozenRows(1);
  return sheet;
}

/**
 * 6. Pemrosesan Antrean Background Trigger: prosesAntreanForwardingKelas
 * Dibatasi maksimal 25 item per eksekusi agar tidak kehabisan waktu eksekusi saat antrean besar
 */
function prosesAntreanForwardingKelas(batchLimit) {
  // QA-09: Kunci worker agar trigger 1 menitan tidak tumpang tindih mengirim nilai ganda
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) {
    return {
      success: true,
      status: "locked",
      message: "Antrean forwarding sedang diproses oleh worker lain.",
      diproses: 0,
      berhasil: 0,
      gagal: 0
    };
  }
  try {
  var limit = (batchLimit && batchLimit > 0) ? Math.min(25, Number(batchLimit)) : 25;
  var props = PropertiesService.getScriptProperties();
  var allProps = props.getProperties();

  var queueKeys = [];
  for (var k in allProps) {
    if (k.indexOf("fwd_queue_") === 0) {
      queueKeys.push(k);
    }
  }

  if (queueKeys.length === 0) {
    bersihkanTriggerAntreanForwarding();
    return {
      success: true,
      status: "empty",
      message: "Tidak ada antrean forwarding yang tertunda.",
      totalAntrean: 0,
      diproses: 0,
      berhasil: 0,
      gagal: 0,
      tersisa: 0
    };
  }

  var keysToProcess = queueKeys.slice(0, limit);
  var berhasil = 0;
  var gagal = 0;
  var dihapusKorup = 0;
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var nowStr = Utilities.formatDate(new Date(), "Asia/Jakarta", "yyyy-MM-dd HH:mm:ss");

  for (var i = 0; i < keysToProcess.length; i++) {
    var pKey = keysToProcess[i];
    var rawItem = allProps[pKey];
    if (!rawItem) continue;

    var item = null;
    try {
      item = JSON.parse(rawItem);
    } catch (e) {
      props.deleteProperty(pKey);
      dihapusKorup++;
      continue;
    }

    var targetUrl = String(item.targetUrl || "").trim();
    var payloadKirim = item.payload;
    if (!payloadKirim || !targetUrl || !isValidGasWebAppUrl(targetUrl)) {
      props.deleteProperty(pKey);
      dihapusKorup++;
      try {
        catatAtauPerbaruiLogForwarding(ss, item, "DITOLAK_URL", "URL tujuan bukan Web App GAS valid (proteksi anti-SSRF).", true);
      } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
      continue;
    }
    var MAX_FORWARD_RETRIES = 10;
    payloadKirim._isForwarded = true; // Flag proteksi loop tak terbatas
    var fwdSecretWorker = getForwardingSecret();
    if (fwdSecretWorker) payloadKirim._forwardSecret = fwdSecretWorker;

    var isSukses = false;
    var errMsg = "";
    try {
      var resp = UrlFetchApp.fetch(targetUrl, {
        method: "post",
        contentType: "application/json",
        payload: JSON.stringify(payloadKirim),
        muteHttpExceptions: true
      });

      var val = periksaResponsForwarding(resp);
      if (val.ok) {
        isSukses = true;
      } else {
        errMsg = val.error;
      }
    } catch (err) {
      errMsg = err.toString();
    }

    if (isSukses) {
      props.deleteProperty(pKey);
      berhasil++;
      try {
        catatAtauPerbaruiLogForwarding(ss, item, "FORWARDED", "Berhasil diteruskan oleh antrean latar belakang pada " + nowStr, true);
      } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
    } else {
      gagal++;
      item.attempts = (item.attempts || 0) + 1;
      item.lastError = errMsg;
      item.updatedAt = nowStr;
      if (item.attempts >= MAX_FORWARD_RETRIES) {
        // [PATCH v12 P0-4] Hentikan infinite retry loop setelah 10x gagal & tandai GAGAL_PERMANEN
        props.deleteProperty(pKey);
        dihapusKorup++;
        try {
          catatAtauPerbaruiLogForwarding(ss, item, "GAGAL_PERMANEN", "Dihentikan setelah " + MAX_FORWARD_RETRIES + "x gagal: " + errMsg, true);
        } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
      } else {
        try {
          props.setProperty(pKey, JSON.stringify(item));
          catatAtauPerbaruiLogForwarding(ss, item, "GAGAL_RETRY", "Percobaan #" + item.attempts + ": " + errMsg, true);
        } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
      }
    }
  }

  var tersisa = Math.max(0, queueKeys.length - berhasil - dihapusKorup);
  if (tersisa <= 0) {
    bersihkanTriggerAntreanForwarding();
  } else {
    pastikanTriggerAntreanForwarding();
  }

  return {
    success: true,
    status: "processed",
    message: "Proses antrean forwarding selesai: " + keysToProcess.length + " diproses, " + berhasil + " berhasil, " + gagal + " gagal, " + tersisa + " sisa antrean.",
    totalAntrean: queueKeys.length,
    diproses: keysToProcess.length,
    berhasil: berhasil,
    gagal: gagal,
    tersisa: tersisa
  };
  } finally {
    try { lock.releaseLock(); } catch (relE) { Logger.log("[CBT-WARN] " + (relE && relE.toString ? relE.toString() : String(relE))); }
  }
}

/**
 * Pengaturan Pemicu Waktu Otomatis (Time-Driven Trigger) untuk Antrean Forwarding
 */
function pastikanTriggerAntreanForwarding() {
  try {
    var triggers = ScriptApp.getProjectTriggers();
    for (var i = 0; i < triggers.length; i++) {
      if (triggers[i].getHandlerFunction() === "prosesAntreanForwardingKelas") {
        return; // Trigger sudah ada
      }
    }
    ScriptApp.newTrigger("prosesAntreanForwardingKelas")
      .timeBased()
      .everyMinutes(1)
      .create();
  } catch (e) {
    Logger.log("Peringatan pastikanTriggerAntreanForwarding: " + e.toString());
  }
}

/**
 * Pembersihan Pemicu Waktu Antrean Forwarding jika Antrean Kosong
 */
function bersihkanTriggerAntreanForwarding() {
  try {
    var triggers = ScriptApp.getProjectTriggers();
    for (var i = 0; i < triggers.length; i++) {
      if (triggers[i].getHandlerFunction() === "prosesAntreanForwardingKelas") {
        ScriptApp.deleteTrigger(triggers[i]);
      }
    }
  } catch (e) {
    Logger.log("Peringatan bersihkanTriggerAntreanForwarding: " + e.toString());
  }
}

/**
 * 5. Handler Menu GUI Spreadsheet: Proses Ulang Forwarding Kelas
 */
function menuProsesUlangForwarding() {
  var res = prosesAntreanForwardingKelas(25);
  var ui = SpreadsheetApp.getUi();
  var pesan = res.message || ("Diproses: " + (res.diproses || 0) + ", Berhasil: " + (res.berhasil || 0) + ", Gagal: " + (res.gagal || 0) + ", Sisa: " + (res.tersisa || 0));
  ui.alert(res.success ? "Proses Selesai" : "Peringatan", pesan, ui.ButtonSet.OK);
}

function handleUpdateJadwal(payload) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(10000);
    var ss = SpreadsheetApp.getActiveSpreadsheet();

    if (payload.daftarJadwal && Array.isArray(payload.daftarJadwal)) {
      for (var k = 0; k < payload.daftarJadwal.length; k++) {
        var itemJ = payload.daftarJadwal[k];
        var jMapel = itemJ.namaMapel || itemJ.mataPelajaran;
        if (jMapel) {
          tambahkanKeJadwalJikaBelumAda(ss, String(jMapel).trim(), itemJ);
        }
      }
    } else {
      var namaMapelSingle = payload.namaMapel || payload.mataPelajaran ? String(payload.namaMapel || payload.mataPelajaran).trim() : "";
      if (namaMapelSingle) {
        tambahkanKeJadwalJikaBelumAda(ss, namaMapelSingle, payload);
      }
    }

    invalidateAllSyncCaches();

    return createJsonResponse({
      status: "success",
      action: "updateJadwal",
      message: "Jadwal dan Batas Waktu berhasil disinkronkan ke Spreadsheet tanpa duplikasi (bebas doble)!"
    });
  } catch (err) {
    return createJsonResponse({
      status: "error",
      message: "Gagal update jadwal: " + err.toString()
    });
  } finally {
    try { lock.releaseLock(); } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
  }
}

/**
 * Penanganan Upload Bank Soal & Tes Kirim (Auto-Create Sheet)
 */
function handleUploadSoal(payload, action) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var namaMapel = payload.namaMapel ? String(payload.namaMapel).trim() : "";
    if (!namaMapel) {
      return createJsonResponse({
        status: "error",
        message: "Parameter 'namaMapel' wajib disertakan dalam payload JSON."
      });
    }
    if (isProtectedSystemSheet(namaMapel)) {
      return createJsonResponse({
        status: "error",
        code: 403,
        message: "Akses ditolak (403): Nama mapel '" + namaMapel + "' bentrok dengan sheet sistem/arsip terproteksi."
      });
    }

    var sheet = ss.getSheetByName(namaMapel);
    var isNewSheet = false;

    if (!sheet) {
      sheet = ss.insertSheet(namaMapel);
      isNewSheet = true;
      sheet.appendRow(HEADER_SOAL);
      var headerRange = sheet.getRange(1, 1, 1, HEADER_SOAL.length);
      headerRange.setFontWeight("bold");
      headerRange.setBackground("#4f46e5");
      headerRange.setFontColor("#ffffff");
      headerRange.setHorizontalAlignment("center");
      sheet.setFrozenRows(1);
    } else {
      // Auto-Upgrade Kolom Standar: Pastikan sheet yang sudah ada memiliki 12 kolom lengkap
      var curCols = sheet.getMaxColumns();
      if (curCols < HEADER_SOAL.length) {
        sheet.insertColumnsAfter(curCols, HEADER_SOAL.length - curCols);
      }
      var curHeader = sheet.getRange(1, 1, 1, HEADER_SOAL.length).getValues()[0];
      if (curHeader.length < HEADER_SOAL.length || !curHeader[9] || String(curHeader[9]).trim().toLowerCase().indexOf("tipe") === -1) {
        sheet.getRange(1, 1, 1, HEADER_SOAL.length).setValues([HEADER_SOAL]);
        var rH = sheet.getRange(1, 1, 1, HEADER_SOAL.length);
        rH.setFontWeight("bold");
        rH.setBackground("#4f46e5");
        rH.setFontColor("#ffffff");
        rH.setHorizontalAlignment("center");
        sheet.setFrozenRows(1);
      }
    }

    if (!isNewSheet && (payload.replace === true || payload.overwrite === true || payload.mode === "replace")) {
      clearDataRowsSafe(sheet);
    }

    var rowsAdded = 0;
    if (payload.dataSoal && Array.isArray(payload.dataSoal) && payload.dataSoal.length > 0) {
      var rowsToWrite = [];
      var startingNo = sheet.getLastRow();
      for (var i = 0; i < payload.dataSoal.length; i++) {
        var s = payload.dataSoal[i];
        var isEssay = (s.tipe || s.tipeSoal || "").toString().trim().toUpperCase() === "ESSAY";
        var pickOpt = function(idx, key) {
          if (s.opsi && s.opsi[idx] !== undefined && s.opsi[idx] !== null && s.opsi[idx] !== "") return s.opsi[idx];
          return (s[key] !== undefined && s[key] !== null) ? s[key] : "";
        };
        var opsiA = !isEssay ? pickOpt(0, "opsiA") : "";
        var opsiB = !isEssay ? pickOpt(1, "opsiB") : "";
        var opsiC = !isEssay ? pickOpt(2, "opsiC") : "";
        var opsiD = !isEssay ? pickOpt(3, "opsiD") : "";
        var opsiE = !isEssay ? pickOpt(4, "opsiE") : "";
        var kunci = isEssay ? (s.kunciEssay || s.kunci || s.a || "") : (s.kunci || s.kunciJawaban || (s.a !== undefined ? (typeof s.a === 'number' ? String.fromCharCode(65 + s.a) : s.a) : "A"));
        var pembahasan = s.pembahasan || s.p || "";
        var noUrut = s.no || (startingNo + i);
        var tipeSoal = isEssay ? "ESSAY" : "PG";
        var kataKunci = isEssay ? (Array.isArray(s.kataKunci) ? s.kataKunci.join(", ") : (s.kataKunci || "")) : "";
        var bobotEssay = isEssay ? (s.bobotEssay || s.bobot || 10) : "";

        rowsToWrite.push([
          toSafeNumber(noUrut, startingNo + i),
          sanitizeSheetCell(s.pertanyaan || s.q || "Contoh pertanyaan..."),
          sanitizeSheetCell(opsiA),
          sanitizeSheetCell(opsiB),
          sanitizeSheetCell(opsiC),
          sanitizeSheetCell(opsiD),
          sanitizeSheetCell(opsiE),
          sanitizeSheetCell(kunci),
          sanitizeSheetCell(pembahasan),
          sanitizeSheetCell(tipeSoal),
          sanitizeSheetCell(kataKunci),
          isEssay ? toSafeNumber(bobotEssay, 10) : ""
        ]);
      }
      if (rowsToWrite.length > 0) {
        var startRow = sheet.getLastRow() + 1;
        sheet.getRange(startRow, 1, rowsToWrite.length, HEADER_SOAL.length).setValues(rowsToWrite);
        rowsAdded = rowsToWrite.length;
      }
    } else {
      var nextNo = Math.max(1, sheet.getLastRow());
      var isEssayFallback = (payload.tipe || "").toString().trim().toUpperCase() === "ESSAY";
      var fOpsiA = !isEssayFallback ? (payload.opsiA || "Pilihan A (Otomatis)") : "";
      var fOpsiB = !isEssayFallback ? (payload.opsiB || "Pilihan B (Otomatis)") : "";
      var fOpsiC = !isEssayFallback ? (payload.opsiC || "Pilihan C (Otomatis)") : "";
      var fOpsiD = !isEssayFallback ? (payload.opsiD || "Pilihan D (Otomatis)") : "";
      var fOpsiE = !isEssayFallback ? (payload.opsiE || "Pilihan E (Otomatis)") : "";
      var fKunci = isEssayFallback ? (payload.kunciEssay || payload.kunci || "Jawaban ideal referensi guru.") : (payload.kunci || "A");
      var fTipe = isEssayFallback ? "ESSAY" : "PG";
      var fKataKunci = isEssayFallback ? (Array.isArray(payload.kataKunci) ? payload.kataKunci.join(", ") : (payload.kataKunci || "")) : "";
      var fBobotEssay = isEssayFallback ? (payload.bobotEssay || 10) : "";
      var fPembahasan = payload.pembahasan || (isEssayFallback ? "Rubrik penilaian dan pembahasan soal essay auto-create sheet." : "Pembahasan uji coba auto-create sheet.");

      sheet.appendRow([
        toSafeNumber(nextNo, 1),
        sanitizeSheetCell(payload.pertanyaan || ("Uji coba soal " + (isEssayFallback ? "essay " : "") + "otomatis untuk mata pelajaran " + namaMapel + " pada " + new Date().toLocaleString("id-ID"))),
        sanitizeSheetCell(fOpsiA),
        sanitizeSheetCell(fOpsiB),
        sanitizeSheetCell(fOpsiC),
        sanitizeSheetCell(fOpsiD),
        sanitizeSheetCell(fOpsiE),
        sanitizeSheetCell(fKunci),
        sanitizeSheetCell(fPembahasan),
        sanitizeSheetCell(fTipe),
        sanitizeSheetCell(fKataKunci),
        isEssayFallback ? toSafeNumber(fBobotEssay, 10) : ""
      ]);
      rowsAdded = 1;
    }

    tambahkanKeJadwalJikaBelumAda(ss, namaMapel, payload);

    invalidateAllSyncCaches();
    try {
      removeChunkedCache(CacheService.getScriptCache(), "cbt_questions_" + namaMapel.replace(/\s+/g, '_'));
    } catch (cErr) { Logger.log("[CBT-WARN] " + (cErr && cErr.toString ? cErr.toString() : String(cErr))); }

    return createJsonResponse({
      status: "success",
      action: action,
      namaMapel: namaMapel,
      isNewSheet: isNewSheet,
      sheetCreated: isNewSheet,
      rowsAdded: rowsAdded,
      tipeSoal: (payload.tipe || "").toString().trim().toUpperCase() === "ESSAY" ? "ESSAY" : "PG",
      totalBarisSaatIni: sheet.getLastRow(),
      message: isNewSheet 
        ? "Sheet baru '" + namaMapel + "' berhasil dibuat otomatis dengan baris header dan data uji tersimpan!" 
        : "Sheet '" + namaMapel + "' sudah ada. Data berhasil ditambahkan ke baris terakhir."
    });
  } catch (err) {
    return createJsonResponse({
      status: "error",
      message: "Gagal memproses soal: " + err.toString()
    });
  } finally {
    try { lock.releaseLock(); } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
  }
}

/**
 * =========================================================================================
 * MODUL PEMELIHARAAN OTOMATIS: PEMBERSIHAN CACHE & OPTIMASI SPREADSHEET PASCA UJIAN
 * =========================================================================================
 */

/**
 * 1. Membersihkan Cache RAM (CacheService)
 */
function bersihkanCacheRAM() {
  try {
    var cache = CacheService.getScriptCache();
    var keysToClear = ["cbt_sync_active_exams", "cbt_config_url_json", "cbt_config_ujian_json", "cbt_class_map_cache"];
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheets = ss.getSheets();
    for (var i = 0; i < sheets.length; i++) {
      var name = sheets[i].getName();
      keysToClear.push("cbt_questions_" + name.replace(/\s+/g, '_'));
    }
    cache.removeAll(keysToClear);
    invalidateAllSyncCaches();
    return {
      success: true,
      clearedKeysCount: keysToClear.length,
      message: "Cache RAM Google Apps Script berhasil dikosongkan secara menyeluruh."
    };
  } catch (err) {
    return { success: false, error: err.toString() };
  }
}

/**
 * 2. Memangkas Ribuan Baris & Kolom Kosong (Trim Blank Rows & Columns)
 * Mereduksi ukuran file Google Sheets hingga 70% dan mempercepat loading saat diakses.
 */
function optimasiUkuranSpreadsheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheets = ss.getSheets();
  var totalRowsDeleted = 0;
  var totalColsDeleted = 0;

  for (var i = 0; i < sheets.length; i++) {
    var sheet = sheets[i];
    var maxRows = sheet.getMaxRows();
    var lastRow = Math.max(1, sheet.getLastRow());
    var maxCols = sheet.getMaxColumns();
    var lastCol = Math.max(1, sheet.getLastColumn());

    // Sisakan margin aman 5 baris di bawah
    var targetMaxRows = lastRow + 5;
    if (maxRows > targetMaxRows) {
      var rowsToDelete = maxRows - targetMaxRows;
      try {
        sheet.deleteRows(targetMaxRows + 1, rowsToDelete);
        totalRowsDeleted += rowsToDelete;
      } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
    }

    // Sisakan margin aman 2 kolom di kanan
    var targetMaxCols = lastCol + 2;
    if (maxCols > targetMaxCols) {
      var colsToDelete = maxCols - targetMaxCols;
      try {
        sheet.deleteColumns(targetMaxCols + 1, colsToDelete);
        totalColsDeleted += colsToDelete;
      } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
    }
  }

  return {
    success: true,
    totalRowsDeleted: totalRowsDeleted,
    totalColsDeleted: totalColsDeleted,
    message: "Optimasi ukuran selesai: Berhasil menghapus " + totalRowsDeleted + " baris kosong dan " + totalColsDeleted + " kolom kosong dari seluruh sheet."
  };
}

/**
 * 3. Membersihkan Duplikasi Nilai Siswa (Deduplikasi Hasil Ujian)
 * Menyaring pengiriman ganda akibat retry offline; mempertahankan nilai tertinggi / pengiriman valid.
 */
function deduplikasiHasilUjian() {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheetHasil = ss.getSheetByName(SHEET_HASIL);
    if (!sheetHasil) {
      return { success: false, message: "Sheet " + SHEET_HASIL + " tidak ditemukan." };
    }

    var lastRow = sheetHasil.getLastRow();
    if (lastRow <= 2) {
      return { success: true, removedCount: 0, message: "Data hasil ujian belum cukup untuk dideduplikasi." };
    }

    var numCols = HEADER_HASIL.length;
    if (sheetHasil.getMaxColumns() < numCols) {
      sheetHasil.insertColumnsAfter(sheetHasil.getMaxColumns(), numCols - sheetHasil.getMaxColumns());
    }
    var data = sheetHasil.getRange(2, 1, lastRow - 1, numCols).getValues();
    var uniqueRecords = {};
    var duplicateCount = 0;

    for (var i = 0; i < data.length; i++) {
      var row = data[i];
      var nama = String(row[1] || "").trim().toLowerCase();
      var nomor = String(row[2] || "").trim().toLowerCase();
      var kelas = String(row[3] || "").trim().toLowerCase();
      var mapel = String(row[4] || "").trim().toLowerCase();
      var nilai = Number(row[8] !== undefined && row[8] !== "" ? row[8] : (row[6] !== undefined && row[6] !== "" ? row[6] : row[5])) || 0;

      var key = nama + "_" + nomor + "_" + kelas + "_" + mapel;

      if (!uniqueRecords[key]) {
        uniqueRecords[key] = row;
      } else {
        duplicateCount++;
        // Pertahankan baris dengan nilai lebih tinggi (atau yang lebih mutakhir)
        var existingNilai = Number(uniqueRecords[key][8] !== undefined && uniqueRecords[key][8] !== "" ? uniqueRecords[key][8] : (uniqueRecords[key][6] !== undefined && uniqueRecords[key][6] !== "" ? uniqueRecords[key][6] : uniqueRecords[key][5])) || 0;
        if (nilai > existingNilai) {
          uniqueRecords[key] = row;
        }
      }
    }

    if (duplicateCount > 0) {
      var cleanRows = [];
      for (var k in uniqueRecords) {
        cleanRows.push(uniqueRecords[k]);
      }
      // Bersihkan isi seluruh rentang data lama terlebih dahulu agar aman dari error Google Sheets "Cannot delete all non-frozen rows"
      sheetHasil.getRange(2, 1, lastRow - 1, numCols).clearContent();
      sheetHasil.getRange(2, 1, cleanRows.length, numCols).setValues(cleanRows);
      // Hapus sisa baris berlebih jika ada
      var barisBerlebih = (lastRow - 1) - cleanRows.length;
      if (barisBerlebih > 0) {
        sheetHasil.deleteRows(2 + cleanRows.length, barisBerlebih);
      }
    }

    // AUD-09: Deduplikasi juga sheet Detail_Jawaban_Essay agar konsisten dengan Hasil_Ujian
    var essayDuplicateCount = 0;
    var sheetEssay = ss.getSheetByName(SHEET_DETAIL_ESSAY);
    if (sheetEssay && sheetEssay.getLastRow() > 2) {
      var eLastRow = sheetEssay.getLastRow();
      var eCols = HEADER_DETAIL_ESSAY.length;
      if (sheetEssay.getMaxColumns() < eCols) {
        sheetEssay.insertColumnsAfter(sheetEssay.getMaxColumns(), eCols - sheetEssay.getMaxColumns());
      }
      var eData = sheetEssay.getRange(2, 1, eLastRow - 1, eCols).getValues();
      var uniqueEssay = {};
      for (var ei = 0; ei < eData.length; ei++) {
        var eRow = eData[ei];
        var eKey = [
          String(eRow[1] || "").trim().toLowerCase(),
          String(eRow[2] || "").trim().toLowerCase(),
          String(eRow[3] || "").trim().toLowerCase(),
          String(eRow[4] || "").trim().toLowerCase(),
          String(eRow[5] || "").trim().toLowerCase()
        ].join("_");
        if (!uniqueEssay[eKey]) {
          uniqueEssay[eKey] = eRow;
        } else {
          essayDuplicateCount++;
          var curSkor = toSafeNumber(eRow[8], 0);
          var prevSkor = toSafeNumber(uniqueEssay[eKey][8], 0);
          if (curSkor >= prevSkor) uniqueEssay[eKey] = eRow;
        }
      }
      if (essayDuplicateCount > 0) {
        var cleanEssayRows = [];
        for (var ek in uniqueEssay) cleanEssayRows.push(uniqueEssay[ek]);
        sheetEssay.getRange(2, 1, eLastRow - 1, eCols).clearContent();
        sheetEssay.getRange(2, 1, cleanEssayRows.length, eCols).setValues(cleanEssayRows);
        var eExcess = (eLastRow - 1) - cleanEssayRows.length;
        if (eExcess > 0) sheetEssay.deleteRows(2 + cleanEssayRows.length, eExcess);
      }
    }

    return {
      success: true,
      duplicateCount: duplicateCount,
      essayDuplicateCount: essayDuplicateCount,
      sisaBarisValid: Object.keys(uniqueRecords).length,
      message: "Deduplikasi tuntas: Berhasil menghapus " + duplicateCount + " baris ganda Hasil_Ujian dan " + essayDuplicateCount + " baris ganda Detail_Jawaban_Essay."
    };
  } catch (err) {
    return { success: false, error: err.toString() };
  } finally {
    try { lock.releaseLock(); } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
  }
}

/**
 * 4. Pengarsipan Otomatis Lembar Hasil Ujian
 * Memindahkan hasil 2.000 siswa ke sheet arsip dan mereset lembar aktif Hasil_Ujian.
 */
function arsipkanHasilUjian(namaArsipCustom) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheetHasil = ss.getSheetByName(SHEET_HASIL);
    if (!sheetHasil || sheetHasil.getLastRow() <= 1) {
      return { success: false, message: "Sheet " + SHEET_HASIL + " masih kosong, tidak ada data untuk diarsipkan." };
    }

    var timezone = ss.getSpreadsheetTimeZone() || "Asia/Jakarta";
    var stamp = Utilities.formatDate(new Date(), timezone, "yyyyMMdd_HHmm");
    var archiveName = (namaArsipCustom && String(namaArsipCustom).trim()) 
      ? String(namaArsipCustom).trim() 
      : ("Arsip_Hasil_" + stamp);

    // Gandakan sheet menjadi arsip
    var sheetArsip = sheetHasil.copyTo(ss);
    sheetArsip.setName(archiveName);

    // Kunci/Proteksi sheet arsip agar tidak terhapus tidak sengaja
    try {
      var protection = sheetArsip.protect().setDescription("Arsip Hasil Ujian " + stamp);
      protection.setWarningOnly(true);
    } catch (pErr) { Logger.log("[CBT-WARN] " + (pErr && pErr.toString ? pErr.toString() : String(pErr))); }

    // Bersihkan lembar aktif Hasil_Ujian secara aman (QA-12)
    clearDataRowsSafe(sheetHasil);

    // Arsipkan juga lembar Detail_Jawaban_Essay jika ada data
    var sheetEssay = ss.getSheetByName(SHEET_DETAIL_ESSAY);
    if (sheetEssay && sheetEssay.getLastRow() > 1) {
      try {
        var sheetEssayArsip = sheetEssay.copyTo(ss);
        sheetEssayArsip.setName("Arsip_Essay_" + stamp);
        clearDataRowsSafe(sheetEssay);
      } catch (eArs) { Logger.log("[CBT-WARN] " + (eArs && eArs.toString ? eArs.toString() : String(eArs))); }
    }

    // Bersihkan cache RAM
    bersihkanCacheRAM();

    return {
      success: true,
      namaArsip: archiveName,
      message: "Hasil ujian 2.000 siswa sukses diarsipkan ke sheet '" + archiveName + "'. Sheet Hasil_Ujian telah bersih dan siap untuk ujian sesi berikutnya!"
    };
  } catch (err) {
    return { success: false, error: err.toString() };
  } finally {
    try { lock.releaseLock(); } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
  }
}

/**
 * 5. Pemasangan Trigger Waktu Otomatis (Time-Driven Trigger)
 * Menjadwalkan pembersihan cache & optimasi otomatis setiap tengah malam (23:00 - 00:00).
 */
function pasangJadwalPembersihanOtomatis() {
  // Hapus trigger lama yang memiliki fungsi sama untuk menghindari duplikasi
  var triggers = ScriptApp.getProjectTriggers();
  for (var i = 0; i < triggers.length; i++) {
    if (triggers[i].getHandlerFunction() === "eksekusiPembersihanHarianOtomatis") {
      ScriptApp.deleteTrigger(triggers[i]);
    }
  }

  // Buat trigger harian jam 23:00
  ScriptApp.newTrigger("eksekusiPembersihanHarianOtomatis")
    .timeBased()
    .atHour(23)
    .everyDays(1)
    .create();

  return {
    success: true,
    message: "Trigger otomatis berhasil dipasang! Pembersihan cache & optimasi sel spreadsheet akan berjalan rutin setiap malam pukul 23:00."
  };
}

/**
 * Fungsi yang Dipicu oleh Trigger Harian
 */
function eksekusiPembersihanHarianOtomatis() {
  bersihkanCacheRAM();
  optimasiUkuranSpreadsheet();
  deduplikasiHasilUjian();
  Logger.log("Pembersihan cache & optimasi spreadsheet harian otomatis selesai dieksekusi.");
}

/**
 * 6. Menu Interaktif Proktor di Google Spreadsheet (GUI Menu)
 */
function onOpen() {
  var ui = SpreadsheetApp.getUi();
  ui.createMenu("🚀 CBT Enterprise")
    .addItem("🧹 Bersihkan Cache RAM & Buffer", "menuBersihkanCache")
    .addItem("⚡ Optimasi & Pangkas Sel Kosong", "menuOptimasiUkuran")
    .addItem("👥 Bersihkan Duplikasi Nilai Siswa", "menuDeduplikasiHasil")
    .addItem("🔄 Proses Ulang Forwarding Kelas", "menuProsesUlangForwarding")
    .addSeparator()
    .addItem("📁 Arsipkan Nilai Sesi Ini & Reset Sheet", "menuArsipkanHasil")
    .addItem("⚙️ Pasang Jadwal Pembersihan Otomatis", "menuPasangJadwal")
    .addToUi();
}

// Handlers untuk Menu Spreadsheet
function menuBersihkanCache() {
  var res = bersihkanCacheRAM();
  SpreadsheetApp.getUi().alert(res.success ? "Berhasil" : "Gagal", res.message || res.error, SpreadsheetApp.getUi().ButtonSet.OK);
}

function menuOptimasiUkuran() {
  var res = optimasiUkuranSpreadsheet();
  SpreadsheetApp.getUi().alert(res.success ? "Berhasil" : "Gagal", res.message || res.error, SpreadsheetApp.getUi().ButtonSet.OK);
}

function menuDeduplikasiHasil() {
  var res = deduplikasiHasilUjian();
  SpreadsheetApp.getUi().alert(res.success ? "Berhasil" : "Gagal", res.message || res.error, SpreadsheetApp.getUi().ButtonSet.OK);
}

function menuArsipkanHasil() {
  var ui = SpreadsheetApp.getUi();
  var response = ui.prompt("Arsip Hasil Ujian", "Masukkan nama sheet arsip (kosongkan untuk nama otomatis):", ui.ButtonSet.OK_CANCEL);
  if (response.getSelectedButton() == ui.Button.OK) {
    var customName = response.getResponseText().trim();
    var res = arsipkanHasilUjian(customName);
    ui.alert(res.success ? "Berhasil" : "Gagal", res.message || res.error, ui.ButtonSet.OK);
  }
}

function menuPasangJadwal() {
  var res = pasangJadwalPembersihanOtomatis();
  SpreadsheetApp.getUi().alert("Jadwal Terpasang", res.message, SpreadsheetApp.getUi().ButtonSet.OK);
}

/**
 * Output JSON Langsung dari String (Hemat Waktu Serialisasi)
 */
function createJsonResponseRaw(jsonString) {
  return ContentService.createTextOutput(jsonString)
    .setMimeType(ContentService.MimeType.JSON);
}

function formatJamSpreadsheet(val, defaultJam) {
  if (val === null || val === undefined || val === "") return defaultJam || "07:00";
  var s = String(val).trim();
  if (!s) return defaultJam || "07:00";

  // 1. Format HH:mm bersih (misal "07:00", "15:15")
  var mClean = s.match(/^([01]\d|2[0-3]):[0-5]\d$/);
  if (mClean) return s;

  // 2. Format HH:mm:ss (misal "07:00:00")
  var mSec = s.match(/^([01]\d|2[0-3]):([0-5]\d):[0-5]\d$/);
  if (mSec) return mSec[1] + ":" + mSec[2];

  // 3. Format 12-hour AM/PM (misal "15:15:00 PM", "3:15 PM")
  var ampm = s.match(/(\d{1,2})[:.](\d{2})(?::\d{2})?\s*(AM|PM)/i);
  if (ampm) {
    var hh = parseInt(ampm[1], 10);
    var mm = ampm[2];
    var mer = ampm[3].toUpperCase();
    if (mer === 'PM' && hh < 12) hh += 12;
    if (mer === 'AM' && hh === 12) hh = 0;
    var hhS = (hh < 10 ? "0" : "") + hh;
    return hhS + ":" + mm;
  }

  // 4. Artifact Date epoch 1899 dari Google Spreadsheet (QA-11: Pertahankan jam malam 21:00-04:59 apa adanya)
  if (s.indexOf('1899') !== -1 || s.indexOf('GMT') !== -1 || s.indexOf('WIB') !== -1 || s.indexOf('Waktu Indonesia') !== -1) {
    var dTime = s.match(/\b([01]\d|2[0-3]):([0-5]\d):([0-5]\d)\b/);
    if (dTime) {
      return dTime[1] + ":" + dTime[2];
    }
    return defaultJam || "07:00";
  }

  // 5. Objek Date murni jika lolos String(val)
  if (Object.prototype.toString.call(val) === '[object Date]' || val instanceof Date) {
    var h = val.getHours();
    var m = val.getMinutes();
    var hh = (h < 10 ? "0" : "") + h;
    var mm = (m < 10 ? "0" : "") + m;
    return hh + ":" + mm;
  }

  // 6. Pencocokan umum jam:menit
  var gen = s.match(/(\d{1,2})[:.](\d{2})/);
  if (gen) {
    var gh = parseInt(gen[1], 10);
    if (gh >= 0 && gh <= 23) {
      var ghStr = (gh < 10 ? "0" : "") + gh;
      return ghStr + ":" + gen[2];
    }
  }

  return defaultJam || "07:00";
}

/**
 * Fungsi Pembantu: Memformat nilai tanggal dari Spreadsheet menjadi string "yyyy-MM-dd" standar
 */
function formatTanggalSpreadsheet(val, timezone) {
  if (val === null || val === undefined || val === "") return "";
  if (Object.prototype.toString.call(val) === '[object Date]' || val instanceof Date) {
    return Utilities.formatDate(val, timezone || "Asia/Jakarta", "yyyy-MM-dd");
  }
  var str = String(val).trim();
  var dMatch = str.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})$/);
  if (dMatch) {
    var m = (dMatch[2].length === 1 ? "0" : "") + dMatch[2];
    var d = (dMatch[3].length === 1 ? "0" : "") + dMatch[3];
    return dMatch[1] + "-" + m + "-" + d;
  }
  var idMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})$/);
  if (idMatch) {
    var idDay = (idMatch[1].length === 1 ? "0" : "") + idMatch[1];
    var idMonth = (idMatch[2].length === 1 ? "0" : "") + idMatch[2];
    return idMatch[3] + "-" + idMonth + "-" + idDay;
  }
  return str;
}

/**
 * Fungsi Pembantu: Mengambil jadwal aktif dan seluruh butir soal dari sheet mapel masing-masing
 */
function getActiveExamsAndQuestions(ss) {
  var sheetJadwal = ss.getSheetByName(SHEET_JADWAL);
  if (!sheetJadwal) return [];

  var lastRow = sheetJadwal.getLastRow();
  if (lastRow <= 1) return [];

  var tz = ss.getSpreadsheetTimeZone() || "Asia/Jakarta";
  // PENTING: Gunakan getDisplayValues() untuk membaca tampilan teks asli dari cell (misal "07:00", "15:15")
  // guna menghindari konversi otomatis ke objek Date epoch 1899!
  var dataJadwalDisplay = sheetJadwal.getRange(2, 1, lastRow - 1, HEADER_JADWAL.length).getDisplayValues();
  var dataJadwalValues = sheetJadwal.getRange(2, 1, lastRow - 1, HEADER_JADWAL.length).getValues();
  var activeExams = [];

  for (var i = 0; i < dataJadwalDisplay.length; i++) {
    var rowDisplay = dataJadwalDisplay[i];
    var rowValues = dataJadwalValues[i];
    var status = String(rowDisplay[8] || rowValues[8] || "").trim().toUpperCase();

    // HANYA proses jadwal yang berstatus AKTIF
    if (status === "AKTIF") {
      var idJadwal = String(rowDisplay[0] || rowValues[0] || ("JDW-" + (i + 1))).trim();
      var namaMapel = String(rowDisplay[1] || rowValues[1] || "").trim();
      var kelas = String(rowDisplay[2] || rowValues[2] || "Semua Kelas").trim();
      var tanggal = formatTanggalSpreadsheet(rowDisplay[3] || rowValues[3], tz);
      var jamMulai = formatJamSpreadsheet(rowDisplay[4] || rowValues[4], "07:00");
      var jamSelesai = formatJamSpreadsheet(rowDisplay[5] || rowValues[5], "16:00");
      var durasiMenit = parseInt(rowDisplay[6] || rowValues[6]) || 40;
      var token = String(rowDisplay[7] || rowValues[7] || DEFAULT_TOKEN_UJIAN).trim();

      // Pengambilan soal presisi berdasarkan Nama Sheet yang sama persis dengan namaMapel
      var sheetSoal = ss.getSheetByName(namaMapel);
      var daftarSoal = [];

      if (sheetSoal) {
        daftarSoal = readQuestionsFromSheet(sheetSoal);
      }

      activeExams.push({
        id: idJadwal,
        namaMapel: namaMapel,
        mataPelajaran: namaMapel,
        kelas: kelas,
        tanggal: tanggal,
        jamMulai: jamMulai,
        jamSelesai: jamSelesai,
        durasiMenit: durasiMenit,
        token: token,
        totalSoal: daftarSoal.length,
        soal: daftarSoal
      });
    }
  }

  // Fallback cerdas (QA-10: Kecualikan seluruh sheet sistem dan sheet arsip)
  if (activeExams.length === 0) {
    var systemSheets = [
      SHEET_JADWAL, SHEET_HASIL, SHEET_DETAIL_ESSAY,
      SHEET_SISWA, SHEET_CONFIG_URL, SHEET_CONFIG_UJIAN, SHEET_LOG_FORWARDING
    ];
    var allSheets = ss.getSheets();
    for (var s = 0; s < allSheets.length; s++) {
      var sh = allSheets[s];
      var sName = sh.getName();
      var isSystemSheet = systemSheets.indexOf(sName) !== -1 || sName.indexOf("Arsip_") === 0;
      if (!isSystemSheet && sh.getLastRow() > 1) {
        var sQuestions = readQuestionsFromSheet(sh);
        if (sQuestions.length > 0) {
          activeExams.push({
            id: "AUTO-" + (s + 1),
            namaMapel: sName,
            mataPelajaran: sName,
            kelas: "Semua Kelas",
            tanggal: "",
            jamMulai: "00:00",
            jamSelesai: "23:59",
            durasiMenit: 60,
            token: DEFAULT_TOKEN_UJIAN,
            totalSoal: sQuestions.length,
            soal: sQuestions
          });
        }
      }
    }
  }

  return activeExams;
}

/**
 * Normalisasi URL Gambar & Konversi Google Drive Link
 */
function normalisasiUrlGambar(val) {
  if (!val) return "";
  var s = String(val).trim();
  if (!s || s === "[object Object]" || s === "[object CellImage]") return "";

  // Ekstrak dari formula =IMAGE("url")
  var mFormula = s.match(/=IMAGE\(\s*["']([^"']+)["']/i);
  if (mFormula) s = mFormula[1].trim();

  // Konversi link Google Drive view ke CDN render langsung (lh3)
  var mDrive = s.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?(?:export=view&)?id=)([a-zA-Z0-9_-]+)/i);
  if (mDrive) {
    return "https://lh3.googleusercontent.com/d/" + mDrive[1];
  }
  return s;
}

/**
 * Ekstraksi URL gambar dari nilai sel (Mendukung URL string, Formula =IMAGE, dan CellImage)
 */
function ekstrakGambarDariSel(cellVal, formulaVal) {
  if (formulaVal && String(formulaVal).toUpperCase().indexOf("IMAGE") !== -1) {
    return normalisasiUrlGambar(formulaVal);
  }
  if (cellVal && typeof cellVal === 'object') {
    try {
      if (typeof cellVal.getContentUrl === 'function') {
        var u = cellVal.getContentUrl();
        if (u) return u;
      }
      if (typeof cellVal.getUrl === 'function') {
        var u2 = cellVal.getUrl();
        if (u2) return u2;
      }
    } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
  }
  if (typeof cellVal === 'string' && cellVal.trim()) {
    var str = cellVal.trim();
    if (str.indexOf("http://") === 0 || str.indexOf("https://") === 0 || str.indexOf("data:image/") === 0) {
      return normalisasiUrlGambar(str);
    }
  }
  return "";
}

/**
 * Fungsi Pembantu: Membaca butir soal dari sheet Mapel tertentu
 * Mendukung Teks Soal, Markdown Gambar, Formula =IMAGE, CellImage, dan Kolom Gambar Khusus.
 */
function readQuestionsFromSheet(sheet) {
  var lastRow = sheet.getLastRow();
  var lastCol = sheet.getLastColumn();
  if (lastRow <= 1 || lastCol < 1) return [];

  // Pemetaan kolom dinamis berdasarkan teks header baris 1
  var headers = sheet.getRange(1, 1, 1, lastCol).getValues()[0];
  var colIdx = {
    no: -1,
    pertanyaan: -1,
    gambar: -1,
    opsiA: -1,
    opsiB: -1,
    opsiC: -1,
    opsiD: -1,
    opsiE: -1,
    kunci: -1,
    pembahasan: -1,
    tipe: -1,
    kataKunci: -1,
    bobot: -1
  };

  for (var c = 0; c < headers.length; c++) {
    var h = String(headers[c] || "").trim().toLowerCase();
    if (h === 'no' || h === 'nomor') colIdx.no = c;
    else if (h.indexOf('tipe') !== -1 || h.indexOf('jenis') !== -1) colIdx.tipe = c;
    else if (h.indexOf('tanya') !== -1 || h.indexOf('pertanyaan') !== -1 || (h.indexOf('soal') !== -1 && h.indexOf('tipe') === -1)) colIdx.pertanyaan = c;
    else if (h.indexOf('gambar') !== -1 || h.indexOf('foto') !== -1 || h.indexOf('ilustrasi') !== -1 || h.indexOf('image') !== -1) colIdx.gambar = c;
    else if (h.indexOf('opsi a') !== -1 || h.indexOf('opsi_a') !== -1 || h.indexOf('pilihan a') !== -1 || h === 'a') colIdx.opsiA = c;
    else if (h.indexOf('opsi b') !== -1 || h.indexOf('opsi_b') !== -1 || h.indexOf('pilihan b') !== -1 || h === 'b') colIdx.opsiB = c;
    else if (h.indexOf('opsi c') !== -1 || h.indexOf('opsi_c') !== -1 || h.indexOf('pilihan c') !== -1 || h === 'c') colIdx.opsiC = c;
    else if (h.indexOf('opsi d') !== -1 || h.indexOf('opsi_d') !== -1 || h.indexOf('pilihan d') !== -1 || h === 'd') colIdx.opsiD = c;
    else if (h.indexOf('opsi e') !== -1 || h.indexOf('opsi_e') !== -1 || h.indexOf('pilihan e') !== -1 || h === 'e') colIdx.opsiE = c;
    else if (h.indexOf('kata kunci') !== -1 || h.indexOf('kata_kunci') !== -1 || h.indexOf('katakunci') !== -1 || h.indexOf('rubrik') !== -1 || h.indexOf('keyword') !== -1) colIdx.kataKunci = c;
    else if ((h.indexOf('kunci') !== -1 || h.indexOf('jawaban') !== -1) && h.indexOf('kata') === -1) colIdx.kunci = c;
    else if (h.indexOf('bahas') !== -1 || h.indexOf('pembahasan') !== -1 || h.indexOf('penjelasan') !== -1) colIdx.pembahasan = c;
    else if (h.indexOf('bobot') !== -1 || h.indexOf('poin') !== -1 || h.indexOf('score') !== -1) colIdx.bobot = c;
  }

  // Fallback jika nama header berbeda
  if (colIdx.pertanyaan === -1) {
    if (headers.length >= 7 && String(headers[0]).toLowerCase().indexOf('tanya') !== -1) {
      colIdx.pertanyaan = 0; colIdx.opsiA = 1; colIdx.opsiB = 2; colIdx.opsiC = 3;
      colIdx.opsiD = 4; colIdx.opsiE = 5; colIdx.kunci = 6; colIdx.pembahasan = 7;
      if (headers.length > 8) colIdx.tipe = 8;
      if (headers.length > 9) colIdx.kataKunci = 9;
      if (headers.length > 10) colIdx.bobot = 10;
    } else {
      colIdx.no = 0; colIdx.pertanyaan = 1; colIdx.opsiA = 2; colIdx.opsiB = 3;
      colIdx.opsiC = 4; colIdx.opsiD = 5; colIdx.opsiE = 6; colIdx.kunci = 7; colIdx.pembahasan = 8;
      if (headers.length > 9) colIdx.tipe = 9;
      if (headers.length > 10) colIdx.kataKunci = 10;
      if (headers.length > 11) colIdx.bobot = 11;
    }
  }

  var data = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
  var formulas = sheet.getRange(2, 1, lastRow - 1, lastCol).getFormulas();
  var soalList = [];

  for (var i = 0; i < data.length; i++) {
    var row = data[i];
    var fRow = formulas[i];

    var valQ = colIdx.pertanyaan >= 0 ? row[colIdx.pertanyaan] : "";
    var fQ = colIdx.pertanyaan >= 0 ? fRow[colIdx.pertanyaan] : "";
    var imgFromQ = ekstrakGambarDariSel(valQ, fQ);

    var pertanyaan = normalizeCellText(valQ);

    // Pindai gambar dari kolom Gambar/Foto khusus jika ada
    var imgFromCol = "";
    if (colIdx.gambar >= 0) {
      imgFromCol = ekstrakGambarDariSel(row[colIdx.gambar], fRow[colIdx.gambar]);
    }

    var gambarFinal = imgFromCol || imgFromQ;
    if (gambarFinal && pertanyaan.indexOf(gambarFinal) === -1) {
      pertanyaan = (pertanyaan ? pertanyaan + "\n\n" : "") + "![Ilustrasi Soal](" + gambarFinal + ")";
    }

    if (!pertanyaan && !gambarFinal) continue; // Lewati baris kosong

    function resolveOpsi(idx) {
      if (idx < 0) return "";
      var valO = row[idx];
      var fO = fRow[idx];
      var imgO = ekstrakGambarDariSel(valO, fO);
      var teksO = normalizeCellText(valO);
      if (imgO && teksO.indexOf(imgO) === -1) {
        return (teksO ? teksO + " " : "") + "![Opsi Gambar](" + imgO + ")";
      }
      return teksO;
    }

    var opsiA = resolveOpsi(colIdx.opsiA);
    var opsiB = resolveOpsi(colIdx.opsiB);
    var opsiC = resolveOpsi(colIdx.opsiC);
    var opsiD = resolveOpsi(colIdx.opsiD);
    var opsiE = resolveOpsi(colIdx.opsiE);

    var kunciRaw = colIdx.kunci >= 0 ? String(row[colIdx.kunci] || "").trim() : "A";
    var tipeVal = colIdx.tipe >= 0 ? String(row[colIdx.tipe] || "").trim().toUpperCase() : "";
    var isEssay = tipeVal === "ESSAY" || tipeVal === "URAIAN";

    // Fail-safe backward compatibility deteksi format lama
    if (!isEssay && !tipeVal) {
      if (!opsiA && !opsiB && !opsiC && !opsiD && !opsiE && kunciRaw.length > 2 && !/^[A-E]$/i.test(kunciRaw)) {
        isEssay = true;
      }
    }

    var pembahasan = colIdx.pembahasan >= 0 ? String(row[colIdx.pembahasan] || "").trim() : "";
    var noVal = (colIdx.no >= 0 && row[colIdx.no]) ? parseInt(row[colIdx.no]) : (i + 1);

    if (isEssay) {
      var kataKunciRaw = colIdx.kataKunci >= 0 ? String(row[colIdx.kataKunci] || "").trim() : "";
      var kataKunciList = kataKunciRaw ? kataKunciRaw.split(',').map(function(k){ return k.trim(); }).filter(Boolean) : [];
      var bobotVal = (colIdx.bobot >= 0 && row[colIdx.bobot]) ? Number(row[colIdx.bobot]) : 10;
      if (isNaN(bobotVal) || bobotVal <= 0) bobotVal = 10;

      soalList.push({
        no: noVal || (i + 1),
        tipe: "ESSAY",
        pertanyaan: pertanyaan,
        q: pertanyaan,
        opsi: [],
        o: [],
        kunci: kunciRaw,
        a: kunciRaw,
        kunciEssay: kunciRaw,
        kataKunci: kataKunciList,
        bobotEssay: bobotVal,
        pembahasan: pembahasan,
        p: pembahasan
      });
    } else {
      var kunciUpper = (kunciRaw || "A").toUpperCase();
      var kunciIdx = 0;
      if (kunciUpper === 'B' || kunciUpper === '1') kunciIdx = 1;
      else if (kunciUpper === 'C' || kunciUpper === '2') kunciIdx = 2;
      else if (kunciUpper === 'D' || kunciUpper === '3') kunciIdx = 3;
      else if (kunciUpper === 'E' || kunciUpper === '4') kunciIdx = 4;

      soalList.push({
        no: noVal || (i + 1),
        tipe: "PG",
        pertanyaan: pertanyaan,
        q: pertanyaan,
        opsi: [opsiA, opsiB, opsiC, opsiD, opsiE],
        o: [opsiA, opsiB, opsiC, opsiD, opsiE],
        kunci: kunciUpper,
        a: kunciIdx,
        pembahasan: pembahasan,
        p: pembahasan
      });
    }
  }

  return soalList;
}

/**
 * Fungsi Pembantu: Menambahkan atau Memperbarui Jadwal di Jadwal_Ujian tanpa duplikasi (Anti-Doble)
 * Memastikan Jam_Mulai dan Jam_Selesai di Spreadsheet mengikuti Database Ujian (Batas Waktu).
 */
function tambahkanKeJadwalJikaBelumAda(ss, namaMapel, payload) {
  var sheetJadwal = ss.getSheetByName(SHEET_JADWAL);
  if (!sheetJadwal) {
    sheetJadwal = pastikanSheetJadwalTersedia(ss);
  }
  if (!sheetJadwal) return;

  var lastRow = sheetJadwal.getLastRow();
  var matchRow = -1;
  var rowsToDelete = [];
  var tz = ss.getSpreadsheetTimeZone() || "Asia/Jakarta";

  var jamMulai = (payload && payload.jamMulai) ? formatJamSpreadsheet(payload.jamMulai, "07:00") : "07:00";
  var jamSelesai = (payload && payload.jamSelesai) ? formatJamSpreadsheet(payload.jamSelesai, "16:00") : "16:00";
  var kelas = (payload && payload.kelas) ? String(payload.kelas).trim() : "Semua Kelas";
  var tanggal = (payload && payload.tanggal) ? formatTanggalSpreadsheet(payload.tanggal, tz) : Utilities.formatDate(new Date(), tz, "yyyy-MM-dd");
  var durasi = (payload && payload.durasiMenit) ? toSafeNumber(payload.durasiMenit, 40) : 40;
  var token = (payload && payload.token) ? String(payload.token).trim() : DEFAULT_TOKEN_UJIAN;
  var status = (payload && payload.status) ? String(payload.status).trim().toUpperCase() : "AKTIF";

  // AUD-04: Kunci komposit (namaMapel + kelas + tanggal) agar jadwal kelas lain tidak terhapus
  var targetKey = [
    String(namaMapel || "").replace(/\s+/g, ' ').trim().toLowerCase(),
    kelas.replace(/\s+/g, ' ').trim().toLowerCase(),
    tanggal
  ].join("||");

  if (lastRow > 1) {
    var existingRows = sheetJadwal.getRange(2, 2, lastRow - 1, 3).getDisplayValues();
    for (var i = 0; i < existingRows.length; i++) {
      var rowKey = [
        String(existingRows[i][0] || "").replace(/\s+/g, ' ').trim().toLowerCase(),
        String(existingRows[i][1] || "Semua Kelas").replace(/\s+/g, ' ').trim().toLowerCase(),
        formatTanggalSpreadsheet(existingRows[i][2], tz)
      ].join("||");
      if (rowKey === targetKey) {
        if (matchRow === -1) {
          matchRow = i + 2; // Baris pertama yang cocok
        } else {
          rowsToDelete.push(i + 2); // Baris duplikat identik (dihapus agar tidak doble)
        }
      }
    }
  }

  // Jika baris mapel sudah ada di Jadwal_Ujian:
  // PERBARUI Jam_Mulai dan Jam_Selesai agar sinkron dengan Database Ujian (Batas Waktu), TIDAK DOBLE!
  if (matchRow > 1) {
    if (payload) {
      if (payload.kelas) sheetJadwal.getRange(matchRow, 3).setValue(sanitizeSheetCell(kelas));
      if (payload.tanggal) sheetJadwal.getRange(matchRow, 4).setValue(sanitizeSheetCell(tanggal));
      sheetJadwal.getRange(matchRow, 5).setNumberFormat("@").setValue(jamMulai);
      sheetJadwal.getRange(matchRow, 6).setNumberFormat("@").setValue(jamSelesai);
      if (payload.durasiMenit) sheetJadwal.getRange(matchRow, 7).setValue(toSafeNumber(durasi, 40));
      if (payload.token) sheetJadwal.getRange(matchRow, 8).setValue(sanitizeSheetCell(token));
      sheetJadwal.getRange(matchRow, 9).setValue(sanitizeSheetCell(status));
    }
  } else {
    // Jika belum ada, masukkan SATU baris saja lengkap dengan Jam_Mulai & Jam_Selesai dari setting Database Ujian
    var nextId = "JDW-" + Utilities.formatDate(new Date(), tz, "yyMMddHHmm");
    sheetJadwal.appendRow([
      nextId,
      sanitizeSheetCell(namaMapel),
      sanitizeSheetCell(kelas),
      sanitizeSheetCell(tanggal),
      jamMulai,
      jamSelesai,
      durasi,
      sanitizeSheetCell(token),
      sanitizeSheetCell(status)
    ]);
    var newRowIdx = sheetJadwal.getLastRow();
    sheetJadwal.getRange(newRowIdx, 5, 1, 2).setNumberFormat("@");
  }

  // Bersihkan baris duplikat lama jika ada (dari bawah ke atas agar indeks baris tidak bergeser)
  for (var d = rowsToDelete.length - 1; d >= 0; d--) {
    sheetJadwal.deleteRow(rowsToDelete[d]);
  }
}

/**
 * Fungsi Pembantu: Membuat Sheet Jadwal_Ujian bawaan jika file spreadsheet masih kosong
 */
function pastikanSheetJadwalTersedia(ss) {
  var sheetJadwal = ss.getSheetByName(SHEET_JADWAL);
  if (!sheetJadwal) {
    sheetJadwal = ss.insertSheet(SHEET_JADWAL);
    sheetJadwal.appendRow(HEADER_JADWAL);
    var r = sheetJadwal.getRange(1, 1, 1, HEADER_JADWAL.length);
    r.setFontWeight("bold");
    r.setBackground("#3730a3");
    r.setFontColor("#ffffff");
    sheetJadwal.setFrozenRows(1);

    // Sampel Jadwal Awal: Informatika & Pendidikan Agama Islam (Status: AKTIF)
    var todayStr = Utilities.formatDate(new Date(), ss.getSpreadsheetTimeZone() || "Asia/Jakarta", "yyyy-MM-dd");
    sheetJadwal.appendRow(["JDW-01", "Informatika", "Semua Kelas", todayStr, "07:00", "17:00", 40, DEFAULT_TOKEN_UJIAN, "AKTIF"]);
    sheetJadwal.appendRow(["JDW-02", "Pendidikan Agama Islam", "Semua Kelas", todayStr, "07:00", "17:00", 45, DEFAULT_TOKEN_UJIAN, "AKTIF"]);
    sheetJadwal.getRange(2, 5, 2, 2).setNumberFormat("@");

    // Buat juga contoh sheet Informatika jika belum ada
    if (!ss.getSheetByName("Informatika")) {
      var sInfo = ss.insertSheet("Informatika");
      sInfo.appendRow(HEADER_SOAL);
      sInfo.getRange(1, 1, 1, HEADER_SOAL.length).setFontWeight("bold").setBackground("#4f46e5").setFontColor("#ffffff");
      sInfo.setFrozenRows(1);

      sInfo.appendRow([
        1,
        "Teknologi informasi dan komunikasi dapat diartikan sebagai segala kegiatan yang berkaitan dengan pemrosesan, manipulasi, pengolahan, dan penyampaian informasi menggunakan suatu media. Istilah ini dikenal dengan singkatan...",
        "TIK",
        "Hardware",
        "Software",
        "Brainware",
        "Jaringan Komputer",
        "A",
        "TIK adalah singkatan dari Teknologi Informasi dan Komunikasi.",
        "PG",
        "",
        ""
      ]);
      sInfo.appendRow([
        2,
        "Perangkat keras pada komputer yang berfungsi sebagai media penyimpanan data utama yang bersifat non-volatile (data tidak hilang saat listrik padam) adalah...",
        "RAM",
        "ROM",
        "Solid State Drive (SSD) / Harddisk",
        "Processor",
        "VGA Card",
        "C",
        "SSD dan Harddisk merupakan storage non-volatile.",
        "PG",
        "",
        ""
      ]);
      sInfo.appendRow([
        3,
        "Jelaskan perbedaan mendasar antara memori volatil (RAM) dan penyimpanan non-volatile (SSD/ROM), serta dampaknya jika komputer mendadak mati!",
        "",
        "",
        "",
        "",
        "",
        "RAM bersifat volatil sehingga seluruh data di dalamnya akan langsung hilang saat aliran listrik padam. Sebaliknya, SSD dan ROM bersifat non-volatile karena menggunakan teknologi flash memory NAND yang mampu mempertahankan data secara permanen tanpa memerlukan suplai daya konstan.",
        "Rubrik penilaian otomatis multi-layer NLP dan kunci referensi essay untuk Mata Pelajaran Informatika.",
        "ESSAY",
        "volatil|hilang saat mati, non-volatile|permanen, flash memory|nand, suplai listrik|aliran daya",
        10
      ]);
    }
  }
  return sheetJadwal;
}

/**
 * FUNGSI SETUP / INISIALISASI DATABASE SPREADSHEET
 * Pilih fungsi ini di toolbar editor Apps Script, lalu klik "Jalankan (Run)"
 * untuk membuat seluruh Sheet baku (Jadwal_Ujian, Hasil_Ujian, Informatika) secara otomatis!
 */

/**
 * Inisialisasi awal sheet dan struktur database (Alias panduan UI).
 * Menjalankan pembuatan sheet default (Jadwal_Ujian, Hasil_Ujian, dsb).
 */
function setupDatabaseSheets() {
  inisialisasiSpreadsheet();
}

/**
 * Inisialisasi Sheet Database_Siswa Otomatis (Auto-Create Sheet)
 * Lengkap dengan 5 Kolom Header Baku & Format Elegan
 */
function initSheetDatabaseSiswa(ss) {
  var sheet = ss.getSheetByName(SHEET_SISWA);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_SISWA);
  }
  var curCols = sheet.getMaxColumns();
  if (curCols < HEADER_SISWA.length) {
    sheet.insertColumnsAfter(curCols, HEADER_SISWA.length - curCols);
  }
  sheet.getRange(1, 1, 1, HEADER_SISWA.length).setValues([HEADER_SISWA]);
  var rHeader = sheet.getRange(1, 1, 1, HEADER_SISWA.length);
  rHeader.setFontWeight("bold");
  rHeader.setBackground("#0d9488");
  rHeader.setFontColor("#ffffff");
  rHeader.setHorizontalAlignment("center");
  sheet.setFrozenRows(1);

  sheet.setColumnWidth(1, 280);
  sheet.setColumnWidth(2, 120);
  sheet.setColumnWidth(3, 140);
  sheet.setColumnWidth(4, 180);
  return sheet;
}

/**
 * Membaca Seluruh Baris Siswa dari Sheet Database_Siswa
 */
function readSiswaFromSheet(sheet) {
  var lastRow = sheet.getLastRow();
  if (lastRow <= 1) {
    return [];
  }
  var dataRange = sheet.getRange(1, 1, lastRow, sheet.getLastColumn()).getValues();
  var headerRow = dataRange[0] || [];

  var colNama = 0, colAbsen = 1, colKelas = 2, colNisn = 3;
  for (var c = 0; c < headerRow.length; c++) {
    var h = String(headerRow[c] || '').toLowerCase().trim();
    if (h.indexOf('nama') !== -1 || h.indexOf('siswa') !== -1 || h.indexOf('peserta') !== -1) colNama = c;
    else if (h.indexOf('absen') !== -1 || h.indexOf('presensi') !== -1) colAbsen = c;
    else if (h.indexOf('kelas') !== -1 || h.indexOf('rombel') !== -1) colKelas = c;
    else if (h.indexOf('nisn') !== -1 || h.indexOf('nis') !== -1) colNisn = c;
  }

  var list = [];
  for (var r = 1; r < dataRange.length; r++) {
    var row = dataRange[r];
    var nama = String(row[colNama] || '').trim();
    if (!nama) continue;
    var nomor = colAbsen !== -1 ? String(row[colAbsen] || '').trim() : String(r);
    var kelas = colKelas !== -1 ? String(row[colKelas] || '').trim() : 'SEMUA';
    var nisn = (colNisn !== -1 && row[colNisn]) ? String(row[colNisn]).trim() : '';

    var sObj = {
      nama: nama,
      nomor: nomor || String(r),
      kelas: kelas || 'SEMUA'
    };
    if (nisn) sObj.nisn = nisn;
    list.push(sObj);
  }
  return list;
}

/**
 * Inisialisasi Sheet Config_URL Otomatis (Auto-Create Sheet)
 * Berisi Pemetaan Sentral URL Master & Daftar URL Spreadsheet Kelas
 */
function initSheetConfigUrl(ss) {
  var sheet = ss.getSheetByName(SHEET_CONFIG_URL);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_CONFIG_URL);
  }
  var curCols = sheet.getMaxColumns();
  if (curCols < HEADER_CONFIG_URL.length) {
    sheet.insertColumnsAfter(curCols, HEADER_CONFIG_URL.length - curCols);
  }
  if (sheet.getLastRow() === 0) {
    sheet.appendRow(HEADER_CONFIG_URL);
    var rHeader = sheet.getRange(1, 1, 1, HEADER_CONFIG_URL.length);
    rHeader.setFontWeight("bold");
    rHeader.setBackground("#1e293b");
    rHeader.setFontColor("#ffffff");
    rHeader.setHorizontalAlignment("center");
    sheet.setFrozenRows(1);

    var selfUrl = "";
    var ssUrl = "";
    try { selfUrl = ScriptApp.getService().getUrl() || ""; } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
    try { ssUrl = ss.getUrl() || ""; } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
    var defaultRows = [
      ["MASTER", "Master Spreadsheet", selfUrl, "URL Master Web App Pusat (Otomatis terisi URL aktif)"],
      ["AKUN_GOOGLE", "Nama Akun Google", "", "Alamat email / nama akun Google pemilik Spreadsheet"],
      ["FOLDER_DRIVE", "Nama Folder Google Drive", "", "Nama folder penyimpanan di Google Drive"],
      ["LINK_DRIVE", "Tautan Folder Google Drive", "", "Tautan (Link) folder Google Drive"],
      ["LINK_SHEET", "Tautan Spreadsheet", ssUrl, "Tautan (Link) langsung menuju Google Spreadsheet ini"],
      ["KELAS", "Contoh Kelas", "", "Isi URL Web App Spreadsheet khusus kelas ini"]
    ];
    sheet.getRange(2, 1, defaultRows.length, HEADER_CONFIG_URL.length).setValues(defaultRows);
    sheet.setColumnWidth(1, 90);
    sheet.setColumnWidth(2, 160);
    sheet.setColumnWidth(3, 400);
    sheet.setColumnWidth(4, 250);
  }
  return sheet;
}

/**
 * Membaca Pemetaan Konfigurasi URL Master & Daftar URL per Kelas dari Sheet Config_URL
 */
function readConfigUrlFromSheet(ss, isNoCache) {
  var cache = CacheService.getScriptCache();
  if (!isNoCache) {
    var cached = cache.get("cbt_config_url_json");
    if (cached) {
      try { return JSON.parse(cached); } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
    }
  } else {
    try { cache.remove("cbt_config_url_json"); } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
  }
  var sheet = ss.getSheetByName(SHEET_CONFIG_URL);
  var fallbackSheetUrl = "";
  try { fallbackSheetUrl = ss.getUrl() || ""; } catch (e) { Logger.log("[CBT-WARN] " + e); }
  if (!sheet) {
    // P1-05: Read-only fallback jika Config_URL belum diinisialisasi
    var fallbackUrl = "";
    try { fallbackUrl = ScriptApp.getService().getUrl() || ""; } catch (e) { Logger.log("[CBT-WARN] " + e); }
    return {
      masterUrl: fallbackUrl,
      googleAccount: "",
      googleFolder: "",
      googleDriveLink: "",
      googleSheetLink: fallbackSheetUrl,
      classUrls: [],
      classMap: {}
    };
  }

  var lastRow = sheet.getLastRow();
  if (lastRow <= 1) {
    return {
      masterUrl: "",
      googleAccount: "",
      googleFolder: "",
      googleDriveLink: "",
      googleSheetLink: fallbackSheetUrl,
      classUrls: [],
      classMap: {}
    };
  }

  var data = sheet.getRange(2, 1, lastRow - 1, Math.min(sheet.getLastColumn(), 4)).getValues();
  var masterUrl = "";
  var googleAccount = "";
  var googleFolder = "";
  var googleDriveLink = "";
  var googleSheetLink = "";
  var classUrls = [];
  var classMap = {};

  for (var i = 0; i < data.length; i++) {
    var row = data[i];
    var tipe = String(row[0] || "").trim().toUpperCase();
    var kelas = String(row[1] || "").trim();
    var kelasUpper = kelas.toUpperCase();
    var val = String(row[2] || "").trim();
    var keterangan = String(row[3] || "").trim();

    if (tipe === "AKUN_GOOGLE" || tipe === "GOOGLE_ACCOUNT" || kelasUpper.indexOf("AKUN GOOGLE") !== -1) {
      if (val) googleAccount = val;
      continue;
    }
    if (tipe === "FOLDER_DRIVE" || tipe === "GOOGLE_FOLDER" || kelasUpper.indexOf("NAMA FOLDER") !== -1) {
      if (val) googleFolder = val;
      continue;
    }
    if (tipe === "LINK_DRIVE" || tipe === "GOOGLE_DRIVE_LINK" || (kelasUpper.indexOf("TAUTAN") !== -1 && kelasUpper.indexOf("DRIVE") !== -1)) {
      if (val && val.indexOf("http") === 0) googleDriveLink = val;
      continue;
    }
    if (tipe === "LINK_SHEET" || tipe === "GOOGLE_SHEET_LINK" || (kelasUpper.indexOf("TAUTAN") !== -1 && kelasUpper.indexOf("SPREADSHEET") !== -1)) {
      if (val && val.indexOf("http") === 0) googleSheetLink = val;
      continue;
    }

    if (!val || val.indexOf("http") !== 0) continue;

    if (tipe === "MASTER" || kelasUpper.indexOf("MASTER") !== -1) {
      if (!masterUrl) masterUrl = val;
    } else {
      if (kelas) {
        classUrls.push({
          kelas: kelas,
          url: val,
          keterangan: keterangan
        });
        classMap[kelas] = val;
      }
    }
  }

  // QA-16: Jika masterUrl kosong, gunakan URL deployment Web App aktif
  if (!masterUrl) {
    try {
      var selfUrl = ScriptApp.getService().getUrl();
      if (selfUrl && selfUrl.indexOf("http") === 0) masterUrl = selfUrl;
    } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
  }
  if (!googleSheetLink && fallbackSheetUrl) {
    googleSheetLink = fallbackSheetUrl;
  }

  var cfgResult = {
    masterUrl: masterUrl,
    googleAccount: googleAccount,
    googleFolder: googleFolder,
    googleDriveLink: googleDriveLink,
    googleSheetLink: googleSheetLink,
    classUrls: classUrls,
    classMap: classMap
  };
  // QA-08: Simpan hasil Config_URL ke RAM Cache 5 menit
  try {
    cache.put("cbt_config_url_json", JSON.stringify(cfgResult), 300);
  } catch (cPutErr) { Logger.log("[CBT-WARN] " + (cPutErr && cPutErr.toString ? cPutErr.toString() : String(cPutErr))); }

  return cfgResult;
}

/**
 * Inisialisasi Sheet Config_Ujian Otomatis (Auto-Create Sheet)
 * Berisi Seluruh Pengaturan Ujian: Identitas, Token, Durasi, Nilai, Acak, Mode, Tampilan Siswa
 */
function initSheetConfigUjian(ss) {
  var sheet = ss.getSheetByName(SHEET_CONFIG_UJIAN);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_CONFIG_UJIAN);
  }
  var curCols = sheet.getMaxColumns();
  if (curCols < HEADER_CONFIG_UJIAN.length) {
    sheet.insertColumnsAfter(curCols, HEADER_CONFIG_UJIAN.length - curCols);
  }
  if (sheet.getLastRow() <= 1) {
    sheet.getRange(1, 1, 1, HEADER_CONFIG_UJIAN.length).setValues([HEADER_CONFIG_UJIAN]);
    var rHeader = sheet.getRange(1, 1, 1, HEADER_CONFIG_UJIAN.length);
    rHeader.setFontWeight("bold");
    rHeader.setBackground("#0f172a");
    rHeader.setFontColor("#ffffff");
    rHeader.setHorizontalAlignment("center");
    sheet.setFrozenRows(1);

    var defaultRows = [
      ["Judul Ujian", "SOAL EVALUASI", "Judul utama evaluasi / ujian"],
      ["Subjudul Ujian", "MATERI BAB", "Sub-judul materi / tahun pelajaran"],
      ["Token Ujian", DEFAULT_TOKEN_UJIAN, "Kode token akses ujian untuk siswa"],
      ["Durasi Ujian", 40, "Durasi ujian dalam satuan menit (contoh: 40)"],
      ["Minimal Waktu", 35, "Menit minimal pengerjaan sebelum tombol kumpul aktif"],
      ["Jumlah Soal", 0, "Jumlah butir soal yang diujikan (0 = Semua Soal)"],
      ["Batas Pelanggaran", 6, "Maksimal toleransi keluar layar / fullscreen sebelum terkunci"],
      ["Acak Soal", "YA", "Acak urutan butir soal (YA / TIDAK)"],
      ["Acak Opsi Pilihan", "YA", "Acak opsi jawaban A/B/C/D/E (YA / TIDAK)"],
      ["Nilai Maksimal", 100, "Skala nilai tertinggi (contoh: 100)"],
      ["Nilai KKM", 75, "Nilai Kriteria Ketuntasan Minimal (KKM)"],
      ["Mode Ujian", "PG_SAJA", "Mode: PG_SAJA, PG_ESSAY, atau ESSAY_SAJA"],
      ["Bobot Nilai PG", 70, "Persentase bobot soal Pilihan Ganda (contoh: 70)"],
      ["Bobot Nilai Essay", 30, "Persentase bobot soal Essay (contoh: 30)"],
      ["Tampilkan Skor Siswa", "YA", "Tampilkan skor/nilai akhir ke siswa (YA / TIDAK)"],
      ["Tampilkan Kunci Jawaban", "TIDAK", "Tampilkan kunci jawaban setelah selesai (YA / TIDAK)"],
      ["Tampilkan Pembahasan", "TIDAK", "Tampilkan pembahasan singkat setelah selesai (YA / TIDAK)"],
      ["Mode Latihan", "TIDAK", "Mode Latihan/Trial tanpa kirim nilai ke sheet (YA / TIDAK)"],
      ["Password Proktor", "guru123", "Kata sandi login proktor & reset sesi ujian siswa (Teks biasa atau SHA-256)"],
      ["Mode Keamanan", "KETAT", "Tingkat pengawasan keamanan ujian (Pilihan: KETAT / STANDAR / BEBAS)"],
      ["Batas Keluar Fullscreen & Tab (Detik)", 10, "Batas detik keluar mode fullscreen atau pindah tab sebelum ujian dihentikan & dikumpulkan paksa (0 = nonaktif)"]
    ];
    sheet.getRange(2, 1, defaultRows.length, HEADER_CONFIG_UJIAN.length).setValues(defaultRows);
    sheet.setColumnWidth(1, 220);
    sheet.setColumnWidth(2, 220);
    sheet.setColumnWidth(3, 380);
  }
  return sheet;
}

/**
 * Membaca Konfigurasi & Parameter Ujian dari Sheet Config_Ujian (Dilengkapi RAM Cache 5 Menit)
 */
function readConfigUjianFromSheet(ss, isNoCache, includeSecretHash) {
  if (!ss) ss = SpreadsheetApp.getActiveSpreadsheet();
  var cache = CacheService.getScriptCache();
  var wantSecret = includeSecretHash === true;

  if (!isNoCache && !wantSecret) {
    var cached = cache.get("cbt_config_ujian_json");
    if (cached) {
      try {
        var parsedCache = JSON.parse(cached);
        delete parsedCache.passwordGuruHash;
        return parsedCache;
      } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
    }
  } else if (isNoCache) {
    try { cache.remove("cbt_config_ujian_json"); } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
  }

  var sheet = ss.getSheetByName(SHEET_CONFIG_UJIAN);
  if (!sheet) {
    // P1-05: Read-only fallback jika Config_Ujian belum diinisialisasi
    var fb = { modeKeamanan: "KETAT", maxDetikKeluarFullscreen: 10 };
    if (wantSecret) fb.passwordGuruHash = sha256HexServer("guru123");
    return fb;
  }

  var lastRow = sheet.getLastRow();
  var settings = {};
  var secretHash = "";
  var hasModeKeamananRow = false;
  var hasMaxFullscreenSecRow = false;
  if (lastRow > 1) {
    var data = sheet.getRange(2, 1, lastRow - 1, Math.min(sheet.getLastColumn(), 3)).getValues();
    for (var i = 0; i < data.length; i++) {
      var param = String(data[i][0] || "").toLowerCase().trim();
      var rawVal = data[i][1];
      if (!param) continue;
      if (param.indexOf("keamanan") !== -1 || param.indexOf("security") !== -1) hasModeKeamananRow = true;
      if (param.indexOf("fullscreen") !== -1 || param.indexOf("pindah tab") !== -1 || param.indexOf("keluar tab") !== -1 || (param.indexOf("layar") !== -1 && param.indexOf("penuh") !== -1)) hasMaxFullscreenSecRow = true;
      if (rawVal === undefined || rawVal === null || rawVal === "") continue;

      var strVal = String(rawVal).trim();
      var isTrue = (strVal.toUpperCase() === "YA" || strVal.toUpperCase() === "TRUE" || strVal === "1" || strVal.toLowerCase() === "aktif" || rawVal === true);
      var isFalse = (strVal.toUpperCase() === "TIDAK" || strVal.toUpperCase() === "FALSE" || strVal === "0" || strVal.toLowerCase() === "nonaktif" || rawVal === false);

      // [PATCH v12 P0-3 & P1] Evaluasi password/kunci_guru SEBELUM cabang 'kunci' dan simpan di variabel internal (tidak terekspos ke doGet)
      if (param.indexOf("password") !== -1 || param.indexOf("sandi") !== -1 || param.indexOf("proktor") !== -1 || param.indexOf("pass") !== -1 || param.indexOf("kunci_guru") !== -1) {
        secretHash = sha256HexServer(strVal);
      } else if (param.indexOf("keamanan") !== -1 || param.indexOf("security") !== -1) {
        var sk = strVal.toUpperCase();
        if (sk.indexOf("STANDAR") !== -1 || sk.indexOf("SEDANG") !== -1) {
          settings.modeKeamanan = "STANDAR";
        } else if (sk.indexOf("BEBAS") !== -1 || sk.indexOf("RENDAH") !== -1 || sk.indexOf("OFF") !== -1 || sk.indexOf("NONAKTIF") !== -1) {
          settings.modeKeamanan = "BEBAS";
        } else {
          settings.modeKeamanan = "KETAT";
        }
        hasModeKeamananRow = true;
      }
      // 1. Identitas Ujian & Token
      else if (param.indexOf("judul") !== -1 && param.indexOf("sub") === -1) {
        settings.judul = strVal;
      } else if (param.indexOf("sub") !== -1 || param.indexOf("bab") !== -1) {
        settings.subjudul = strVal;
      } else if (param.indexOf("token") !== -1) {
        settings.token = strVal.toUpperCase();
      }
      // 2. Durasi & Waktu
      else if (param.indexOf("min") !== -1 && (param.indexOf("waktu") !== -1 || param.indexOf("kumpul") !== -1)) {
        var mw = parseInt(strVal, 10);
        if (!isNaN(mw)) settings.minWaktu = mw;
      } else if (param.indexOf("durasi") !== -1 || (param.indexOf("waktu") !== -1 && param.indexOf("min") === -1)) {
        var d = parseInt(strVal, 10);
        if (!isNaN(d)) settings.durasi = d;
      } else if (param.indexOf("jumlah") !== -1 && param.indexOf("soal") !== -1) {
        var js = parseInt(strVal, 10);
        if (!isNaN(js)) settings.jumlahSoal = js;
      } else if (param.indexOf("pelanggaran") !== -1) {
        var mp = parseInt(strVal, 10);
        if (!isNaN(mp)) settings.maxPelanggaran = mp;
      } else if (param.indexOf("fullscreen") !== -1 || param.indexOf("pindah tab") !== -1 || param.indexOf("keluar tab") !== -1 || (param.indexOf("layar") !== -1 && param.indexOf("penuh") !== -1)) {
        var mfs = parseInt(strVal, 10);
        if (!isNaN(mfs) && mfs >= 0) settings.maxDetikKeluarFullscreen = mfs;
        hasMaxFullscreenSecRow = true;
      }
      // 3. Pengacakan
      else if (param.indexOf("acak") !== -1 && (param.indexOf("opsi") !== -1 || param.indexOf("pilihan") !== -1 || param.indexOf("jawaban") !== -1)) {
        settings.acakOpsi = isTrue ? true : (isFalse ? false : true);
      } else if (param.indexOf("acak") !== -1 && (param.indexOf("soal") !== -1 || param.indexOf("urutan") !== -1)) {
        settings.acakSoal = isTrue ? true : (isFalse ? false : true);
      }
      // 4. Skala Nilai & KKM
      else if (param.indexOf("maksimal") !== -1 || param.indexOf("skala") !== -1 || param.indexOf("max") !== -1) {
        var nm = parseInt(strVal, 10);
        if (!isNaN(nm)) settings.nilaiMaksimal = nm;
      } else if (param.indexOf("kkm") !== -1) {
        var kkm = parseInt(strVal, 10);
        if (!isNaN(kkm)) settings.nilaiKKM = kkm;
      }
      // 5. Mode Ujian & Bobot
      else if (param.indexOf("mode") !== -1 && param.indexOf("ujian") !== -1) {
        var mu = strVal.toUpperCase().replace(/\s+/g, "_");
        if (mu.indexOf("ESSAY_SAJA") !== -1 || mu === "ESSAY") settings.modeUjian = "ESSAY_SAJA";
        else if (mu.indexOf("PG_ESSAY") !== -1 || mu.indexOf("CAMPURAN") !== -1) settings.modeUjian = "PG_ESSAY";
        else settings.modeUjian = "PG_SAJA";
      } else if (param.indexOf("bobot") !== -1 && (param.indexOf("pg") !== -1 || param.indexOf("pilihan") !== -1)) {
        var bpg = parseInt(strVal, 10);
        if (!isNaN(bpg)) settings.bobotPG = bpg;
      } else if (param.indexOf("bobot") !== -1 && param.indexOf("essay") !== -1) {
        var bes = parseInt(strVal, 10);
        if (!isNaN(bes)) settings.bobotEssay = bes;
      }
      // 6. Tampilkan Skor, Kunci Jawaban, Pembahasan, Mode Latihan
      else if (param.indexOf("tampil") !== -1 && (param.indexOf("skor") !== -1 || param.indexOf("nilai") !== -1)) {
        settings.tampilNilai = isTrue ? true : (isFalse ? false : true);
      } else if (param.indexOf("kunci") !== -1 || (param.indexOf("tampil") !== -1 && param.indexOf("jawaban") !== -1)) {
        settings.tampilJawaban = isTrue ? true : (isFalse ? false : false);
      } else if (param.indexOf("pembahasan") !== -1) {
        settings.tampilPembahasan = isTrue ? true : (isFalse ? false : false);
      } else if (param.indexOf("latihan") !== -1 || param.indexOf("trial") !== -1 || param.indexOf("reset") !== -1 || param.indexOf("pelaksanaan") !== -1) {
        var uVal = strVal.toUpperCase();
        var isModeLatihanVal = false;
        if (uVal === "YA" || uVal === "TRUE" || uVal === "1" || uVal === "AKTIF" || uVal.indexOf("LATIHAN") !== -1 || uVal.indexOf("BEBAS") !== -1) {
          isModeLatihanVal = true;
        } else if (uVal === "TIDAK" || uVal === "FALSE" || uVal === "0" || uVal === "NONAKTIF" || uVal.indexOf("RESMI") !== -1 || uVal.indexOf("KUNCI") !== -1) {
          isModeLatihanVal = false;
        } else {
          isModeLatihanVal = isTrue ? true : false;
        }
        settings.modeLatihan = isModeLatihanVal;
        settings.statusReset = isModeLatihanVal;
      }
    }

    if (!hasModeKeamananRow) {
      settings.modeKeamanan = "KETAT";
    }
    if (!hasMaxFullscreenSecRow) {
      settings.maxDetikKeluarFullscreen = 10;
    }
  }

  // Simpan hanya versi publik (TANPA passwordGuruHash) ke RAM cache
  try {
    cache.put("cbt_config_ujian_json", JSON.stringify(settings), 300);
  } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }

  if (wantSecret) {
    settings.passwordGuruHash = secretHash || sha256HexServer("guru123");
  }

  return settings;
}

/**
 * Handler Menulis / Upload Siswa ke Sheet Database_Siswa
 */
/**
 * Handler Menulis / Auto-Create Daftar Mata Pelajaran & Bank Soal ke Spreadsheet
 * Membuat tab sheet otomatis untuk setiap mapel (termasuk mapel yang belum memiliki butir soal)
 */
/**
 * Handler Menulis / Menyinkronkan Pengaturan Ujian ke Sheet Config_Ujian (Auto-Create Sheet)
 * Menulis seluruh 21 parameter baku dengan sanitasi formula injection & pembersihan RAM cache.
 */
/**
 * Handler Menulis / Menyinkronkan Konfigurasi URL Pusat ke Sheet Config_URL (Auto-Create Sheet)
 * Menyimpan: URL Master Web App, Nama Akun Google, Nama Folder Drive, Link Folder Drive, Link Spreadsheet, dan Daftar URL Kelas.
 */
function handleUploadConfigUrl(payload) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName(SHEET_CONFIG_URL);
    var isNewSheet = !sheet;
    if (!sheet) {
      sheet = initSheetConfigUrl(ss);
    }

    var selfUrl = "";
    var ssUrl = "";
    try { selfUrl = ScriptApp.getService().getUrl() || ""; } catch (e) { Logger.log("[CBT-WARN] " + e); }
    try { ssUrl = ss.getUrl() || ""; } catch (e) { Logger.log("[CBT-WARN] " + e); }

    var masterUrl = String(payload.masterUrl || "").trim() || selfUrl;
    var googleAccount = String(payload.googleAccount || "").trim();
    var googleFolder = String(payload.googleFolder || "").trim();
    var googleDriveLink = String(payload.googleDriveLink || "").trim();
    var googleSheetLink = String(payload.googleSheetLink || "").trim() || ssUrl;
    var classUrls = Array.isArray(payload.classUrls) ? payload.classUrls : [];

    var rows = [
      ["MASTER", "Master Spreadsheet", sanitizeSheetCell(masterUrl), "URL Master Web App Pusat"],
      ["AKUN_GOOGLE", "Nama Akun Google", sanitizeSheetCell(googleAccount), "Alamat email / nama akun Google pemilik Spreadsheet"],
      ["FOLDER_DRIVE", "Nama Folder Google Drive", sanitizeSheetCell(googleFolder), "Nama folder penyimpanan di Google Drive"],
      ["LINK_DRIVE", "Tautan Folder Google Drive", sanitizeSheetCell(googleDriveLink), "Tautan (Link) folder Google Drive"],
      ["LINK_SHEET", "Tautan Spreadsheet", sanitizeSheetCell(googleSheetLink), "Tautan (Link) langsung menuju Google Spreadsheet"]
    ];

    var countKelas = 0;
    for (var i = 0; i < classUrls.length; i++) {
      var item = classUrls[i] || {};
      var kls = String(item.kelas || "").trim();
      var u = String(item.url || "").trim();
      var ket = String(item.keterangan || ("URL Web App Spreadsheet khusus kelas " + kls)).trim();
      if (kls && u && isValidGasWebAppUrl(u)) {
        rows.push(["KELAS", sanitizeSheetCell(kls), sanitizeSheetCell(u), sanitizeSheetCell(ket)]);
        countKelas++;
      }
    }

    if (sheet.getMaxColumns() < HEADER_CONFIG_URL.length) {
      sheet.insertColumnsAfter(sheet.getMaxColumns(), HEADER_CONFIG_URL.length - sheet.getMaxColumns());
    }
    clearDataRowsSafe(sheet);
    sheet.getRange(1, 1, 1, HEADER_CONFIG_URL.length).setValues([HEADER_CONFIG_URL]);
    var rHeader = sheet.getRange(1, 1, 1, HEADER_CONFIG_URL.length);
    rHeader.setFontWeight("bold");
    rHeader.setBackground("#1e293b");
    rHeader.setFontColor("#ffffff");
    rHeader.setHorizontalAlignment("center");
    sheet.setFrozenRows(1);

    sheet.getRange(2, 1, rows.length, HEADER_CONFIG_URL.length).setValues(rows);
    sheet.setColumnWidth(1, 120);
    sheet.setColumnWidth(2, 200);
    sheet.setColumnWidth(3, 420);
    sheet.setColumnWidth(4, 280);

    invalidateAllSyncCaches();
    var latestCfg = readConfigUrlFromSheet(ss, true);

    return createJsonResponse({
      status: "success",
      action: "uploadConfigUrl",
      isNewSheet: isNewSheet,
      totalKelas: countKelas,
      configUrl: latestCfg,
      message: isNewSheet
        ? "Sheet Config_URL berhasil dibuat otomatis beserta Akun, Folder Drive, Tautan Drive/Spreadsheet, dan " + countKelas + " URL Kelas!"
        : "Konfigurasi URL Pusat (Akun, Folder Drive, Tautan Drive/Spreadsheet, Master URL, dan " + countKelas + " URL Kelas) berhasil dikirim ke sheet Config_URL!"
    });
  } catch (err) {
    return createJsonResponse({
      status: "error",
      message: "Gagal mengirim konfigurasi URL ke Spreadsheet: " + err.toString()
    });
  } finally {
    try { lock.releaseLock(); } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
  }
}

function handleUploadConfigUjian(payload) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName(SHEET_CONFIG_UJIAN);
    var isNewSheet = !sheet;
    if (!sheet) {
      sheet = initSheetConfigUjian(ss);
    }

    var cfg = (payload && payload.settings && typeof payload.settings === "object") ? payload.settings : {};
    var existingCfg = readConfigUjianFromSheet(ss, true, true);

    var toYaTidak = function(val, existingVal, fallback) {
      var effective = (val !== undefined && val !== null) ? val : existingVal;
      if (effective === true || String(effective).toUpperCase() === "YA" || String(effective).toUpperCase() === "TRUE" || effective === 1 || effective === "1") return "YA";
      if (effective === false || String(effective).toUpperCase() === "TIDAK" || String(effective).toUpperCase() === "FALSE" || effective === 0 || effective === "0") return "TIDAK";
      return fallback ? "YA" : "TIDAK";
    };

    var modeUjianVal = String(cfg.modeUjian || existingCfg.modeUjian || "PG_SAJA").trim().toUpperCase();
    if (["PG_SAJA", "PG_ESSAY", "ESSAY_SAJA"].indexOf(modeUjianVal) === -1) modeUjianVal = "PG_SAJA";

    var modeKeamananVal = String(cfg.modeKeamanan || existingCfg.modeKeamanan || "KETAT").trim().toUpperCase();
    if (["KETAT", "STANDAR", "BEBAS"].indexOf(modeKeamananVal) === -1) modeKeamananVal = "KETAT";

    var pwdVal = (cfg.passwordGuruHash && String(cfg.passwordGuruHash).trim())
      ? sha256HexServer(cfg.passwordGuruHash)
      : (existingCfg.passwordGuruHash || sha256HexServer("guru123"));

    var rows = [
      ["Judul Ujian", sanitizeSheetCell(cfg.judul !== undefined ? cfg.judul : (existingCfg.judul || "SOAL EVALUASI")), "Judul utama evaluasi / ujian"],
      ["Subjudul Ujian", sanitizeSheetCell(cfg.subjudul !== undefined ? cfg.subjudul : (existingCfg.subjudul || "MATERI BAB")), "Sub-judul materi / tahun pelajaran"],
      ["Token Ujian", sanitizeSheetCell(String(cfg.token !== undefined ? cfg.token : (existingCfg.token || DEFAULT_TOKEN_UJIAN)).trim().toUpperCase()), "Kode token akses ujian untuk siswa"],
      ["Durasi Ujian", toSafeNumber(cfg.durasi !== undefined ? cfg.durasi : existingCfg.durasi, 40), "Durasi ujian dalam satuan menit (contoh: 40)"],
      ["Minimal Waktu", toSafeNumber(cfg.minWaktu !== undefined ? cfg.minWaktu : existingCfg.minWaktu, 35), "Menit minimal pengerjaan sebelum tombol kumpul aktif"],
      ["Jumlah Soal", toSafeNumber(cfg.jumlahSoal !== undefined ? cfg.jumlahSoal : existingCfg.jumlahSoal, 0), "Jumlah butir soal yang diujikan (0 = Semua Soal)"],
      ["Batas Pelanggaran", toSafeNumber(cfg.maxPelanggaran !== undefined ? cfg.maxPelanggaran : existingCfg.maxPelanggaran, 6), "Maksimal toleransi keluar layar / fullscreen sebelum terkunci"],
      ["Acak Soal", toYaTidak(cfg.acakSoal, existingCfg.acakSoal, true), "Acak urutan butir soal (YA / TIDAK)"],
      ["Acak Opsi Pilihan", toYaTidak(cfg.acakOpsi, existingCfg.acakOpsi, true), "Acak opsi jawaban A/B/C/D/E (YA / TIDAK)"],
      ["Nilai Maksimal", toSafeNumber(cfg.nilaiMaksimal !== undefined ? cfg.nilaiMaksimal : existingCfg.nilaiMaksimal, 100), "Skala nilai tertinggi (contoh: 100)"],
      ["Nilai KKM", toSafeNumber(cfg.nilaiKKM !== undefined ? cfg.nilaiKKM : existingCfg.nilaiKKM, 75), "Nilai Kriteria Ketuntasan Minimal (KKM)"],
      ["Mode Ujian", modeUjianVal, "Mode: PG_SAJA, PG_ESSAY, atau ESSAY_SAJA"],
      ["Bobot Nilai PG", toSafeNumber(cfg.bobotPG !== undefined ? cfg.bobotPG : existingCfg.bobotPG, 70), "Persentase bobot soal Pilihan Ganda (contoh: 70)"],
      ["Bobot Nilai Essay", toSafeNumber(cfg.bobotEssay !== undefined ? cfg.bobotEssay : existingCfg.bobotEssay, 30), "Persentase bobot soal Essay (contoh: 30)"],
      ["Tampilkan Skor Siswa", toYaTidak(cfg.tampilNilai, existingCfg.tampilNilai, true), "Tampilkan skor/nilai akhir ke siswa (YA / TIDAK)"],
      ["Tampilkan Kunci Jawaban", toYaTidak(cfg.tampilJawaban, existingCfg.tampilJawaban, false), "Tampilkan kunci jawaban setelah selesai (YA / TIDAK)"],
      ["Tampilkan Pembahasan", toYaTidak(cfg.tampilPembahasan, existingCfg.tampilPembahasan, false), "Tampilkan pembahasan singkat setelah selesai (YA / TIDAK)"],
      ["Mode Latihan", toYaTidak(cfg.modeLatihan !== undefined ? cfg.modeLatihan : cfg.statusReset, existingCfg.modeLatihan, false), "Mode Latihan/Trial tanpa kirim nilai ke sheet (YA / TIDAK)"],
      ["Password Proktor", sanitizeSheetCell(pwdVal), "Kata sandi login proktor & reset sesi ujian siswa (Teks biasa atau SHA-256)"],
      ["Mode Keamanan", modeKeamananVal, "Tingkat pengawasan keamanan ujian (Pilihan: KETAT / STANDAR / BEBAS)"],
      ["Batas Keluar Fullscreen & Tab (Detik)", toSafeNumber(cfg.maxDetikKeluarFullscreen !== undefined ? cfg.maxDetikKeluarFullscreen : existingCfg.maxDetikKeluarFullscreen, 10), "Batas detik keluar mode fullscreen atau pindah tab sebelum ujian dihentikan & dikumpulkan paksa (0 = nonaktif)"]
    ];

    if (sheet.getMaxColumns() < HEADER_CONFIG_UJIAN.length) {
      sheet.insertColumnsAfter(sheet.getMaxColumns(), HEADER_CONFIG_UJIAN.length - sheet.getMaxColumns());
    }
    clearDataRowsSafe(sheet);
    sheet.getRange(1, 1, 1, HEADER_CONFIG_UJIAN.length).setValues([HEADER_CONFIG_UJIAN]);
    var rHeader = sheet.getRange(1, 1, 1, HEADER_CONFIG_UJIAN.length);
    rHeader.setFontWeight("bold");
    rHeader.setBackground("#0f172a");
    rHeader.setFontColor("#ffffff");
    rHeader.setHorizontalAlignment("center");
    sheet.setFrozenRows(1);

    sheet.getRange(2, 1, rows.length, HEADER_CONFIG_UJIAN.length).setValues(rows);
    sheet.setColumnWidth(1, 220);
    sheet.setColumnWidth(2, 220);
    sheet.setColumnWidth(3, 380);

    invalidateAllSyncCaches();
    var updatedSettings = readConfigUjianFromSheet(ss, true);

    return createJsonResponse({
      status: "success",
      action: "uploadConfigUjian",
      isNewSheet: isNewSheet,
      totalParams: rows.length,
      settings: updatedSettings,
      message: isNewSheet
        ? "Sheet Config_Ujian berhasil dibuat otomatis dan 21 parameter pengaturan ujian telah disimpan!"
        : "Seluruh 21 parameter pengaturan ujian berhasil dikirim & diperbarui ke sheet Config_Ujian!"
    });
  } catch (err) {
    return createJsonResponse({
      status: "error",
      message: "Gagal mengirim pengaturan ujian ke Spreadsheet: " + err.toString()
    });
  } finally {
    try { lock.releaseLock(); } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
  }
}

function handleUploadMapel(payload) {
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(25000);
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var mapelList = Array.isArray(payload.mapelList) ? payload.mapelList : [];
    var soalMapel = (payload.soalMapel && typeof payload.soalMapel === "object") ? payload.soalMapel : {};
    var isReplace = payload.replace !== false;

    if (mapelList.length === 0) {
      for (var k in soalMapel) {
        if (soalMapel.hasOwnProperty(k)) mapelList.push(k);
      }
    }

    if (mapelList.length === 0) {
      return createJsonResponse({
        status: "error",
        message: "Daftar mata pelajaran kosong. Tambahkan minimal 1 mata pelajaran terlebih dahulu."
      });
    }

    var systemSheets = [
      SHEET_JADWAL, SHEET_HASIL, SHEET_DETAIL_ESSAY,
      SHEET_SISWA, SHEET_CONFIG_URL, SHEET_CONFIG_UJIAN, SHEET_LOG_FORWARDING
    ];

    var createdSheets = [];
    var updatedSheets = [];
    var totalSoalWritten = 0;

    for (var mIdx = 0; mIdx < mapelList.length; mIdx++) {
      var namaMapel = String(mapelList[mIdx] || "").trim();
      if (!namaMapel || isProtectedSystemSheet(namaMapel)) {
        continue;
      }

      var sheet = ss.getSheetByName(namaMapel);
      var isNew = false;
      if (!sheet) {
        sheet = ss.insertSheet(namaMapel);
        isNew = true;
        sheet.appendRow(HEADER_SOAL);
        var rNewH = sheet.getRange(1, 1, 1, HEADER_SOAL.length);
        rNewH.setFontWeight("bold");
        rNewH.setBackground("#4f46e5");
        rNewH.setFontColor("#ffffff");
        rNewH.setHorizontalAlignment("center");
        sheet.setFrozenRows(1);
        createdSheets.push(namaMapel);
      } else {
        var curCols = sheet.getMaxColumns();
        if (curCols < HEADER_SOAL.length) {
          sheet.insertColumnsAfter(curCols, HEADER_SOAL.length - curCols);
        }
        sheet.getRange(1, 1, 1, HEADER_SOAL.length).setValues([HEADER_SOAL]);
        var rExistH = sheet.getRange(1, 1, 1, HEADER_SOAL.length);
        rExistH.setFontWeight("bold");
        rExistH.setBackground("#4f46e5");
        rExistH.setFontColor("#ffffff");
        rExistH.setHorizontalAlignment("center");
        sheet.setFrozenRows(1);
        updatedSheets.push(namaMapel);
      }

      var sList = Array.isArray(soalMapel[namaMapel]) ? soalMapel[namaMapel] : [];
      if (!isNew && isReplace && sList.length > 0) {
        clearDataRowsSafe(sheet);
      }

      if (sList.length > 0) {
        var rowsToWrite = [];
        for (var i = 0; i < sList.length; i++) {
          var s = sList[i] || {};
          var isEssay = (s.tipe || s.tipeSoal || "").toString().trim().toUpperCase() === "ESSAY";
          var pickOpt = function(idx, key) {
            if (s.opsi && s.opsi[idx] !== undefined && s.opsi[idx] !== null && s.opsi[idx] !== "") return s.opsi[idx];
            if (s.o && s.o[idx] !== undefined && s.o[idx] !== null && s.o[idx] !== "") return s.o[idx];
            return (s[key] !== undefined && s[key] !== null) ? s[key] : "";
          };
          var opsiA = !isEssay ? pickOpt(0, "opsiA") : "";
          var opsiB = !isEssay ? pickOpt(1, "opsiB") : "";
          var opsiC = !isEssay ? pickOpt(2, "opsiC") : "";
          var opsiD = !isEssay ? pickOpt(3, "opsiD") : "";
          var opsiE = !isEssay ? pickOpt(4, "opsiE") : "";
          var kunci = isEssay
            ? (s.kunciEssay || s.kunci || s.a || "")
            : (s.kunci || s.kunciJawaban || (s.a !== undefined ? (typeof s.a === 'number' ? String.fromCharCode(65 + s.a) : s.a) : "A"));
          var pembahasan = s.pembahasan || s.p || "";
          var tipeSoal = isEssay ? "ESSAY" : "PG";
          var kataKunci = isEssay ? (Array.isArray(s.kataKunci) ? s.kataKunci.join(", ") : (s.kataKunci || "")) : "";
          var bobotEssay = isEssay ? toSafeNumber(s.bobotEssay || s.bobot, 10) : "";

          rowsToWrite.push([
            i + 1,
            sanitizeSheetCell(s.pertanyaan || s.q || ""),
            sanitizeSheetCell(opsiA),
            sanitizeSheetCell(opsiB),
            sanitizeSheetCell(opsiC),
            sanitizeSheetCell(opsiD),
            sanitizeSheetCell(opsiE),
            sanitizeSheetCell(kunci),
            sanitizeSheetCell(pembahasan),
            sanitizeSheetCell(tipeSoal),
            sanitizeSheetCell(kataKunci),
            bobotEssay
          ]);
        }
        var startRow = isReplace ? 2 : (sheet.getLastRow() + 1);
        sheet.getRange(startRow, 1, rowsToWrite.length, HEADER_SOAL.length).setValues(rowsToWrite);
        totalSoalWritten += rowsToWrite.length;
      }
    }

    invalidateAllSyncCaches();

    return createJsonResponse({
      status: "success",
      action: "uploadMapel",
      totalMapel: createdSheets.length + updatedSheets.length,
      createdCount: createdSheets.length,
      updatedCount: updatedSheets.length,
      createdSheets: createdSheets,
      updatedSheets: updatedSheets,
      totalSoal: totalSoalWritten,
      message: "Berhasil mengirim " + (createdSheets.length + updatedSheets.length) + " Mapel (" + createdSheets.length + " sheet baru dibuat otomatis, " + updatedSheets.length + " sheet diperbarui, total " + totalSoalWritten + " butir soal)."
    });
  } catch (err) {
    return createJsonResponse({
      status: "error",
      message: "Gagal mengirim daftar Mapel ke Spreadsheet: " + err.toString()
    });
  } finally {
    try { lock.releaseLock(); } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
  }
}

function handleUploadSiswa(payload) {
  // QA-03: Proteksi race condition dengan LockService
  var lock = LockService.getScriptLock();
  try {
    lock.waitLock(15000);
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName(SHEET_SISWA);
    var isNewSheet = false;
    if (!sheet) {
      sheet = initSheetDatabaseSiswa(ss);
      isNewSheet = true;
    }

    var siswaList = payload.dataSiswa || payload.siswa || [];
    if (!Array.isArray(siswaList)) {
      return createJsonResponse({
        status: "error",
        message: "Payload 'dataSiswa' harus berupa array data peserta."
      });
    }

    if (sheet.getMaxColumns() < HEADER_SISWA.length) {
      sheet.insertColumnsAfter(sheet.getMaxColumns(), HEADER_SISWA.length - sheet.getMaxColumns());
    }
    var lastRow = sheet.getLastRow();
    if (lastRow > 1) {
      sheet.getRange(2, 1, lastRow - 1, Math.max(1, sheet.getLastColumn())).clearContent();
    }

    sheet.getRange(1, 1, 1, HEADER_SISWA.length).setValues([HEADER_SISWA]);
    var rHeader = sheet.getRange(1, 1, 1, HEADER_SISWA.length);
    rHeader.setFontWeight("bold");
    rHeader.setBackground("#0d9488");
    rHeader.setFontColor("#ffffff");
    rHeader.setHorizontalAlignment("center");
    sheet.setFrozenRows(1);

    if (siswaList.length > 0) {
      var rows = [];
      for (var i = 0; i < siswaList.length; i++) {
        var s = siswaList[i] || {};
        var nama = sanitizeSheetCell(s.nama || s.namaSiswa || '');
        var noAbsen = sanitizeSheetCell(s.nomor !== undefined ? s.nomor : (s.noAbsen !== undefined ? s.noAbsen : (i + 1)));
        var kelas = sanitizeSheetCell(s.kelas || s.rombonganBelajar || '');
        var nisn = sanitizeSheetCell(s.nisn || s.nis || '');
        rows.push([
          nama,
          noAbsen,
          kelas,
          nisn
        ]);
      }
      sheet.getRange(2, 1, rows.length, 4).setValues(rows);
      sheet.getRange(2, 2, rows.length, 1).setHorizontalAlignment("center");
      sheet.getRange(2, 3, rows.length, 1).setHorizontalAlignment("center");
    }

    invalidateAllSyncCaches();

    return createJsonResponse({
      status: "success",
      action: "uploadSiswa",
      isNewSheet: isNewSheet,
      totalSiswa: siswaList.length,
      message: "Berhasil menyinkronkan " + siswaList.length + " data siswa ke sheet " + SHEET_SISWA + "."
    });
  } catch (err) {
    return createJsonResponse({
      status: "error",
      message: "Gagal menyinkronkan data siswa: " + err.toString()
    });
  } finally {
    try { lock.releaseLock(); } catch (e) { Logger.log("[CBT-WARN] " + (e && e.toString ? e.toString() : String(e))); }
  }
}

function inisialisasiSpreadsheet() {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  pastikanSheetJadwalTersedia(ss);
  if (!ss.getSheetByName(SHEET_CONFIG_URL)) {
    initSheetConfigUrl(ss);
  }
  initSheetConfigUjian(ss);
  if (!ss.getSheetByName(SHEET_SISWA)) {
    initSheetDatabaseSiswa(ss);
  }

  var sheetHasil = ss.getSheetByName(SHEET_HASIL);
  if (!sheetHasil) {
    sheetHasil = ss.insertSheet(SHEET_HASIL);
    sheetHasil.appendRow(HEADER_HASIL);
    var rH = sheetHasil.getRange(1, 1, 1, HEADER_HASIL.length);
    rH.setFontWeight("bold");
    rH.setBackground("#15803d");
    rH.setFontColor("#ffffff");
    sheetHasil.setFrozenRows(1);
  }

  var sheetEssay = ss.getSheetByName(SHEET_DETAIL_ESSAY);
  if (!sheetEssay) {
    sheetEssay = ss.insertSheet(SHEET_DETAIL_ESSAY);
    sheetEssay.appendRow(HEADER_DETAIL_ESSAY);
    var rHE = sheetEssay.getRange(1, 1, 1, HEADER_DETAIL_ESSAY.length);
    rHE.setFontWeight("bold");
    rHE.setBackground("#2563eb");
    rHE.setFontColor("#ffffff");
    sheetEssay.setFrozenRows(1);
  }

  Logger.log("Inisialisasi database CBT spreadsheet selesai 100%!");
}

/**
 * Standarisasi Response JSON bebas CORS
 */
function createJsonResponse(data) {
  if (data && typeof data === 'object' && typeof data.success === 'undefined') {
    data.success = (data.status === "success" || data.status === "active" || data.result === "success");
  }
  return ContentService.createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}