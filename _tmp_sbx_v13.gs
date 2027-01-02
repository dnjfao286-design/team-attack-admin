/* =========================================================================
 * SupabaseSync.gs — 팀어택 정산 → Supabase(서울, team-attack-live) 미러링 v1.3 (2027-01-02)
 *   · v1.3: 신규 기사 자동 등록 — 실시간_현황(활동 기사)·일정산_완료·일정산_차감·주간_실적에
 *           등장한 기사가 USERS(원본)에 없으면 syncUsersPreserveState 로 안전하게 append 하고,
 *           연락처(관리자 앱 기사정산 명단)에도 없으면 추가한 뒤 riders·contacts 미러를 즉시 갱신한다.
 *           기존 행의 PIN·ROLE·차단 등은 절대 건드리지 않음.
 *   · 원본: Google Sheet (Source of Truth) 그대로 유지.
 *   · Supabase 는 읽기 고속화용 미러 + Edge Function(team-attack-api) 백엔드.
 *   · 비밀값은 ScriptProperties(SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)에만 있음.
 *   · 기사 PIN·관리자 비번은 원문 대신 SHA-256 해시만 저장한다.
 *   · 모든 미러링은 실패해도 본업(시트 쓰기)을 막지 않도록 try/catch 로 호출한다.
 *
 *   실행(편집기):
 *     - supabaseBackfillAll()  : 전체 1회 백필
 *     - supabaseSyncTick()     : 5분 트리거용 델타 동기화
 * ========================================================================= */

var SBX_SS_ID = '1-nDfd_UjeMnsxY4AZ-qZPgKWJjdFdefUU5aa6q7qt2E';
var SBX_SIG_PREFIX = 'SBX_SIG_';

/* ------------------------------------------------------------------ */
/* 공통                                                                */
/* ------------------------------------------------------------------ */

function sbxProps_() {
  var p = PropertiesService.getScriptProperties();
  var url = String(p.getProperty('SUPABASE_URL') || '').replace(/\/+$/, '');
  var key = String(p.getProperty('SUPABASE_SERVICE_ROLE_KEY') || '');
  if (!url || !key) throw new Error('SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY 스크립트 속성이 없습니다.');
  return { url: url, key: key };
}

function sbxFetch_(method, path, body, prefer) {
  var c = sbxProps_();
  var headers = { apikey: c.key, Authorization: 'Bearer ' + c.key };
  if (prefer) headers.Prefer = prefer;
  var opt = { method: method, headers: headers, muteHttpExceptions: true };
  if (body !== undefined && body !== null) {
    headers['Content-Type'] = 'application/json';
    opt.payload = JSON.stringify(body);
  }
  var res = UrlFetchApp.fetch(c.url + '/rest/v1/' + path, opt);
  var code = res.getResponseCode();
  var text = res.getContentText();
  if (code < 200 || code >= 300) {
    throw new Error('Supabase ' + method + ' ' + path + ' → HTTP ' + code + ' ' + String(text).slice(0, 300));
  }
  if (!text) return null;
  try { return JSON.parse(text); } catch (e) { return text; }
}

function sbxUpsert_(table, rows, onConflict, chunk) {
  if (!rows || !rows.length) return 0;
  var size = chunk || 400;
  var sent = 0;
  for (var i = 0; i < rows.length; i += size) {
    var part = rows.slice(i, i + size);
    var path = table + (onConflict ? '?on_conflict=' + encodeURIComponent(onConflict) : '');
    sbxFetch_('POST', path, part, 'resolution=merge-duplicates,return=minimal');
    sent += part.length;
  }
  return sent;
}

function sbxInsert_(table, rows, chunk) {
  if (!rows || !rows.length) return 0;
  var size = chunk || 400;
  var sent = 0;
  for (var i = 0; i < rows.length; i += size) {
    var part = rows.slice(i, i + size);
    sbxFetch_('POST', table, part, 'return=minimal');
    sent += part.length;
  }
  return sent;
}

function sbxLog_(kind, detail) {
  try { sbxInsert_('sync_log', [{ kind: kind, detail: detail || null }]); } catch (e) {}
}

function sbxSha256Hex_(s) {
  var raw = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(s == null ? '' : s), Utilities.Charset.UTF_8);
  var hex = '';
  for (var i = 0; i < raw.length; i++) {
    var b = (raw[i] + 256) % 256;
    hex += ('0' + b.toString(16)).slice(-2);
  }
  return hex;
}

function sbxIsTrue_(val) {
  return val === true || String(val == null ? '' : val).trim().toUpperCase() === 'TRUE';
}

function sbxNum_(v) {
  if (typeof v === 'number') return isNaN(v) ? 0 : v;
  var n = Number(String(v == null ? '' : v).replace(/[,원\s]/g, ''));
  return isNaN(n) ? 0 : n;
}

/* 시트 문자열/날짜 정규화 */
function sbxDateStr_(v) {
  if (v instanceof Date) {
    try { return Utilities.formatDate(v, 'Asia/Seoul', 'yyyy-MM-dd'); } catch (e) { return ''; }
  }
  var s = String(v == null ? '' : v).trim();
  var m = s.match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
  if (m) return m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2);
  return '';
}

function sbxDateTimeStr_(v) {
  if (v instanceof Date) {
    try { return Utilities.formatDate(v, 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss'); } catch (e) { return ''; }
  }
  return String(v == null ? '' : v).trim().replace(/[.\/]/g, '-').replace(/\s+/g, ' ');
}

/* 실시간_현황 수집시각 → 'HH:mm' (Date 는 1899-12-30 기준 시각만) */
function sbxTimeHHMM_(v) {
  if (v instanceof Date) {
    try { return Utilities.formatDate(v, 'Asia/Seoul', 'HH:mm'); } catch (e) { return ''; }
  }
  var s = String(v == null ? '' : v).trim();
  if (!s) return '';
  var m = s.match(/(\d{1,2})\s*[:시]\s*(\d{2})/);
  if (m) return ('0' + m[1]).slice(-2) + ':' + m[2];
  var n = Number(s);
  if (!isNaN(n) && n >= 0 && n < 1) {
    var mins = Math.round(n * 24 * 60);
    return ('0' + Math.floor(mins / 60)).slice(-2) + ':' + ('0' + (mins % 60)).slice(-2);
  }
  return '';
}

/* 'HH:mm' → 쿠팡 영업일 기준 분 (00:00~05:59 = +1440) */
function sbxAtMins_(hhmm) {
  var m = String(hhmm || '').match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  var mins = Number(m[1]) * 60 + Number(m[2]);
  if (mins < 360) mins += 1440;
  return mins;
}

function sbxTable_(ss, sheetName) {
  var sh = ss.getSheetByName(sheetName);
  if (!sh) return { headers: [], idx: {}, rows: [] };
  var lastRow = sh.getLastRow();
  var lastCol = sh.getLastColumn();
  if (lastRow < 1 || lastCol < 1) return { headers: [], idx: {}, rows: [] };
  var vals = sh.getRange(1, 1, lastRow, lastCol).getValues();
  var headers = vals[0].map(function (h) { return String(h == null ? '' : h).trim(); });
  var idx = {};
  headers.forEach(function (h, i) { if (h && idx[h] === undefined) idx[h] = i; });
  return { headers: headers, idx: idx, rows: vals.slice(1) };
}

function sbxCell_(t, r, h) {
  var i = t.idx[h];
  if (i === undefined) return '';
  var v = r[i];
  return v == null ? '' : v;
}

function sbxNowIso_() { return new Date().toISOString(); }

/* ------------------------------------------------------------------ */
/* 감시 상태 노트 → 상태 (Apps Script adminStateFromNote_ 와 동일 규칙)     */
/* ------------------------------------------------------------------ */
function sbxStateFromNote_(note) {
  var s = String(note == null ? '' : note).trim().toUpperCase();
  if (!s) return '';
  if (s.indexOf('DELIVERING') >= 0) return 'delivering';
  if (s.indexOf('WAITING') >= 0) return 'waiting';
  if (/(^|[^A-Z])OFF([^A-Z]|$)/.test(s)) return 'offline';
  if (/(^|[^A-Z])ON([^A-Z]|$)/.test(s)) return 'online';
  return '';
}

/* ------------------------------------------------------------------ */
/* 변환기 (시트 → Supabase 행)                                          */
/* ------------------------------------------------------------------ */

function sbxBuildRiders_(ss) {
  var t = sbxTable_(ss, 'USERS');
  var out = [];
  t.rows.forEach(function (r) {
    var uid = String(sbxCell_(t, r, 'USER_ID')).trim();
    if (!uid) return;
    var pin = String(sbxCell_(t, r, 'PIN_HASH')).trim();
    var hash = pin ? (/^[0-9a-f]{64}$/i.test(pin) ? pin.toLowerCase() : sbxSha256Hex_(pin)) : null;
    var blocked = sbxIsTrue_(sbxCell_(t, r, 'IS_BLOCKED'));
    var locked = sbxIsTrue_(sbxCell_(t, r, 'IS_LOCKED'));
    var fail = Math.round(sbxNum_(sbxCell_(t, r, 'FAIL_COUNT')));
    out.push({
      user_id: uid,
      name: String(sbxCell_(t, r, 'NAME')).trim(),
      role: String(sbxCell_(t, r, 'ROLE')).trim().toUpperCase() || 'RIDER',
      pin_sha256: hash,
      has_pin: !!pin,
      is_blocked: blocked,
      is_locked: locked,
      fail_count: fail,
      updated_at: sbxDateTimeStr_(sbxCell_(t, r, 'UPDATED_AT')),
      data: { USER_ID: uid, NAME: String(sbxCell_(t, r, 'NAME')).trim(), ROLE: String(sbxCell_(t, r, 'ROLE')).trim().toUpperCase(), IS_BLOCKED: blocked, FAIL_COUNT: fail, IS_LOCKED: locked, UPDATED_AT: sbxDateTimeStr_(sbxCell_(t, r, 'UPDATED_AT')) },
      synced_at: sbxNowIso_()
    });
  });
  return out;
}

function sbxBuildAdmins_(ss) {
  var t = sbxTable_(ss, 'ADMINS');
  var out = [];
  t.rows.forEach(function (r) {
    var uid = String(sbxCell_(t, r, 'USER_ID')).trim();
    if (!uid) return;
    var pin = String(sbxCell_(t, r, 'PIN_HASH')).trim();
    var hash = pin ? (/^[0-9a-f]{64}$/i.test(pin) ? pin.toLowerCase() : sbxSha256Hex_(pin)) : null;
    var note = String(sbxCell_(t, r, 'NOTE')).trim();
    out.push({
      user_id: uid,
      name: String(sbxCell_(t, r, 'NAME')).trim(),
      role: String(sbxCell_(t, r, 'ROLE')).trim().toUpperCase(),
      pin_sha256: hash,
      has_pin: !!pin,
      is_active: sbxIsTrue_(sbxCell_(t, r, 'IS_ACTIVE')),
      note: note,
      data: { USER_ID: uid, NAME: String(sbxCell_(t, r, 'NAME')).trim(), ROLE: String(sbxCell_(t, r, 'ROLE')).trim().toUpperCase(), IS_ACTIVE: sbxIsTrue_(sbxCell_(t, r, 'IS_ACTIVE')), NOTE: note },
      synced_at: sbxNowIso_()
    });
  });
  return out;
}

/* 실시간_현황/아카이브 시트 → 행 배열 */
function sbxBuildRealtimeRows_(ss, sheetName) {
  var t = sbxTable_(ss, sheetName);
  var out = [];
  t.rows.forEach(function (r) {
    var uid = String(sbxCell_(t, r, 'USER_ID')).trim();
    if (!uid) return;
    var date = sbxDateStr_(sbxCell_(t, r, '기준일'));
    var at = sbxTimeHHMM_(sbxCell_(t, r, '수집시각'));
    if (!date || !at) return;
    out.push({
      biz_date: date,
      collected_at: at,
      at_mins: sbxAtMins_(at),
      user_id: uid,
      reject_raw: Math.round(sbxNum_(sbxCell_(t, r, '거절무시_원본')) * 10) / 10,
      cancel_raw: Math.round(sbxNum_(sbxCell_(t, r, '취소_원본')) * 10) / 10,
      done_raw: Math.round(sbxNum_(sbxCell_(t, r, '완료_원본')) * 10) / 10,
      cancel_est: Math.round(sbxNum_(sbxCell_(t, r, '취소_추정'))),
      done_est: Math.round(sbxNum_(sbxCell_(t, r, '완료_추정'))),
      note: String(sbxCell_(t, r, '비고')).slice(0, 200)
    });
  });
  return out;
}

/* 한 배치(rows: {user_id, done_est, cancel_est, done_raw, cancel_raw, note}) → live_summary 1행 */
function sbxSummaryFromRows_(date, at, rows) {
  var s = { biz_date: date, collected_at: at, at_mins: sbxAtMins_(at), rider_count: 0, online: 0, delivering: 0, waiting: 0, off: 0, done_raw_sum: 0, cancel_raw_sum: 0, done_est_sum: 0, cancel_est_sum: 0 };
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    var uid = String(r.user_id || '').trim();
    if (!uid || uid.indexOf('전체') === 0) continue;
    s.rider_count++;
    s.done_raw_sum += sbxNum_(r.done_raw);
    s.cancel_raw_sum += sbxNum_(r.cancel_raw);
    s.done_est_sum += Math.round(sbxNum_(r.done_est));
    s.cancel_est_sum += Math.round(sbxNum_(r.cancel_est));
    var st = sbxStateFromNote_(r.note);
    if (st === 'delivering') { s.delivering++; s.online++; }
    else if (st === 'waiting') { s.waiting++; s.online++; }
    else if (st === 'online') { s.online++; }
    else if (st === 'offline') { s.off++; }
  }
  s.done_raw_sum = Math.round(s.done_raw_sum * 10) / 10;
  s.cancel_raw_sum = Math.round(s.cancel_raw_sum * 10) / 10;
  s.synced_at = sbxNowIso_();
  return s;
}

function sbxBuildWeeklyStats_(ss) {
  var t = sbxTable_(ss, '주간_실적');
  var out = [];
  t.rows.forEach(function (r) {
    var uid = String(sbxCell_(t, r, 'USER_ID')).trim();
    if (!uid) return;
    out.push({
      user_id: uid,
      period_text: String(sbxCell_(t, r, '기간표시')).trim(),
      done: Math.round(sbxNum_(sbxCell_(t, r, '이번주완료'))),
      diff_text: String(sbxCell_(t, r, '대비표시')).trim(),
      upload_at: String(sbxCell_(t, r, '업로드일시')).trim(),
      deduct_count: Math.round(sbxNum_(sbxCell_(t, r, '차감건수'))),
      data: { prev_done: Math.round(sbxNum_(sbxCell_(t, r, '전주완료'))), diff_text: String(sbxCell_(t, r, '대비표시')).trim(), deduct_text: String(sbxCell_(t, r, '차감표시')).trim() },
      synced_at: sbxNowIso_()
    });
  });
  return out;
}

function sbxBuildWeeklyRanking_(ss) {
  var t = sbxTable_(ss, '주간_랭킹');
  var out = [];
  t.rows.forEach(function (r, i) {
    var rank = Math.round(sbxNum_(sbxCell_(t, r, '순위')));
    var count = Math.round(sbxNum_(sbxCell_(t, r, '완료건수')));
    var text = String(sbxCell_(t, r, '순위표시')).trim();
    if (!rank && !count && !text) return;
    out.push({ row_no: i + 1, rank: rank, count: count, text: text, period: String(sbxCell_(t, r, '기간표시')).trim(), synced_at: sbxNowIso_() });
  });
  return out;
}

function sbxBuildWeeklySettlements_(ss) {
  var t = sbxTable_(ss, 'SUMMARY');
  var out = [];
  t.rows.forEach(function (r) {
    var uid = String(sbxCell_(t, r, 'USER_ID')).trim();
    var wl = String(sbxCell_(t, r, 'WEEK_LABEL')).trim();
    if (!uid || !wl) return;
    var d = {};
    for (var i = 0; i < t.headers.length; i++) {
      var h = t.headers[i]; if (!h) continue;
      var v = r[i];
      d[h] = (v instanceof Date) ? sbxDateTimeStr_(v) : v;
    }
    out.push({
      user_id: uid, week_label: wl,
      total_payout: Math.round(sbxNum_(sbxCell_(t, r, 'TOTAL_PAYOUT'))),
      data: d, synced_at: sbxNowIso_()
    });
  });
  return out;
}

function sbxBuildMetaWeeks_(ss) {
  var t = sbxTable_(ss, 'META_WEEKS');
  var out = [];
  t.rows.forEach(function (r) {
    var wl = String(sbxCell_(t, r, 'WEEK_LABEL')).trim();
    if (!wl) return;
    out.push({ week_label: wl, sort_order: sbxNum_(sbxCell_(t, r, 'SORT_ORDER')), synced_at: sbxNowIso_() });
  });
  return out;
}

function sbxBuildMission_(ss) {
  var t = sbxTable_(ss, '미션_설정');
  var out = [];
  t.rows.forEach(function (r, i) {
    var a = r[0], b = r[1], c = r[2];
    if ((a == null || a === '') && (b == null || b === '') && (c == null || c === '')) return;
    var aText = (a instanceof Date) ? sbxDateStr_(a) : String(a == null ? '' : a).trim();
    out.push({ row_no: i + 1, data: { key: aText, value: (b instanceof Date) ? sbxDateTimeStr_(b) : b, desc: String(c == null ? '' : c).trim() }, synced_at: sbxNowIso_() });
  });
  return out;
}

function sbxBuildDeductions_(ss) {
  var t = sbxTable_(ss, '일정산_차감');
  var out = [];
  t.rows.forEach(function (r) {
    var uid = String(sbxCell_(t, r, '성함')).trim();
    if (!uid) return;
    out.push({
      base_date: sbxDateStr_(sbxCell_(t, r, '기준일')) || null,
      user_id: uid,
      order_date: sbxDateStr_(sbxCell_(t, r, '주문일자')) || null,
      short_id: String(sbxCell_(t, r, '축약형ID')).trim(),
      store: String(sbxCell_(t, r, '스토어명')).trim(),
      reason: String(sbxCell_(t, r, '구분')).trim(),
      assigned_at: sbxDateTimeStr_(sbxCell_(t, r, '배정시간')),
      menu_price: Math.round(sbxNum_(sbxCell_(t, r, '메뉴가'))),
      delivery_fee: Math.round(sbxNum_(sbxCell_(t, r, '배달비'))),
      amount: Math.round(sbxNum_(sbxCell_(t, r, '금액'))),
      data: { uploaded_at: sbxDateTimeStr_(sbxCell_(t, r, '업로드일시')) },
      synced_at: sbxNowIso_()
    });
  });
  return out;
}

function sbxBuildDailySettlements_(ss) {
  var t = sbxTable_(ss, '일정산_완료');
  var out = [];
  t.rows.forEach(function (r) {
    var d = sbxDateStr_(sbxCell_(t, r, '기준일'));
    var nm = String(sbxCell_(t, r, '성함')).trim();
    if (!d || !nm) return;
    out.push({
      biz_date: d, user_id: nm, name: nm,
      completed: Math.round(sbxNum_(sbxCell_(t, r, '완료건수'))),
      uploaded_at: sbxDateTimeStr_(sbxCell_(t, r, '업로드일시')),
      synced_at: sbxNowIso_()
    });
  });
  return out;
}

function sbxBuildActiveStatus_(ss) {
  var t = sbxTable_(ss, '기사_활성상태');
  var out = [];
  t.rows.forEach(function (r) {
    var uid = String(sbxCell_(t, r, 'USER_ID')).trim();
    if (!uid) return;
    out.push({
      user_id: uid,
      name: String(sbxCell_(t, r, 'NAME')).trim(),
      phone: String(sbxCell_(t, r, 'PHONE')).trim(),
      active: String(sbxCell_(t, r, 'ACTIVE')).trim().toUpperCase(),
      updated_at: sbxDateTimeStr_(sbxCell_(t, r, 'UPDATED_AT')),
      note: String(sbxCell_(t, r, 'NOTE')).trim(),
      synced_at: sbxNowIso_()
    });
  });
  return out;
}

function sbxBuildVendorCommands_(ss) {
  var t = sbxTable_(ss, '벤더_명령큐');
  var out = [];
  t.rows.forEach(function (r) {
    var id = String(sbxCell_(t, r, 'CMD_ID')).trim();
    if (!id) return;
    out.push({
      cmd_id: id,
      created_at: sbxDateTimeStr_(sbxCell_(t, r, 'CREATED_AT')),
      requested_by: String(sbxCell_(t, r, 'REQUESTED_BY')).trim(),
      type: String(sbxCell_(t, r, 'TYPE')).trim().toUpperCase(),
      rider_name: String(sbxCell_(t, r, 'RIDER_NAME')).trim(),
      phone: String(sbxCell_(t, r, 'PHONE')).trim(),
      target_active: String(sbxCell_(t, r, 'TARGET_ACTIVE')).trim().toUpperCase(),
      branch: String(sbxCell_(t, r, 'BRANCH')).trim(),
      role: String(sbxCell_(t, r, 'ROLE')).trim(),
      note: String(sbxCell_(t, r, 'NOTE')).trim(),
      status: String(sbxCell_(t, r, 'STATUS')).trim().toUpperCase(),
      updated_at: sbxDateTimeStr_(sbxCell_(t, r, 'UPDATED_AT')),
      result_msg: String(sbxCell_(t, r, 'RESULT_MSG')).trim(),
      synced_at: sbxNowIso_()
    });
  });
  return out;
}

function sbxBuildAccessLogs_(ss) {
  var t = sbxTable_(ss, '기사_접속로그');
  var out = [];
  t.rows.forEach(function (r) {
    var uid = String(sbxCell_(t, r, 'USER_ID')).trim();
    if (!uid) return;
    out.push({
      ts: sbxDateTimeStr_(sbxCell_(t, r, 'TIMESTAMP')),
      user_id: uid,
      name: String(sbxCell_(t, r, 'NAME')).trim(),
      event: String(sbxCell_(t, r, 'EVENT')).trim().toUpperCase() || 'APP_OPEN',
      app_ver: String(sbxCell_(t, r, 'APP_VER')).trim(),
      device: String(sbxCell_(t, r, 'DEVICE')).trim(),
      source: 'sheet',
      synced_at: sbxNowIso_()
    });
  });
  return out;
}

function sbxBuildSettleFlags_(ss) {
  var t = sbxTable_(ss, '정산_감지_깃발');
  var out = [];
  t.rows.forEach(function (r) {
    var kind = String(sbxCell_(t, r, '종류')).trim();
    if (!kind) return;
    out.push({
      kind: kind,
      latest_key: String(sbxCell_(t, r, '최신키')).trim(),
      file_name: String(sbxCell_(t, r, '파일명')).trim(),
      detected_at: sbxDateTimeStr_(sbxCell_(t, r, '감지시각')),
      status: String(sbxCell_(t, r, '상태')).trim().toUpperCase(),
      processed_at: sbxDateTimeStr_(sbxCell_(t, r, '처리시각')),
      note: String(sbxCell_(t, r, '비고')).trim(),
      synced_at: sbxNowIso_()
    });
  });
  return out;
}

function sbxBuildContacts_(ss) {
  var t = sbxTable_(ss, '연락처');
  var out = [];
  t.rows.forEach(function (r) {
    var uid = String(sbxCell_(t, r, 'USER_ID')).trim();
    if (!uid) return;
    out.push({ user_id: uid, name: String(sbxCell_(t, r, 'NAME')).trim(), phone: String(sbxCell_(t, r, 'PHONE')).trim(), updated_at: sbxDateTimeStr_(sbxCell_(t, r, 'UPDATED_AT')), synced_at: sbxNowIso_() });
  });
  return out;
}

function sbxBuildFavorites_(ss) {
  var t = sbxTable_(ss, '관리자_즐겨찾기');
  var out = [];
  t.rows.forEach(function (r) {
    var a = String(sbxCell_(t, r, 'ADMIN_ID')).trim();
    var u = String(sbxCell_(t, r, 'USER_ID')).trim();
    if (!a || !u) return;
    out.push({ admin_id: a, user_id: u, created_at: sbxDateTimeStr_(sbxCell_(t, r, 'CREATED_AT')), synced_at: sbxNowIso_() });
  });
  return out;
}

function sbxBuildCommute_(ss) {
  var t = sbxTable_(ss, '출퇴근_기록');
  var out = [];
  t.rows.forEach(function (r) {
    var uid = String(sbxCell_(t, r, 'USER_ID')).trim();
    var d = sbxDateStr_(sbxCell_(t, r, '날짜'));
    if (!uid || !d) return;
    out.push({ user_id: uid, work_date: d, first_assign: String(sbxCell_(t, r, '첫배정')).trim(), last_done: String(sbxCell_(t, r, '마지막완료')).trim(), done_count: Math.round(sbxNum_(sbxCell_(t, r, '완료건수'))), synced_at: sbxNowIso_() });
  });
  return out;
}

function sbxBuildDashboard_(ss) {
  var t = sbxTable_(ss, '지사_대시보드');
  var out = [];
  for (var i = 0; i < t.rows.length; i++) {
    var k = String(sbxCell_(t, t.rows[i], 'KEY')).trim();
    if (!k) continue;
    var rawV = sbxCell_(t, t.rows[i], 'VALUE');
    var val = null;
    try { val = JSON.parse(String(rawV)); } catch (eP) { val = { _raw: String(rawV == null ? '' : rawV) }; }
    out.push({ key: k, value: val, updated_at: sbxDateTimeStr_(sbxCell_(t, t.rows[i], 'UPDATED_AT')), synced_at: sbxNowIso_() });
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* v1.2 (2027-01-02): 신규 기사 자동 등록 — USERS·연락처 누락 방지        */
/*  · 원본 USERS 에 없는 기사 ID 만 append (기존 행은 그대로 보존)        */
/*  · 후보: 일정산_완료·일정산_차감·주간_실적의 기사 ID +                 */
/*          실시간_현황(또는 방금 들어온 matrix)의 '실제 활동' 기사      */
/*          (완료·취소 추정 > 0 또는 DELIVERING/WAITING/ON)             */
/*  · 실시간 최신 배치에는 송파중앙 명단 전체(약 208명)가 매번 0건·OFF 로 */
/*    들어 있어, 단순히 모든 ID 를 넣으면 잠만 자는 휴면 로스터(약 63명)   */
/*    까지 USERS 에 들어가 다음 주간 정산 때 blockInactiveRiders 로 차단   */
/*    된다. 그래서 실시간은 '활동이 확인된 기사'만 후보로 삼는다.         */
/*  · 관리자용 앱 기사정산 목록(adminListRiders)은 연락처(오늘자 명단) 기준 */
/*    이라, 새 기사는 연락처에도 없으면 검색에 안 뜬다 → 함께 추가한다.   */
/* ------------------------------------------------------------------ */

var SBX_RIDER_ID_RE = /^[가-힣A-Za-z_][가-힣A-Za-z0-9_]*\d{4}$/;

function sbxIsActiveRealtimeValues_(doneEst, cancelEst, note) {
  if (sbxNum_(doneEst) > 0 || sbxNum_(cancelEst) > 0) return true;
  var st = sbxStateFromNote_(note);
  return st === 'delivering' || st === 'waiting' || st === 'online';
}

/* 활동/정산 데이터에 등장한 기사 ID 후보 목록 (USERS·연락처 기존 여부와 무관) */
function sbxCollectRiderCandidates_(ss, opts) {
  opts = opts || {};
  var exempt = {};
  try {
    if (typeof PORTAL_CFG !== 'undefined' && PORTAL_CFG.EXEMPT_USERS) {
      PORTAL_CFG.EXEMPT_USERS.forEach(function (x) { exempt[String(x == null ? '' : x).trim()] = true; });
    }
  } catch (eEx) {}
  var found = [];
  var seen = {};
  function consider(uid) {
    uid = String(uid == null ? '' : uid).trim();
    if (!uid || seen[uid] || exempt[uid]) return;
    if (uid.indexOf('전체') === 0) return;
    if (!SBX_RIDER_ID_RE.test(uid)) return;
    seen[uid] = true;
    found.push(uid);
  }
  if (opts.matrix && opts.matrix.length) {
    // pushRealtimeBatch 직후 메모리 matrix: [uid, date, at, rejectRaw, cancelRaw, doneRaw, cancelEst, doneEst, note]
    opts.matrix.forEach(function (m) {
      if (!sbxIsActiveRealtimeValues_(m[7], m[6], m[8])) return;
      consider(m[0]);
    });
  } else {
    // 실시간_현황 시트(오늘 최신 배치들) — 활동 있는 행만
    var rtT = sbxTable_(ss, '실시간_현황');
    rtT.rows.forEach(function (r) {
      if (!sbxIsActiveRealtimeValues_(sbxCell_(rtT, r, '완료_추정'), sbxCell_(rtT, r, '취소_추정'), sbxCell_(rtT, r, '비고'))) return;
      consider(sbxCell_(rtT, r, 'USER_ID'));
    });
  }
  if (!opts.skipDaily) {
    var dnT = sbxTable_(ss, '일정산_완료');
    dnT.rows.forEach(function (r) { consider(sbxCell_(dnT, r, '성함')); });
    var ddT = sbxTable_(ss, '일정산_차감');
    ddT.rows.forEach(function (r) { consider(sbxCell_(ddT, r, '성함')); });
    var wsT = sbxTable_(ss, '주간_실적');
    wsT.rows.forEach(function (r) { consider(sbxCell_(wsT, r, 'USER_ID')); });
  }
  return found;
}

/* 연락처에 추가할 '최근 활동' 후보 — 실시간 활동(완료·취소>0 또는 온라인) + 이번 주 주간_실적.
   일정산_완료 전체(12-09~)를 쓰면 예전에 그만둔 기사까지 연락처에 다시 올라와 숨김이 풀리므로,
   연락처에는 최근(이번 주) 데이터가 있는 기사만 추가한다. */
function sbxCollectRecentContactCandidates_(ss, opts) {
  opts = opts || {};
  var exempt = {};
  try {
    if (typeof PORTAL_CFG !== 'undefined' && PORTAL_CFG.EXEMPT_USERS) {
      PORTAL_CFG.EXEMPT_USERS.forEach(function (x) { exempt[String(x == null ? '' : x).trim()] = true; });
    }
  } catch (eEx) {}
  var found = [];
  var seen = {};
  function consider(uid) {
    uid = String(uid == null ? '' : uid).trim();
    if (!uid || seen[uid] || exempt[uid]) return;
    if (uid.indexOf('전체') === 0) return;
    if (!SBX_RIDER_ID_RE.test(uid)) return;
    seen[uid] = true;
    found.push(uid);
  }
  if (opts.matrix && opts.matrix.length) {
    opts.matrix.forEach(function (m) {
      if (!sbxIsActiveRealtimeValues_(m[7], m[6], m[8])) return;
      consider(m[0]);
    });
  } else {
    var rtT = sbxTable_(ss, '실시간_현황');
    rtT.rows.forEach(function (r) {
      if (!sbxIsActiveRealtimeValues_(sbxCell_(rtT, r, '완료_추정'), sbxCell_(rtT, r, '취소_추정'), sbxCell_(rtT, r, '비고'))) return;
      consider(sbxCell_(rtT, r, 'USER_ID'));
    });
  }
  if (!opts.skipDaily) {
    var wsT = sbxTable_(ss, '주간_실적');
    wsT.rows.forEach(function (r) { consider(sbxCell_(wsT, r, 'USER_ID')); });
  }
  return found;
}

/* 연락처 시트(=관리자 앱 기사정산 명단)에 없는 기사만 append. 추가된 ID 배열 반환 */
function sbxEnsureContactsForIds_(ss, ids) {
  var added = [];
  if (!ids || !ids.length) return added;
  var sh = ss.getSheetByName('연락처');
  if (!sh) return added;
  var t = sbxTable_(ss, '연락처');
  if (t.idx['USER_ID'] === undefined) return added;
  var have = {};
  t.rows.forEach(function (r) {
    var u = String(sbxCell_(t, r, 'USER_ID')).trim();
    if (u) have[u] = true;
  });
  var phoneByUid = {};
  try {
    var actT = sbxTable_(ss, '기사_활성상태');
    actT.rows.forEach(function (r) {
      var u = String(sbxCell_(actT, r, 'USER_ID')).trim();
      var p = String(sbxCell_(actT, r, 'PHONE')).trim();
      if (u && p) phoneByUid[u] = p;
    });
  } catch (eA) {}
  var nowText = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss');
  var headers = t.headers;
  var rows = [];
  ids.forEach(function (uid) {
    uid = String(uid == null ? '' : uid).trim();
    if (!uid || have[uid]) return;
    have[uid] = true;
    var row = new Array(headers.length).fill('');
    row[t.idx['USER_ID']] = uid;
    if (t.idx['NAME'] !== undefined) row[t.idx['NAME']] = uid.replace(/\d{4}$/, '');
    if (t.idx['PHONE'] !== undefined) row[t.idx['PHONE']] = phoneByUid[uid] || '';
    if (t.idx['UPDATED_AT'] !== undefined) row[t.idx['UPDATED_AT']] = nowText;
    rows.push(row);
    added.push(uid);
  });
  if (rows.length) {
    sh.getRange(sh.getLastRow() + 1, 1, rows.length, headers.length).setValues(rows);
  }
  return added;
}

/* USERS·연락처에 없는 신규 기사만 안전하게 append + riders·contacts 미러 즉시 갱신.
   반환: { ok, added:[ids], contactsAdded:[ids], mirrored:boolean, error? } */
function sbxEnsureUsersFromLiveAndDaily_(ss, opts) {
  try {
    opts = opts || {};
    var ssx = ss || SpreadsheetApp.openById(SBX_SS_ID);
    var candidates = sbxCollectRiderCandidates_(ssx, opts);
    if (!candidates.length) return { ok: true, added: [], contactsAdded: [], mirrored: false };

    // 1) USERS 에 없는 기사만 append (기존 행은 그대로 — syncUsersPreserveState 가 처리)
    var usersT = sbxTable_(ssx, 'USERS');
    var hasUser = {};
    usersT.rows.forEach(function (r) {
      var uid = String(sbxCell_(usersT, r, 'USER_ID')).trim();
      if (uid) hasUser[uid] = true;
    });
    var newUsers = candidates.filter(function (u) { return !hasUser[u]; });
    if (newUsers.length) {
      var usersSh = ssx.getSheetByName('USERS');
      if (!usersSh) return { ok: false, added: [], contactsAdded: [], error: 'NO_USERS_SHEET' };
      if (typeof syncUsersPreserveState !== 'function') return { ok: false, added: [], contactsAdded: [], error: 'NO_SYNC_USERS_FN' };
      syncUsersPreserveState(usersSh, newUsers);
    }

    // 2) 연락처(관리자 앱 기사정산 명단)에 없는 기사도 append → 관리자 앱 검색에 뜨게
    //    (연락처에는 '최근 활동' 후보만 — 예전 퇴사 기사 숨김 유지)
    var recentContactCandidates = sbxCollectRecentContactCandidates_(ssx, opts);
    var contactsAdded = sbxEnsureContactsForIds_(ssx, recentContactCandidates);

    // 3) 미러 즉시 갱신
    if (newUsers.length) {
      try { if (typeof riderCacheBump_ === 'function') riderCacheBump_(); } catch (eBump) {}
      sbxUpsert_('riders', sbxBuildRiders_(ssx), 'user_id');
    }
    if (contactsAdded.length) {
      var contacts = sbxBuildContacts_(ssx);
      if (contacts.length) sbxUpsert_('contacts', contacts, 'user_id');
    }
    if (newUsers.length || contactsAdded.length) {
      sbxLog_('auto_register', { added: newUsers, contacts_added: contactsAdded });
    }
    return { ok: true, added: newUsers, contactsAdded: contactsAdded, mirrored: (newUsers.length + contactsAdded.length) > 0 };
  } catch (e) {
    try { sbxLog_('auto_register_error', { error: String(e && e.message ? e.message : e) }); } catch (e2) {}
    return { ok: false, added: [], contactsAdded: [], mirrored: false, error: String(e && e.message ? e.message : e) };
  }
}

/* ------------------------------------------------------------------ */
/* 실시간 훅 (pushRealtimeBatch 에서 호출)                                */
/* ------------------------------------------------------------------ */

function sbxMirrorRealtimeBatch_(date, updatedAt, matrix) {
  var at = sbxTimeHHMM_(updatedAt);
  var rows = matrix.map(function (m) {
    var uid = String(m[0] == null ? '' : m[0]).trim();
    var note = String(m[8] == null ? '' : m[8]).slice(0, 200);
    return {
      biz_date: date,
      collected_at: at,
      at_mins: sbxAtMins_(at),
      user_id: uid,
      reject_raw: sbxNum_(m[3]),
      cancel_raw: sbxNum_(m[4]),
      done_raw: sbxNum_(m[5]),
      cancel_est: Math.round(sbxNum_(m[6])),
      done_est: Math.round(sbxNum_(m[7])),
      note: note,
      synced_at: sbxNowIso_()
    };
  }).filter(function (x) { return !!x.user_id; });
  if (!rows.length) return;
  sbxUpsert_('live_riders', rows, 'biz_date,collected_at,user_id', 300);
  sbxUpsert_('live_summary', [sbxSummaryFromRows_(date, at, rows)], 'biz_date,collected_at');
}

/* pushRealtimeBatch 훅: 배치 직후 한 번에 (active 상태 포함) 반영 */
function sbxAfterRealtimeBatch_(ss, date, updatedAt, matrix) {
  sbxMirrorRealtimeBatch_(date, updatedAt, matrix);
  // 활성상태는 시트에 upsert 된 뒤이므로 시트 전체(약 207행)를 다시 올린다
  var act = sbxBuildActiveStatus_(ss);
  if (act.length) sbxUpsert_('rider_active_status', act, 'user_id', 300);
  // v1.2: 이 배치에서 활동이 확인된 신규 기사를 USERS(원본)+연락처+riders(미러)에 자동 등록 (실패해도 본업은 성공)
  try { sbxEnsureUsersFromLiveAndDaily_(ss, { matrix: matrix, skipDaily: true }); } catch (eAuto) {}
}

/* riderLogAccess_ 훅: 시트에 적은 1행을 Supabase 에도 insert */
function sbxMirrorAccessLogRow_(ts, uid, nm, ev, ver, dev) {
  sbxInsert_('rider_access_logs', [{ ts: ts, user_id: uid, name: nm, event: ev, app_ver: ver, device: dev, source: 'sheet', synced_at: sbxNowIso_() }]);
}

/* 벤더 명령큐 변경 훅: 전체(수십 행) upsert */
function sbxMirrorVendorCommands_(ss) {
  var rows = sbxBuildVendorCommands_(ss);
  if (rows.length) sbxUpsert_('vendor_commands', rows, 'cmd_id', 200);
  var act = sbxBuildActiveStatus_(ss);
  if (act.length) sbxUpsert_('rider_active_status', act, 'user_id', 300);
}

/* 대시보드 스냅샷 훅 */
function sbxMirrorDashboardRow_(key, valueObj, updatedAt) {
  sbxUpsert_('dashboard_snapshots', [{ key: key || 'snapshot', value: valueObj, updated_at: updatedAt, synced_at: sbxNowIso_() }], 'key');
}

/* ------------------------------------------------------------------ */
/* 동기화 오케스트레이션                                                */
/* ------------------------------------------------------------------ */

function sbxSig_(ss, sheetName) {
  var sh = ss.getSheetByName(sheetName);
  if (!sh) return 'none';
  var lr = sh.getLastRow(), lc = sh.getLastColumn();
  if (lr < 1 || lc < 1) return '0';
  var last = sh.getRange(lr, 1, 1, Math.min(lc, 6)).getValues()[0].join('|');
  return lr + '|' + last;
}

function sbxChanged_(ss, sheetName, key) {
  var props = PropertiesService.getScriptProperties();
  var sig = sbxSig_(ss, sheetName);
  var k = SBX_SIG_PREFIX + key;
  if (props.getProperty(k) === sig) return false;
  props.setProperty(k, sig);
  return true;
}

function supabaseBackfillAll() {
  var ss = SpreadsheetApp.openById(SBX_SS_ID);
  var res = {};
  try {
    // v1.2: 백필 전에 누락 신규 기사를 USERS·연락처에 먼저 등록
    try { res.auto_register = sbxEnsureUsersFromLiveAndDaily_(ss, {}); } catch (eAuto) {}
    res.riders = sbxUpsert_('riders', sbxBuildRiders_(ss), 'user_id');
    res.admins = sbxUpsert_('admins', sbxBuildAdmins_(ss), 'user_id');
    res.weekly_stats = sbxUpsert_('weekly_stats', sbxBuildWeeklyStats_(ss), 'user_id');
    res.weekly_ranking = sbxUpsert_('weekly_ranking', sbxBuildWeeklyRanking_(ss), 'row_no');
    res.weekly_settlements = sbxUpsert_('weekly_settlements', sbxBuildWeeklySettlements_(ss), 'user_id,week_label', 200);
    res.meta_weeks = sbxUpsert_('meta_weeks', sbxBuildMetaWeeks_(ss), 'week_label');
    res.mission_config = sbxUpsert_('mission_config', sbxBuildMission_(ss), 'row_no');
    res.daily_settlements = sbxUpsert_('daily_settlements', sbxBuildDailySettlements_(ss), 'biz_date,user_id', 400);
    res.rider_active_status = sbxUpsert_('rider_active_status', sbxBuildActiveStatus_(ss), 'user_id');
    res.vendor_commands = sbxUpsert_('vendor_commands', sbxBuildVendorCommands_(ss), 'cmd_id');
    res.settle_flags = sbxUpsert_('settle_flags', sbxBuildSettleFlags_(ss), 'kind');
    res.contacts = sbxUpsert_('contacts', sbxBuildContacts_(ss), 'user_id');
    res.favorites = sbxUpsert_('favorites', sbxBuildFavorites_(ss), 'admin_id,user_id');
    res.dashboard_snapshots = sbxUpsert_('dashboard_snapshots', sbxBuildDashboard_(ss), 'key');

    // 실시간(live_riders / live_summary) — 현재 시트에 있는 배치 전부
    var live = sbxBuildRealtimeRows_(ss, '실시간_현황');
    if (live.length) {
      res.live_riders = sbxUpsert_('live_riders', live, 'biz_date,collected_at,user_id', 300);
      var batches = {};
      live.forEach(function (x) { batches[x.biz_date + '|' + x.collected_at] = true; });
      var summaries = Object.keys(batches).map(function (k) {
        var p = k.split('|');
        return sbxSummaryFromRows_(p[0], p[1], live.filter(function (x) { return x.biz_date === p[0] && x.collected_at === p[1]; }));
      });
      res.live_summary = sbxUpsert_('live_summary', summaries, 'biz_date,collected_at');
      // 실시간_현황 시트처럼 최근 2개 배치(오늘) + 전날만 유지 — 미러가 무한히 커지지 않게 정리
      try { sbxFetch_('POST', 'rpc/api_prune_live', {}, null); } catch (ePrune) {}
    }
    var arch = sbxBuildRealtimeRows_(ss, '실시간_아카이브');
    if (arch.length) {
      arch.forEach(function (x) { x.synced_at = sbxNowIso_(); });
      res.realtime_archive = sbxUpsert_('realtime_archive', arch, 'biz_date,collected_at,user_id', 300);
    }

    // 일정산_차감: 전체 치환
    sbxFetch_('DELETE', 'daily_deductions?id=not.is.null', null, 'return=minimal');
    res.daily_deductions = sbxInsert_('daily_deductions', sbxBuildDeductions_(ss), 300);

    // 기사_접속로그: 시트분(source=sheet)만 치환, Edge 가 넣은 행(source=edge)은 보존
    sbxFetch_('DELETE', 'rider_access_logs?source=eq.sheet', null, 'return=minimal');
    res.rider_access_logs = sbxInsert_('rider_access_logs', sbxBuildAccessLogs_(ss), 300);

    // 출퇴근_기록: 전체 upsert (user_id, work_date)
    res.attendance_logs = sbxUpsert_('attendance_logs', sbxBuildCommute_(ss), 'user_id,work_date', 300);

    // 시그니처 저장 → 다음 tick 에서 불필요한 재전송 방지
    var props = PropertiesService.getScriptProperties();
    ['일정산_완료:daily_settlements', '실시간_아카이브:realtime_archive', '출퇴근_기록:attendance_logs', 'SUMMARY:weekly_settlements', '주간_실적:weekly_stats'].forEach(function (pair) {
      var p = pair.split(':');
      props.setProperty(SBX_SIG_PREFIX + p[1], sbxSig_(ss, p[0]));
    });

    res.ok = true;
  } catch (e) {
    res.ok = false;
    res.error = String(e && e.message ? e.message : e);
  }
  sbxLog_('backfill', res);
  Logger.log(JSON.stringify(res));
  return res;
}

/* 5분 트리거용: 작은 표는 매번, 큰 표는 시그니처가 바뀌었을 때만 */
function supabaseSyncTick() {
  var ss = SpreadsheetApp.openById(SBX_SS_ID);
  var res = { ok: true, at: sbxNowIso_() };
  try {
    // v1.2: 일정산_완료·일정산_차감·주간_실적·실시간_현황(활동 기사)에서 누락 신규 기사를 자동 등록
    try { res.auto_register = sbxEnsureUsersFromLiveAndDaily_(ss, {}); } catch (eAuto) {}
    res.riders = sbxUpsert_('riders', sbxBuildRiders_(ss), 'user_id');
    res.admins = sbxUpsert_('admins', sbxBuildAdmins_(ss), 'user_id');
    var live = sbxBuildRealtimeRows_(ss, '실시간_현황');
    if (live.length) {
      res.live_riders = sbxUpsert_('live_riders', live, 'biz_date,collected_at,user_id', 300);
      var batches = {};
      live.forEach(function (x) { batches[x.biz_date + '|' + x.collected_at] = true; });
      var summaries = Object.keys(batches).map(function (k) {
        var p = k.split('|');
        return sbxSummaryFromRows_(p[0], p[1], live.filter(function (x) { return x.biz_date === p[0] && x.collected_at === p[1]; }));
      });
      res.live_summary = sbxUpsert_('live_summary', summaries, 'biz_date,collected_at');
      // 실시간_현황 시트처럼 최근 2개 배치(오늘) + 전날만 유지 — 미러가 무한히 커지지 않게 정리
      try { sbxFetch_('POST', 'rpc/api_prune_live', {}, null); } catch (ePrune) {}
    }
    res.rider_active_status = sbxUpsert_('rider_active_status', sbxBuildActiveStatus_(ss), 'user_id');
    res.vendor_commands = sbxUpsert_('vendor_commands', sbxBuildVendorCommands_(ss), 'cmd_id');
    res.dashboard_snapshots = sbxUpsert_('dashboard_snapshots', sbxBuildDashboard_(ss), 'key');
    res.settle_flags = sbxUpsert_('settle_flags', sbxBuildSettleFlags_(ss), 'kind');
    res.mission_config = sbxUpsert_('mission_config', sbxBuildMission_(ss), 'row_no');
    res.meta_weeks = sbxUpsert_('meta_weeks', sbxBuildMetaWeeks_(ss), 'week_label');
    res.weekly_ranking = sbxUpsert_('weekly_ranking', sbxBuildWeeklyRanking_(ss), 'row_no');

    if (sbxChanged_(ss, '주간_실적', 'weekly_stats')) res.weekly_stats = sbxUpsert_('weekly_stats', sbxBuildWeeklyStats_(ss), 'user_id');
    if (sbxChanged_(ss, 'SUMMARY', 'weekly_settlements')) res.weekly_settlements = sbxUpsert_('weekly_settlements', sbxBuildWeeklySettlements_(ss), 'user_id,week_label', 200);
    if (sbxChanged_(ss, '일정산_완료', 'daily_settlements')) res.daily_settlements = sbxUpsert_('daily_settlements', sbxBuildDailySettlements_(ss), 'biz_date,user_id', 400);
    if (sbxChanged_(ss, '실시간_아카이브', 'realtime_archive')) {
      var arch = sbxBuildRealtimeRows_(ss, '실시간_아카이브');
      if (arch.length) res.realtime_archive = sbxUpsert_('realtime_archive', arch, 'biz_date,collected_at,user_id', 300);
    }
    if (sbxChanged_(ss, '출퇴근_기록', 'attendance_logs')) res.attendance_logs = sbxUpsert_('attendance_logs', sbxBuildCommute_(ss), 'user_id,work_date', 300);
    if (sbxChanged_(ss, '일정산_차감', 'daily_deductions') || sbxChanged_(ss, '주간_실적', 'deduct_period')) {
      sbxFetch_('DELETE', 'daily_deductions?id=not.is.null', null, 'return=minimal');
      res.daily_deductions = sbxInsert_('daily_deductions', sbxBuildDeductions_(ss), 300);
    }
    if (sbxChanged_(ss, '연락처', 'contacts')) res.contacts = sbxUpsert_('contacts', sbxBuildContacts_(ss), 'user_id');
    if (sbxChanged_(ss, '관리자_즐겨찾기', 'favorites')) res.favorites = sbxUpsert_('favorites', sbxBuildFavorites_(ss), 'admin_id,user_id');
    if (sbxChanged_(ss, '기사_접속로그', 'access_logs')) {
      sbxFetch_('DELETE', 'rider_access_logs?source=eq.sheet', null, 'return=minimal');
      res.rider_access_logs = sbxInsert_('rider_access_logs', sbxBuildAccessLogs_(ss), 300);
    }
  } catch (e) {
    res.ok = false;
    res.error = String(e && e.message ? e.message : e);
  }
  if (!res.ok) sbxLog_('tick_error', res);
  return res;
}

/* ------------------------------------------------------------------ */
/* 패리티 검증용(일회성): Apps Script 계산 결과를 sync_log 에 기록 → 삭제   */
/* ------------------------------------------------------------------ */
function supabaseParityProbe() {
  var ss = SpreadsheetApp.openById(SBX_SS_ID);
  var uids = ['정승우4804', '이정혁7008', '김명훈1615', '강승환9751', '백두현2878'];
  var out = { home: {}, summary: {}, deductions: {}, ms: {} };
  uids.forEach(function (uid) {
    try {
      var t0 = new Date().getTime();
      var h = riderBuildHome_(ss, uid);
      out.ms['home_' + uid] = new Date().getTime() - t0;
      out.home[uid] = h;
    } catch (e) { out.home[uid] = { error: String(e) }; }
    try {
      var t1 = new Date().getTime();
      out.summary[uid] = riderBuildSummary_(ss, uid, '');
      out.ms['summary_' + uid] = new Date().getTime() - t1;
    } catch (e) { out.summary[uid] = { error: String(e) }; }
    try {
      var dp = riderDeductPeriod_(ss);
      var items = riderDeductItems_(ss, uid, dp);
      out.deductions[uid] = { ok: true, user: { userId: uid }, items: items, period: dp ? dp.label : '', periodStart: dp ? dp.start : '', periodEnd: dp ? dp.end : '' };
    } catch (e) { out.deductions[uid] = { error: String(e) }; }
  });
  try {
    var t2 = new Date().getTime();
    var rt = adminRealtimeIndex_(ss);
    out.ms.adminRt = new Date().getTime() - t2;
    var contacts = adminContactsMap_(ss);
    var usersT = riderTable_(ss, ADMIN_SHEETS.USERS);
    var nameByUid = {};
    usersT.rows.forEach(function (r) {
      var uid = String(riderCell_(usersT, r, 'USER_ID')).trim();
      if (!uid) return;
      var role = String(riderCell_(usersT, r, 'ROLE')).trim().toUpperCase();
      if (role.indexOf('ADMIN') >= 0) return;
      nameByUid[uid] = String(riderCell_(usersT, r, 'NAME')).trim();
    });
    Object.keys(contacts).forEach(function (uid) {
      if (!nameByUid[uid] && contacts[uid] && contacts[uid].name) nameByUid[uid] = contacts[uid].name;
    });
    var t3 = new Date().getTime();
    var district = adminDistrictSummary_(ss, rt);
    out.ms.district = new Date().getTime() - t3;
    var weekCancel = adminWeeklyCancel_(ss, contacts, nameByUid);
    var statsT = riderTable_(ss, ADMIN_SHEETS.WEEKLY_STATS);
    var weekByUser = {};
    var weekPeriod = '';
    statsT.rows.forEach(function (r) {
      var uid = String(riderCell_(statsT, r, 'USER_ID')).trim();
      if (!uid) return;
      weekByUser[uid] = { done: Math.round(riderNum_(riderCell_(statsT, r, '이번주완료'))), diff: String(riderCell_(statsT, r, '대비표시')).trim() };
      if (!weekPeriod) { var pd = String(riderCell_(statsT, r, '기간표시')).trim(); if (pd) weekPeriod = pd; }
    });
    var t4 = new Date().getTime();
    var weekComb = adminWeekCombined_(ss, rt, weekByUser);
    out.ms.weekComb = new Date().getTime() - t4;
    var snap = adminDashboardSnapshot_(ss);
    out.admin = {
      rt: { baseDate: rt.baseDate, updatedAt: rt.updatedAt, today: rt.today, weekStart: rt.weekStart, weekEnd: rt.weekEnd },
      district: district,
      weekCancel: weekCancel,
      weekByUser: weekByUser,
      weekPeriod: weekPeriod,
      weekComb: weekComb,
      snap: snap,
      activeCount: Object.keys(adminActiveMap_(ss)).length,
      logCount: Object.keys(adminAccessLogMap_(ss)).length
    };
  } catch (e) { out.admin = { error: String(e) }; }
  sbxLog_('parity_probe', out);
  Logger.log('parity written');
  return 'parity done';
}

/* 2027-01-02 일회성 복구: v1.2 첫 실행(20:36:40) 때 연락처에 잘못 들어간 예전 기사 8명을
   연락처 시트와 Supabase contacts 에서 제거한다(이혁0628 은 이번 주 활동이 있어 유지). */
function fixContactsAdded0102() {
  var ss = SpreadsheetApp.openById(SBX_SS_ID);
  var remove = ['정하늘3829', '김은택8416', '최지욱9658', '김민준2790', '강선규8865', '정하나8317', '정원호2897', '이승빈3749'];
  var removeMap = {};
  remove.forEach(function (u) { removeMap[u] = true; });
  var sh = ss.getSheetByName('연락처');
  var removed = [];
  if (sh) {
    var t = sbxTable_(ss, '연락처');
    var idIdx = t.idx['USER_ID'];
    if (idIdx !== undefined) {
      var lastRow = sh.getLastRow();
      if (lastRow >= 2) {
        var vals = sh.getRange(2, 1, lastRow - 1, sh.getLastColumn()).getValues();
        for (var i = vals.length - 1; i >= 0; i--) {
          var uid = String(vals[i][idIdx] == null ? '' : vals[i][idIdx]).trim();
          if (removeMap[uid]) { sh.deleteRow(i + 2); removed.push(uid); }
        }
      }
    }
  }
  if (removed.length) {
    sbxFetch_('DELETE', 'contacts?user_id=in.(' + removed.map(encodeURIComponent).join(',') + ')', null, 'return=minimal');
  }
  var contacts = sbxBuildContacts_(ss);
  if (contacts.length) sbxUpsert_('contacts', contacts, 'user_id');
  var res = sbxEnsureUsersFromLiveAndDaily_(ss, {});
  var out = { ok: true, removed: removed, contacts: contacts.length, ensure: res };
  Logger.log('FIX_CONTACTS=' + JSON.stringify(out));
  return out;
}
