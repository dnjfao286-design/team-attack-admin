/**
 * 팀어택 기사 전용 무료 웹앱 (Google Apps Script Web App)
 * - 기존 Code.gs / DailySettlement.gs / WeeklyPdf.gs 는 건드리지 않음
 * - 기사(RIDER) 전용: 아이디+PIN 로그인(초기 PIN 설정 포함), 내 정산 홈, 차감내역, 주간 정산 요약
 * - 모든 데이터 조회 함수는 매 호출마다 서버에서 userId+PIN을 다시 검증하고 본인 행만 반환
 * - v13: 실시간 이번 주 = 일정산_완료 확정 + 실시간 추정 합산 / 지사 주간 미션(mission, 미션_설정 탭)
 * - v14: 취소율 둘째 자리 반올림 + 10% 이상 경고(warn) / 주차 정산서 상세에 주차 미션(일정산 확정치) 추가
 * - v15: 지사 이벤트(BRANCH_EVENT>0) 예외 지급자 — 취소 초과/미션 미달 시 주황(exception) 문구·예외 지급 표시
 * - v16: OneSignal 웹 푸시(운행 시작/종료 → 즐겨찾기 관리자, 차감 알림 발송 API) · 서버 캐시(CacheService 90초 + 쓰기 시 즉시 무효화) ·
 *        실시간_현황 아카이브 분리(archiveOldRealtimeRows — 최신 2개 기준일만 유지, 실시간_아카이브로 무손실 이동)
 * - v17: 자정 이후(00:00~05:59) 실시간 정렬 버그 수정 — riderTimeMinutes_ 가 쿠팡 영업일 기준 분 키
 *        (00:00~05:59 → 24:00~29:59, +1440분)를 돌려줘 06:00 → 23:59 → 00:00 → 05:59 순서로 정렬·선택한다.
 *        캐시 네임스페이스 osv17 (배포 즉시 이전 캐시 무효화)
 * - v18: 실시간_현황 롤링 정리 — 같은 영업일 최신 2개 배치만 유지(3개 이상이면 오래된 배치부터 자동 삭제),
 *        이전 영업일은 최종 1개 배치만 실시간_아카이브로 이동·보관, 아카이브는 기준일별 최종 1개 배치 +
 *        최근 14일·최대 3,000행 초과분 자동 삭제. pushRealtimeBatch 는 델타 누적 계산·새 배치 저장 뒤에만 정리.
 *        캐시 네임스페이스 osv18
 * - v19: PC 자동수집 감시용 경량 API — pushSettlementFlags(정산_감지_깃발 시트, 상태 NEW/BASELINE/DONE),
 *        clearSettlementFlag(처리 완료 표시), getSyncStatus(PC 생존 시각·온라인/배달중·완료원본 합·깃발만 반환, 개인 기사 데이터 없음).
 *        모두 REALTIME_UPLOAD_KEY 인증. 캐시 네임스페이스 osv19
 */

const RIDER_APP_SS_ID = '1-nDfd_UjeMnsxY4AZ-qZPgKWJjdFdefUU5aa6q7qt2E';

const RIDER_APP_SHEETS = {
  USERS: 'USERS',
  SUMMARY: 'SUMMARY',
  WEEKLY_STATS: '주간_실적',
  WEEKLY_RANKING: '주간_랭킹',
  DAILY_DEDUCT: '일정산_차감',
  META: 'META_WEEKS',
  REALTIME: '실시간_현황',
  DAILY_DONE: '일정산_완료',
  MISSION: '미션_설정'
};

/* ------------------------------------------------------------------ */
/* 웹앱 진입점                                                          */
/* ------------------------------------------------------------------ */

function doGet(e) {
  var out = HtmlService.createHtmlOutputFromFile('RiderApp')
    .setTitle('팀어택 | 내 정산')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
  try {
    var iconUrl = riderAppIconUrl_();
    if (iconUrl && /^https:\/\//i.test(iconUrl)) out.setFaviconUrl(iconUrl);
  } catch (err) { /* 아이콘 설정 실패는 무시 */ }
  return out;
}

/* ------------------------------------------------------------------ */
/* JSON API (GitHub Pages PWA → Apps Script, CORS)                     */
/*   POST text/plain  { action, payload }  →  JSON                     */
/*   - Code.gs 의 doPost(verifyPin / unlockUser) 동작은 그대로 유지         */
/* ------------------------------------------------------------------ */

var RIDER_API_ACTIONS = ['lookupRider', 'setInitialPin', 'getRiderHome', 'getRiderSummary', 'getRiderDeductions', 'pushRealtimeBatch', 'pushSettlementFlags', 'clearSettlementFlag', 'getSyncStatus'];

function riderJson_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function riderApiDispatch_(action, p) {
  p = p || {};
  if (action === 'lookupRider') return lookupRider(p.userId);
  if (action === 'setInitialPin') return setInitialPin(p.userId, p.pin, p.pinConfirm);
  if (action === 'getRiderHome') return getRiderHome(p.userId, p.pin);
  if (action === 'getRiderSummary') return getRiderSummary(p.userId, p.pin, p.weekLabel);
  if (action === 'getRiderDeductions') return getRiderDeductions(p.userId, p.pin);
  if (action === 'pushRealtimeBatch') return pushRealtimeBatch(p);
  if (action === 'pushSettlementFlags') return pushSettlementFlags(p);
  if (action === 'clearSettlementFlag') return clearSettlementFlag(p);
  if (action === 'getSyncStatus') return getSyncStatus(p);
  return { ok: false, reason: 'UNKNOWN_ACTION', message: '알 수 없는 요청입니다.' };
}

function doPost(e) {
  var body = e && e.postData && e.postData.contents ? e.postData.contents : '{}';
  var data = {};
  try { data = JSON.parse(body) || {}; } catch (err) { data = {}; }
  var action = String((data && data.action) || '');

  if (typeof ADMIN_API_ACTIONS !== 'undefined' && ADMIN_API_ACTIONS.indexOf(action) >= 0) {
    try {
      return riderJson_(adminApiDispatch_(action, data.payload || data));
    } catch (err) {
      return riderJson_({ ok: false, reason: 'ERROR', message: '요청을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.' });
    }
  }

  if (RIDER_API_ACTIONS.indexOf(action) >= 0) {
    try {
      return riderJson_(riderApiDispatch_(action, data.payload || data));
    } catch (err) {
      return riderJson_({ ok: false, reason: 'ERROR', message: '요청을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.' });
    }
  }

  // 그 밖의 action 은 기존 Code.gs doPost(verify / unlock) 동작 그대로 유지
  try {
    var act = action || 'verify';
    var result = act === 'unlock' ? unlockUser(data.userId) : verifyPin(data.userId, data.pin);
    return riderJson_(result);
  } catch (err) {
    return riderJson_({ ok: false, reason: 'ERROR', message: err.message });
  }
}

function riderAppIconUrl_() {
  try { return PropertiesService.getScriptProperties().getProperty('RIDER_APP_ICON_URL') || ''; } catch (e) { return ''; }
}

/* ------------------------------------------------------------------ */
/* 공통 유틸                                                            */
/* ------------------------------------------------------------------ */

function riderOpenSs_() {
  return SpreadsheetApp.openById(RIDER_APP_SS_ID);
}

function riderIsTrue_(val) {
  return val === true || String(val == null ? '' : val).trim().toUpperCase() === 'TRUE';
}

function riderNum_(v) {
  if (typeof v === 'number') return isNaN(v) ? 0 : v;
  const n = Number(String(v == null ? '' : v).replace(/[,원\s]/g, ''));
  return isNaN(n) ? 0 : n;
}

function riderTable_(ss, sheetName) {
  const sh = ss.getSheetByName(sheetName);
  if (!sh) return { headers: [], idx: {}, rows: [] };
  const lastRow = sh.getLastRow();
  const lastCol = sh.getLastColumn();
  if (lastRow < 1 || lastCol < 1) return { headers: [], idx: {}, rows: [] };
  const vals = sh.getRange(1, 1, lastRow, lastCol).getValues();
  const headers = vals[0].map(function (h) { return String(h == null ? '' : h).trim(); });
  const idx = {};
  headers.forEach(function (h, i) { if (h && idx[h] === undefined) idx[h] = i; });
  return { headers: headers, idx: idx, rows: vals.slice(1) };
}

function riderCell_(t, row, header) {
  const i = t.idx[header];
  if (i === undefined) return '';
  const v = row[i];
  return v == null ? '' : v;
}

function riderNormDateTime_(v) {
  if (v instanceof Date) {
    return Utilities.formatDate(v, 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss');
  }
  let s = String(v == null ? '' : v).trim();
  s = s.replace(/[.\/]/g, '-').replace(/\s+/g, ' ');
  return s;
}

function riderNormDate_(v) {
  if (v instanceof Date) {
    return Utilities.formatDate(v, 'Asia/Seoul', 'yyyy-MM-dd');
  }
  const s = String(v == null ? '' : v).trim();
  const m = s.match(/(\d{4})\D+(\d{1,2})\D+(\d{1,2})/);
  if (m) return m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2);
  return s;
}

function riderShortAt_(dateTimeText) {
  const m = String(dateTimeText || '').match(/(\d{4})[-.](\d{1,2})[-.](\d{1,2})[ T](\d{1,2}):(\d{2})/);
  if (!m) return String(dateTimeText || '');
  return ('0' + m[2]).slice(-2) + '.' + ('0' + m[3]).slice(-2) + ' ' + ('0' + m[4]).slice(-2) + ':' + m[5];
}

function riderDotDate_(ymd) {
  const p = String(ymd || '').split('-');
  if (p.length !== 3) return String(ymd || '');
  return p[0] + '.' + p[1] + '.' + p[2] + '.';
}

function riderWeekOrder_(label, fromMeta) {
  if (fromMeta !== undefined && fromMeta !== null && fromMeta !== '' && !isNaN(Number(fromMeta)) && Number(fromMeta) > 0) {
    return Number(fromMeta);
  }
  const m = String(label || '').match(/(\d+)\s*-\s*(\d+)/);
  if (!m) return 0;
  return Number(m[1]) * 100 + Number(m[2]);
}

/* ------------------------------------------------------------------ */
/* 인증 (읽기 전용 검증 — FAIL_COUNT 등은 건드리지 않음)                  */
/* ------------------------------------------------------------------ */

function riderFindUser_(usersT, uid) {
  const c = {
    id: usersT.idx['USER_ID'],
    pin: usersT.idx['PIN_HASH'],
    role: usersT.idx['ROLE'],
    blocked: usersT.idx['IS_BLOCKED'],
    locked: usersT.idx['IS_LOCKED']
  };
  if (c.id === undefined || c.pin === undefined) return { error: 'SHEET_ERROR' };
  for (let i = 0; i < usersT.rows.length; i++) {
    if (String(usersT.rows[i][c.id] == null ? '' : usersT.rows[i][c.id]).trim() === uid) {
      return { rowIndex: i, row: usersT.rows[i], cols: c };
    }
  }
  return null;
}

function riderAuth_(userId, pin) {
  const uid = String(userId == null ? '' : userId).trim();
  const pinStr = String(pin == null ? '' : pin).trim();
  if (!uid) return { ok: false, reason: 'NO_ID', message: '아이디를 입력해 주세요.' };

  const ss = riderOpenSs_();
  const usersT = riderTable_(ss, RIDER_APP_SHEETS.USERS);
  const found = riderFindUser_(usersT, uid);
  if (!found) return { ok: false, reason: 'NOT_FOUND', message: '등록된 아이디가 없습니다. 아이디를 다시 확인해 주세요.' };
  if (found.error) return { ok: false, reason: 'SHEET_ERROR', message: '사용자 정보를 확인할 수 없습니다. 관리자에게 문의해 주세요.' };

  const c = found.cols;
  const row = found.row;
  const role = c.role !== undefined ? String(row[c.role] == null ? '' : row[c.role]).trim().toUpperCase() : 'RIDER';
  if (role.indexOf('ADMIN') >= 0) {
    return { ok: false, reason: 'ADMIN_NOT_ALLOWED', message: '관리자 계정은 앱시트를 이용해 주세요.' };
  }
  if (c.blocked !== undefined && riderIsTrue_(row[c.blocked])) {
    return { ok: false, reason: 'BLOCKED', message: '현재 이용이 제한된 계정입니다. 관리자에게 문의해 주세요.' };
  }
  if (c.locked !== undefined && riderIsTrue_(row[c.locked])) {
    return { ok: false, reason: 'LOCKED', message: 'PIN 오류로 잠긴 계정입니다. 관리자에게 문의해 주세요.' };
  }

  const savedPin = String(row[c.pin] == null ? '' : row[c.pin]).trim();
  if (savedPin === '') {
    return { ok: false, reason: 'NEED_INIT', message: '초기 PIN 설정이 필요합니다.', needsInit: true, userId: uid };
  }
  if (!pinStr) return { ok: false, reason: 'NO_PIN', message: 'PIN을 입력해 주세요.' };
  if (savedPin !== pinStr) return { ok: false, reason: 'WRONG_PIN', message: 'PIN이 일치하지 않습니다. 다시 확인해 주세요.' };

  return { ok: true, userId: uid };
}

/* ------------------------------------------------------------------ */
/* 로그인 전 아이디 확인 + 초기 PIN 설정 (PIN_HASH 평문 저장 — Code.gs와 동일) */
/* ------------------------------------------------------------------ */

function lookupRider(userId) {
  try {
    const uid = String(userId == null ? '' : userId).trim();
    if (!uid) return { ok: false, reason: 'NO_ID', message: '아이디를 입력해 주세요.' };

    const ss = riderOpenSs_();
    const usersT = riderTable_(ss, RIDER_APP_SHEETS.USERS);
    const found = riderFindUser_(usersT, uid);
    if (!found) return { ok: false, reason: 'NOT_FOUND', message: '등록된 아이디가 없습니다. 아이디를 다시 확인해 주세요.' };
    if (found.error) return { ok: false, reason: 'SHEET_ERROR', message: '사용자 정보를 확인할 수 없습니다. 관리자에게 문의해 주세요.' };

    const c = found.cols;
    const row = found.row;
    const role = c.role !== undefined ? String(row[c.role] == null ? '' : row[c.role]).trim().toUpperCase() : 'RIDER';
    if (role.indexOf('ADMIN') >= 0) {
      return { ok: false, reason: 'ADMIN_NOT_ALLOWED', message: '관리자 계정은 앱시트를 이용해 주세요.' };
    }
    if (c.blocked !== undefined && riderIsTrue_(row[c.blocked])) {
      return { ok: false, reason: 'BLOCKED', message: '현재 이용이 제한된 계정입니다. 관리자에게 문의해 주세요.' };
    }
    if (c.locked !== undefined && riderIsTrue_(row[c.locked])) {
      return { ok: false, reason: 'LOCKED', message: 'PIN 오류로 잠긴 계정입니다. 관리자에게 문의해 주세요.' };
    }

    const savedPin = String(row[c.pin] == null ? '' : row[c.pin]).trim();
    return { ok: true, userId: uid, needsInit: savedPin === '' };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: '확인 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

function setInitialPin(userId, pin, pinConfirm) {
  try {
    const uid = String(userId == null ? '' : userId).trim();
    const p = String(pin == null ? '' : pin).trim();
    const pc = String(pinConfirm == null ? '' : pinConfirm).trim();
    if (!uid) return { ok: false, reason: 'NO_ID', message: '아이디를 입력해 주세요.' };
    if (!/^\d{4,12}$/.test(p)) return { ok: false, reason: 'INVALID_PIN', message: 'PIN은 숫자 4자리 이상으로 입력해 주세요.' };
    if (p !== pc) return { ok: false, reason: 'PIN_MISMATCH', message: 'PIN 확인이 일치하지 않습니다.' };

    const ss = riderOpenSs_();
    const sh = ss.getSheetByName(RIDER_APP_SHEETS.USERS);
    if (!sh) return { ok: false, reason: 'SHEET_ERROR', message: '사용자 정보를 확인할 수 없습니다.' };
    const usersT = riderTable_(ss, RIDER_APP_SHEETS.USERS);
    const found = riderFindUser_(usersT, uid);
    if (!found) return { ok: false, reason: 'NOT_FOUND', message: '등록된 아이디가 없습니다.' };
    if (found.error) return { ok: false, reason: 'SHEET_ERROR', message: '사용자 정보를 확인할 수 없습니다.' };

    const c = found.cols;
    const row = found.row;
    const role = c.role !== undefined ? String(row[c.role] == null ? '' : row[c.role]).trim().toUpperCase() : 'RIDER';
    if (role.indexOf('ADMIN') >= 0) return { ok: false, reason: 'ADMIN_NOT_ALLOWED', message: '관리자 계정은 앱시트를 이용해 주세요.' };
    if (c.blocked !== undefined && riderIsTrue_(row[c.blocked])) return { ok: false, reason: 'BLOCKED', message: '현재 이용이 제한된 계정입니다. 관리자에게 문의해 주세요.' };
    if (c.locked !== undefined && riderIsTrue_(row[c.locked])) return { ok: false, reason: 'LOCKED', message: 'PIN 오류로 잠긴 계정입니다. 관리자에게 문의해 주세요.' };

    const savedPin = String(row[c.pin] == null ? '' : row[c.pin]).trim();
    if (savedPin !== '') {
      return { ok: false, reason: 'ALREADY_SET', message: '이미 PIN이 설정되어 있습니다. PIN을 잊으셨다면 관리자에게 문의해 주세요.' };
    }

    const rowNum = found.rowIndex + 2; // 헤더 1행 + 0-based index
    sh.getRange(rowNum, c.pin + 1).setValue(p);
    if (c.fail !== undefined) sh.getRange(rowNum, c.fail + 1).setValue(0);
    if (c.locked !== undefined) sh.getRange(rowNum, c.locked + 1).setValue(false);
    const updIdx = usersT.idx['UPDATED_AT'];
    if (updIdx !== undefined) sh.getRange(rowNum, updIdx + 1).setValue(new Date());
    try {
      if (typeof writePortalLog === 'function') {
        writePortalLog(ss, uid, role || 'RIDER', uid, '-', 'PIN_SET', 'SUCCESS (웹앱 초기 PIN 설정)');
      }
    } catch (logErr) { /* 로그 실패는 무시 */ }

    return { ok: true, userId: uid };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: 'PIN 설정 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

/* ------------------------------------------------------------------ */
/* 데이터 조립                                                          */
/* ------------------------------------------------------------------ */

function riderWeekSortMap_(ss) {
  const metaT = riderTable_(ss, RIDER_APP_SHEETS.META);
  const map = {};
  metaT.rows.forEach(function (r) {
    const wl = String(riderCell_(metaT, r, 'WEEK_LABEL')).trim();
    if (wl) map[wl] = riderNum_(riderCell_(metaT, r, 'SORT_ORDER'));
  });
  return map;
}

/* 주간_실적(이번 주 실적)의 기간표시를 [start, end] (YYYY-MM-DD) 로 파싱
   지원 형식: '2026.12.23.~12.25.', '2026.12.30.~2027.01.05.', '2026.12.23.' */
function riderParsePeriod_(text) {
  const s = String(text == null ? '' : text).trim();
  if (!s) return null;
  const pad2 = function (n) { return ('0' + Number(n)).slice(-2); };
  const m1 = s.match(/(\d{4})\s*[.\-\/]\s*(\d{1,2})\s*[.\-\/]\s*(\d{1,2})/);
  if (!m1) return null;
  const start = m1[1] + '-' + pad2(m1[2]) + '-' + pad2(m1[3]);
  const rest = s.slice(m1.index + m1[0].length);
  let end = start; // 하루짜리 기간
  const m2 = rest.match(/(\d{4})\s*[.\-\/]\s*(\d{1,2})\s*[.\-\/]\s*(\d{1,2})/);
  if (m2) {
    end = m2[1] + '-' + pad2(m2[2]) + '-' + pad2(m2[3]);
  } else {
    const m3 = rest.match(/(\d{1,2})\s*[.\-\/]\s*(\d{1,2})/);
    if (m3) {
      let y = Number(m1[1]);
      const em = Number(m3[1]);
      if (em < Number(m1[2])) y += 1; // 연도 넘김 (예: 12.30.~01.05.)
      end = y + '-' + pad2(em) + '-' + pad2(m3[2]);
    }
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(end) || end < start) return null;
  return { start: start, end: end };
}

/* 차감내역 기간 = 이번 주 실적(주간_실적) 기간표시.
   파싱 불가 시 일정산_완료 최신 기준일의 수요일~최신일로 폴백, 그것도 없으면 null(기간 제한 없음) */
function riderDeductPeriod_(ss) {
  const statsT = riderTable_(ss, RIDER_APP_SHEETS.WEEKLY_STATS);
  let label = '';
  for (let i = 0; i < statsT.rows.length; i++) {
    const p = String(riderCell_(statsT, statsT.rows[i], '기간표시')).trim();
    if (p) { label = p; break; }
  }
  const parsed = riderParsePeriod_(label);
  if (parsed) return { start: parsed.start, end: parsed.end, label: label, source: '주간_실적' };

  const doneT = riderTable_(ss, '일정산_완료');
  let latest = '';
  doneT.rows.forEach(function (r) {
    const ymd = riderNormDate_(riderCell_(doneT, r, '기준일'));
    if (/^\d{4}-\d{2}-\d{2}$/.test(ymd) && ymd > latest) latest = ymd;
  });
  if (/^\d{4}-\d{2}-\d{2}$/.test(latest)) {
    const p = latest.split('-').map(Number);
    const dt = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
    const dsw = (dt.getUTCDay() - 3 + 7) % 7; // 수~화 주간
    const wsDt = new Date(dt.getTime() - dsw * 86400000);
    const fmtU = function (d) {
      return d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2) + '-' + ('0' + d.getUTCDate()).slice(-2);
    };
    const ws = fmtU(wsDt);
    return { start: ws, end: latest, label: riderFmtPeriod_(ws, latest), source: '일정산_완료' };
  }
  return null;
}

function riderDeductItems_(ss, uid, periodOpt) {
  const t = riderTable_(ss, RIDER_APP_SHEETS.DAILY_DEDUCT);
  const period = periodOpt === undefined ? riderDeductPeriod_(ss) : periodOpt;
  const out = [];
  t.rows.forEach(function (r) {
    if (String(riderCell_(t, r, '성함')).trim() !== uid) return;
    const baseYmd = riderNormDate_(riderCell_(t, r, '기준일'));
    if (period && !(baseYmd >= period.start && baseYmd <= period.end)) return;
    const assignedAt = riderNormDateTime_(riderCell_(t, r, '배정시간'));
    out.push({
      baseDate: riderDotDate_(baseYmd),
      orderDate: riderDotDate_(riderNormDate_(riderCell_(t, r, '주문일자'))),
      shortId: String(riderCell_(t, r, '축약형ID')).trim(),
      store: String(riderCell_(t, r, '스토어명')).trim(),
      reason: String(riderCell_(t, r, '구분')).trim(),
      assignedFull: riderDotDate_(assignedAt.slice(0, 10)) + assignedAt.slice(10),
      assignedShort: riderShortAt_(assignedAt),
      menuPrice: Math.round(riderNum_(riderCell_(t, r, '메뉴가'))),
      deliveryFee: Math.round(riderNum_(riderCell_(t, r, '배달비'))),
      amount: Math.round(riderNum_(riderCell_(t, r, '금액')))
    });
  });
  out.sort(function (a, b) {
    if (a.assignedFull < b.assignedFull) return 1;
    if (a.assignedFull > b.assignedFull) return -1;
    return 0;
  });
  return out;
}

/* ------------------------------------------------------------------ */
/* 실시간_현황 (송파중앙 · 라이더 기록 수집값)                            */
/* ------------------------------------------------------------------ */

/* 시계 시각(00:00~23:59) → 분 (파싱만 담당) */
function riderClockMinutes_(v) {
  if (v instanceof Date) {
    var dh = Number(Utilities.formatDate(v, 'Asia/Seoul', 'HH'));
    var dm = Number(Utilities.formatDate(v, 'Asia/Seoul', 'mm'));
    return dh * 60 + dm;
  }
  var s = String(v == null ? '' : v).trim();
  if (!s) return null;
  var m = s.match(/(\d{1,2})\s*[:시]\s*(\d{2})/);
  if (m) return Number(m[1]) * 60 + Number(m[2]);
  var n = Number(s);
  if (!isNaN(n) && n >= 0 && n < 1) return Math.round(n * 24 * 60);
  return null;
}

/* v17: 쿠팡 영업일 기준 분 키 — 하루가 06:00 ~ 익일 05:59 이므로 00:00~05:59 는 24:00~29:59 로 취급(+1440분).
   예) "22:49" → 1369, "00:23" → 1463, "01:13" → 1513 → 같은 기준일 안에서 06:00 → 23:59 → 00:00 → 05:59 순서가 시간순.
   실시간_현황 최신 스냅샷 선택(overallLatest), 기사별 최신 행 선택, 오늘 TOP 5 배치 선택,
   pushRealtimeBatch 직전 배치(델타 기준) 선택이 모두 이 키로 비교한다. */
function riderTimeMinutes_(v) {
  var mins = riderClockMinutes_(v);
  if (mins === null) return null;
  if (mins < 360) mins += 1440; // 00:00~05:59 → +24시간
  return mins;
}

function riderTimeText_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, 'Asia/Seoul', 'HH:mm');
  var s = String(v == null ? '' : v).trim();
  if (!s) return '';
  var m = s.match(/(\d{1,2})\s*[:시]\s*(\d{2})/);
  if (m) return ('0' + m[1]).slice(-2) + ':' + m[2];
  var n = Number(s);
  if (!isNaN(n) && n >= 0 && n < 1) {
    var mins = Math.round(n * 24 * 60);
    return ('0' + Math.floor(mins / 60)).slice(-2) + ':' + ('0' + (mins % 60)).slice(-2);
  }
  return s;
}

function riderRealtime_(ss, userId) {
  var uid = String(userId == null ? '' : userId).trim();
  var empty = {
    hasData: false,
    completed: 0,
    cancelled: 0,
    completedDiff: null,
    cancelledDiff: null,
    completedRaw: 0,
    cancelledRaw: 0,
    updatedAt: '',
    date: '',
    todayTop5: [],
    firstDoneEst: 0,
    myTodayRank: null,
    gapToFirst: null,
    todayTop5At: '',
    note: '송파중앙 실시간 현황',
    week: { hasData: false, completed: 0, cancelled: 0, days: 0, period: '', settledDays: 0, realtimeDays: 0, settledDone: 0, realtimeDone: 0, todayRealtime: false, note: '수~화 일별 최신 집계 합계' }
  };
  var t = riderTable_(ss, RIDER_APP_SHEETS.REALTIME);
  if (!t.rows.length) return empty;

  var col = function (names) {
    for (var i = 0; i < names.length; i++) {
      if (t.idx[names[i]] !== undefined) return t.idx[names[i]];
    }
    return undefined;
  };
  var cUid = col(['USER_ID', '사용자', '기사']);
  var cDate = col(['기준일', '영업일', '날짜', 'DATE']);
  var cAt = col(['수집시각', '수집시간', '시각', '업데이트시각', 'UPDATED_AT']);
  var cDone = col(['완료_추정', '완료추정', '예상완료', '완료건수', '완료', 'COMPLETED']);
  var cCancel = col(['취소_추정', '취소추정', '보정취소', '예상취소', '취소건수', '취소', 'CANCELLED']);
  var cDoneRaw = col(['완료_원본', '완료원본']);
  var cCancelRaw = col(['취소_원본', '취소원본', '거절무시_원본']);

  var cell = function (row, ci) { return ci === undefined ? '' : row[ci]; };
  var isBlankRow = function (row) {
    for (var i = 0; i < row.length; i++) {
      if (String(row[i] == null ? '' : row[i]).trim() !== '') return false;
    }
    return true;
  };

  var all = [];
  for (var i = 0; i < t.rows.length; i++) {
    if (isBlankRow(t.rows[i])) continue;
    var at0 = cell(t.rows[i], cAt);
    all.push({
      row: t.rows[i],
      idx: i,
      userId: String(cell(t.rows[i], cUid) == null ? '' : cell(t.rows[i], cUid)).trim(),
      date: riderNormDate_(cell(t.rows[i], cDate)),
      mins: riderTimeMinutes_(at0),
      atText: riderTimeText_(at0)
    });
  }
  if (!all.length) return empty;

  var sortItems = function (arr) {
    arr.sort(function (a, b) {
      if (a.date < b.date) return -1;
      if (a.date > b.date) return 1;
      var am = a.mins === null ? -1 : a.mins;
      var bm = b.mins === null ? -1 : b.mins;
      if (am !== bm) return am - bm;
      return a.idx - b.idx;
    });
  };

  // 실시간_현황 전체의 최신 수집 시각/기준일 — 화면 상단 "18:55 기준" 표시용
  var overall = all.slice();
  sortItems(overall);
  var overallLatest = overall[overall.length - 1];
  var baseDate = overallLatest.date || '';
  var latestBatchAt = overallLatest.atText || '';

  // 해당 userId와 정확히 일치하는 행만 사용 (전체_송파중앙 등으로 폴백하지 않음)
  var mine = [];
  if (uid) {
    all.forEach(function (r) { if (r.userId === uid) mine.push(r); });
  }
  sortItems(mine);

  var num = function (row, ci) { return riderNum_(cell(row, ci)); };
  var doneVal = function (row) {
    if (cDone !== undefined) return Math.round(num(row, cDone));
    if (cDoneRaw !== undefined) return Math.round(num(row, cDoneRaw));
    return 0;
  };
  var cancelVal = function (row) {
    if (cCancel !== undefined) return Math.round(num(row, cCancel));
    if (cCancelRaw !== undefined) return Math.round(num(row, cCancelRaw));
    return 0;
  };

  // 오늘(전체 최신 기준일)의 본인 최신 행
  var todayItems = [];
  if (baseDate) {
    mine.forEach(function (r) { if (r.date === baseDate) todayItems.push(r); });
  }
  var latest = todayItems.length ? todayItems[todayItems.length - 1] : null;
  var prev = todayItems.length > 1 ? todayItems[todayItems.length - 2] : null;
  var completed = latest ? doneVal(latest.row) : 0;
  var cancelled = latest ? cancelVal(latest.row) : 0;

  // 오늘 실시간 TOP 5 (익명) · 내 오늘 순위 · 1위와의 차이 — 최신 기준일의 최신 수집 배치 기준
  var todayTop5 = [];
  var firstDoneEst = 0;
  var myTodayRank = null;
  var myDoneEst = completed;
  if (baseDate) {
    var rankRows = [];
    all.forEach(function (r) {
      if (r.date !== baseDate) return;
      if (latestBatchAt && r.atText !== latestBatchAt) return;
      if (!r.userId) return;
      if (r.userId.indexOf('전체') === 0) return;
      rankRows.push({ userId: r.userId, doneEst: doneVal(r.row), cancelEst: cancelVal(r.row) });
    });
    rankRows.sort(function (a, b) {
      if (b.doneEst !== a.doneEst) return b.doneEst - a.doneEst;
      if (a.cancelEst !== b.cancelEst) return a.cancelEst - b.cancelEst;
      if (a.userId < b.userId) return -1;
      if (a.userId > b.userId) return 1;
      return 0;
    });
    for (var ti = 0; ti < rankRows.length && todayTop5.length < 5; ti++) {
      if (rankRows[ti].doneEst <= 0) break;
      todayTop5.push({ rank: todayTop5.length + 1, doneEst: rankRows[ti].doneEst });
    }
    if (todayTop5.length) firstDoneEst = todayTop5[0].doneEst;
    if (uid) {
      var myInBatch = null;
      rankRows.forEach(function (x) { if (x.userId === uid) myInBatch = x; });
      if (myInBatch) myDoneEst = myInBatch.doneEst;
      if (myDoneEst > 0) {
        var better = 0;
        for (var ri = 0; ri < rankRows.length; ri++) {
          if (rankRows[ri].doneEst > myDoneEst) better++;
        }
        myTodayRank = better + 1;
      }
    }
  }
  var gapToFirst = firstDoneEst > 0 ? Math.max(0, firstDoneEst - myDoneEst) : null;

  // 이번 주(수~화): 일정산_완료 확정 + 미확정 날은 실시간_현황 추정 합산
  var rtByDay = {};
  mine.forEach(function (it) {
    if (it.date) rtByDay[it.date] = { doneEst: doneVal(it.row), cancelEst: cancelVal(it.row) };
  });
  var weekCtx = riderWeekCtx_(ss, uid, baseDate, rtByDay);
  var weekObj = { hasData: true, completed: 0, cancelled: 0, days: 0, period: '', settledDays: 0, realtimeDays: 0, settledDone: 0, realtimeDone: 0, todayRealtime: false, note: '이번 주 운행 기록 없음' };
  if (weekCtx.weekDates.length) {
    var wDone = 0, wCancel = 0, settledDays = 0, realtimeDays = 0, settledDone = 0, realtimeDone = 0;
    var usedDates = [];
    weekCtx.weekDates.forEach(function (dk) {
      var isSettled = !!weekCtx.settledDates[dk];
      var rt = weekCtx.rtByDay[dk];
      var dayDone = 0;
      if (isSettled) {
        // 일정산이 올라온 날 → 확정 완료 건수(본인 행이 없으면 0)
        dayDone = weekCtx.settledByDay[dk] || 0;
        settledDays++;
        settledDone += dayDone;
        usedDates.push(dk);
      } else if (rt) {
        // 아직 일정산 전인 날 → 실시간 추정 완료 건수
        dayDone = rt.doneEst;
        realtimeDays++;
        realtimeDone += dayDone;
        usedDates.push(dk);
      }
      wDone += dayDone;
      if (rt) wCancel += rt.cancelEst; // 취소는 실시간 추정 기준 합산(기존 유지)
    });
    if (usedDates.length) {
      var weekNote = '이번 주 운행 기록 없음';
      if (settledDays && realtimeDays) weekNote = '일정산 확정 ' + settledDays + '일 + 실시간 추정 ' + realtimeDays + '일';
      else if (settledDays) weekNote = '일정산 확정 ' + settledDays + '일';
      else weekNote = '실시간 추정 ' + realtimeDays + '일';
      weekObj = {
        hasData: true,
        completed: wDone,
        cancelled: wCancel,
        days: usedDates.length,
        period: riderFmtPeriod_(usedDates[0], usedDates[usedDates.length - 1]),
        settledDays: settledDays,
        realtimeDays: realtimeDays,
        settledDone: settledDone,
        realtimeDone: realtimeDone,
        todayRealtime: !!(weekCtx.rtByDay[weekCtx.baseDate] && !weekCtx.settledDates[weekCtx.baseDate]),
        note: weekNote
      };
    }
  }

  return {
    hasData: true,
    completed: completed,
    cancelled: cancelled,
    completedDiff: prev ? completed - doneVal(prev.row) : null,
    cancelledDiff: prev ? cancelled - cancelVal(prev.row) : null,
    completedRaw: (latest && cDoneRaw !== undefined) ? Math.round(num(latest.row, cDoneRaw)) : 0,
    cancelledRaw: (latest && cCancelRaw !== undefined) ? Math.round(num(latest.row, cCancelRaw)) : 0,
    updatedAt: overallLatest.atText || '',
    date: baseDate,
    todayTop5: todayTop5,
    firstDoneEst: firstDoneEst,
    myTodayRank: myTodayRank,
    gapToFirst: gapToFirst,
    todayTop5At: latestBatchAt,
    note: latest ? '내 실시간 현황' : '오늘 운행 기록 없음',
    week: weekObj,
    _weekCtx: weekCtx // getRiderHome 이 mission 계산에 재사용 후 삭제 (클라이언트로 내려가지 않음)
  };
}

/* 이번 주(수~화) 모델 — 일정산_완료(확정) + 실시간_현황 본인 최신 추정(rtByDay)
   settledDates : 일정산이 시트에 올라온 날(지사 기준, 1행 이상)
   settledByDay : 본인 일정산 완료건수 합계 (기준일 → 건수)
   rtByDay      : 본인 실시간 추정 (날짜 → { doneEst, cancelEst }) */
function riderWeekCtx_(ss, uid, baseDate, rtByDay) {
  var out = { baseDate: '', weekStart: '', weekEnd: '', weekDates: [], settledDates: {}, settledByDay: {}, rtByDay: rtByDay || {} };
  var bd = String(baseDate == null ? '' : baseDate).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(bd)) {
    try { bd = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd'); } catch (e0) { bd = ''; }
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(bd)) return out;
  out.baseDate = bd;
  var p = bd.split('-').map(Number);
  var ldt = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
  var dsw = (ldt.getUTCDay() - 3 + 7) % 7; // 수요일 시작
  var wsMs = ldt.getTime() - dsw * 86400000;
  var fmtU = function (d) {
    return d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2) + '-' + ('0' + d.getUTCDate()).slice(-2);
  };
  for (var i = 0; i < 7; i++) out.weekDates.push(fmtU(new Date(wsMs + i * 86400000)));
  out.weekStart = out.weekDates[0];
  out.weekEnd = out.weekDates[6];

  // 일정산_완료: 기준일 / 성함(=USER_ID) / 완료건수
  var doneT = riderTable_(ss, RIDER_APP_SHEETS.DAILY_DONE);
  if (doneT.rows.length) {
    var idCol = doneT.idx['USER_ID'] !== undefined ? 'USER_ID' : '성함';
    var u = String(uid == null ? '' : uid).trim();
    for (var ri = 0; ri < doneT.rows.length; ri++) {
      var row = doneT.rows[ri];
      var ymd = riderNormDate_(riderCell_(doneT, row, '기준일'));
      if (!ymd || ymd < out.weekStart || ymd > out.weekEnd) continue;
      var nm = String(riderCell_(doneT, row, idCol) == null ? '' : riderCell_(doneT, row, idCol)).trim();
      if (!nm) continue;
      out.settledDates[ymd] = true;
      if (nm !== u) continue;
      out.settledByDay[ymd] = (out.settledByDay[ymd] || 0) + Math.round(riderNum_(riderCell_(doneT, row, '완료건수')));
    }
  }
  return out;
}

/* 미션_설정 탭 → { weekdayTarget, weekendTarget, goalDays, enabled }
   시트가 없거나 값이 비어 있으면 기본값 40 / 45 / 5 / true 로 폴백 */
function riderMissionConfig_(ss) {
  var cfg = { weekdayTarget: 40, weekendTarget: 45, goalDays: 5, enabled: true };
  var sh = null;
  try { sh = ss.getSheetByName(RIDER_APP_SHEETS.MISSION); } catch (e) { sh = null; }
  if (!sh) return cfg;
  var lastRow = sh.getLastRow();
  var lastCol = sh.getLastColumn();
  if (lastRow < 2 || lastCol < 2) return cfg;
  var vals = sh.getRange(1, 1, Math.min(lastRow, 30), 2).getValues();
  for (var i = 0; i < vals.length; i++) {
    var key = String(vals[i][0] == null ? '' : vals[i][0]).replace(/\s+/g, '');
    var raw = vals[i][1];
    var txt = String(raw == null ? '' : raw).trim();
    if (!key || txt === '') continue;
    if (key === '평일목표') { var a = riderNum_(raw); if (a > 0) cfg.weekdayTarget = Math.round(a); }
    else if (key === '주말목표') { var b = riderNum_(raw); if (b > 0) cfg.weekendTarget = Math.round(b); }
    else if (key === '성공일수') { var c = riderNum_(raw); if (c > 0) cfg.goalDays = Math.round(c); }
    else if (key === '사용여부') { cfg.enabled = !(raw === false || txt.toUpperCase() === 'FALSE' || txt === '0' || txt.toUpperCase() === 'N' || txt.toUpperCase() === 'NO'); }
  }
  return cfg;
}

var RIDER_MISSION_WEEK_LABELS = ['수', '목', '금', '토', '일', '월', '화'];

/* 지사 주간 미션 7일(수~화) 모델
   날짜별 done = 일정산 확정(settledDates) 있으면 확정값, 없으면 실시간 추정(rtByDay), 없으면 0 */
function riderMissionModel_(cfg, ctx) {
  var dates = (ctx && ctx.weekDates) || [];
  var baseDate = (ctx && ctx.baseDate) || '';
  var days = [];
  var achievedCount = 0;
  var remainingDays = 0;
  for (var i = 0; i < dates.length; i++) {
    var dk = dates[i];
    var dp = dk.split('-').map(Number);
    var dow = new Date(Date.UTC(dp[0], dp[1] - 1, dp[2])).getUTCDay();
    var target = (dow === 0 || dow === 6) ? cfg.weekendTarget : cfg.weekdayTarget;
    var isToday = dk === baseDate;
    var isFuture = dk > baseDate;
    var src = 'none';
    var done = 0;
    if (ctx.settledDates && ctx.settledDates[dk]) {
      src = 'settled';
      done = (ctx.settledByDay && ctx.settledByDay[dk]) ? ctx.settledByDay[dk] : 0;
    } else if (ctx.rtByDay && ctx.rtByDay[dk]) {
      src = 'realtime';
      done = ctx.rtByDay[dk].doneEst || 0;
    }
    var achieved = !isFuture && done >= target;
    if (achieved) achievedCount++;
    if (dk >= baseDate && !achieved) remainingDays++;
    days.push({ date: dk, label: RIDER_MISSION_WEEK_LABELS[i] || '', target: target, done: done, source: src, isToday: isToday, isFuture: isFuture, achieved: achieved });
  }
  var goalDays = cfg.goalDays;
  return {
    enabled: true,
    weekdayTarget: cfg.weekdayTarget,
    weekendTarget: cfg.weekendTarget,
    goalDays: goalDays,
    achievedCount: achievedCount,
    success: achievedCount >= goalDays,
    period: dates.length ? riderFmtPeriod_(dates[0], dates[dates.length - 1]) : '',
    remainingDays: remainingDays,
    baseDate: baseDate,
    days: days
  };
}

function riderMission_(ss, uid, realtime) {
  try {
    var cfg = riderMissionConfig_(ss);
    if (!cfg.enabled) return { enabled: false };
    var ctx = (realtime && realtime._weekCtx && realtime._weekCtx.weekDates && realtime._weekCtx.weekDates.length)
      ? realtime._weekCtx
      : riderWeekCtx_(ss, uid, (realtime && realtime.date) || '', {});
    return riderMissionModel_(cfg, ctx);
  } catch (err) {
    return { enabled: false };
  }
}

/* '12-4주차' 같은 주차 라벨 → 수~화 7일 범위 (YYYY-MM-DD)
   규칙: M-W주차의 화요일 = M월의 W번째 화요일, 주 시작(수요일) = 화요일 - 6일
     예) 12-3주차 = 2026-12-09(수)~12-15(화), 12-4주차 = 12-16~12-22, 12-5주차 = 12-23~12-29
         달을 넘기는 주는 화요일이 속한 달 기준 → 1-1주차 = 2026-12-30~2027-01-05
   refYmd(기준 날짜 — 일정산_완료 최신 기준일)와 가장 가까운 연도를 고른다. */
function riderWeekLabelRange_(weekLabel, refYmd) {
  var m = String(weekLabel == null ? '' : weekLabel).match(/(\d{1,2})\s*-\s*(\d{1,2})/);
  if (!m) return null;
  var mon = Number(m[1]);
  var wk = Number(m[2]);
  if (mon < 1 || mon > 12 || wk < 1 || wk > 5) return null;
  var ref = String(refYmd == null ? '' : refYmd).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ref)) {
    try { ref = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd'); } catch (e0) { ref = ''; }
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(ref)) return null;
  var pad2 = function (n) { return ('0' + n).slice(-2); };
  var refYear = Number(ref.slice(0, 4));
  var refMs = Date.UTC(refYear, Number(ref.slice(5, 7)) - 1, Number(ref.slice(8, 10)));
  var best = null;
  var bestDist = Infinity;
  for (var y = refYear - 1; y <= refYear + 1; y++) {
    var firstDow = new Date(Date.UTC(y, mon - 1, 1)).getUTCDay();
    var firstTue = 1 + ((2 - firstDow + 7) % 7); // 그 달 첫 화요일 일자
    var tueDay = firstTue + (wk - 1) * 7;
    var daysInMonth = new Date(Date.UTC(y, mon, 0)).getUTCDate();
    if (tueDay > daysInMonth) continue; // 그 달에 W번째 화요일이 없음
    var endMs = Date.UTC(y, mon - 1, tueDay);
    var startMs = endMs - 6 * 86400000;
    var dist = refMs < startMs ? startMs - refMs : (refMs > endMs ? refMs - endMs : 0);
    if (dist < bestDist) { bestDist = dist; best = { startMs: startMs, endMs: endMs }; }
  }
  if (!best) return null;
  var ymdOf = function (ms) {
    var d = new Date(ms);
    return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
  };
  return { start: ymdOf(best.startMs), end: ymdOf(best.endMs) };
}

/* 주차 정산서 상세용 — 해당 주차(수~화) 지사 주간 미션 (일정산_완료 확정치만 사용, 마감 주차)
   일정산_완료에 해당 주차 데이터가 하나도 없으면 { enabled:false } (카드 미노출) */
function riderWeekMission_(ss, uid, weekLabel) {
  try {
    var cfg = riderMissionConfig_(ss);
    if (!cfg.enabled) return { enabled: false };
    var doneT = riderTable_(ss, RIDER_APP_SHEETS.DAILY_DONE);
    if (!doneT.rows.length) return { enabled: false };
    var idCol = doneT.idx['USER_ID'] !== undefined ? 'USER_ID' : '성함';
    var u = String(uid == null ? '' : uid).trim();
    var latest = '';
    var recs = [];
    for (var i = 0; i < doneT.rows.length; i++) {
      var row = doneT.rows[i];
      var ymd = riderNormDate_(riderCell_(doneT, row, '기준일'));
      var nm = String(riderCell_(doneT, row, idCol) == null ? '' : riderCell_(doneT, row, idCol)).trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(ymd) || !nm) continue;
      if (ymd > latest) latest = ymd;
      recs.push({ ymd: ymd, nm: nm, cnt: Math.round(riderNum_(riderCell_(doneT, row, '완료건수'))) });
    }
    if (!recs.length) return { enabled: false };
    var range = riderWeekLabelRange_(weekLabel, latest);
    if (!range) return { enabled: false };

    var pad2 = function (n) { return ('0' + n).slice(-2); };
    var p0 = range.start.split('-').map(Number);
    var startMs = Date.UTC(p0[0], p0[1] - 1, p0[2]);
    var days = [];
    for (var d = 0; d < 7; d++) {
      var dd = new Date(startMs + d * 86400000);
      var dk = dd.getUTCFullYear() + '-' + pad2(dd.getUTCMonth() + 1) + '-' + pad2(dd.getUTCDate());
      var dow = dd.getUTCDay();
      var target = (dow === 0 || dow === 6) ? cfg.weekendTarget : cfg.weekdayTarget;
      days.push({ date: dk, label: RIDER_MISSION_WEEK_LABELS[d] || '', target: target, done: 0, source: 'settled', isToday: false, isFuture: false, achieved: false });
    }
    var byDate = {};
    days.forEach(function (x) { byDate[x.date] = x; });
    var hasAnyData = false;
    for (var r = 0; r < recs.length; r++) {
      var rec = recs[r];
      var cellDay = byDate[rec.ymd];
      if (!cellDay) continue;
      hasAnyData = true;
      if (rec.nm === u) cellDay.done += rec.cnt;
    }
    if (!hasAnyData) return { enabled: false };

    var achievedCount = 0;
    days.forEach(function (x) {
      x.achieved = x.done >= x.target;
      if (x.achieved) achievedCount++;
    });
    var goalDays = cfg.goalDays;
    return {
      enabled: true,
      isClosed: true,
      weekLabel: String(weekLabel == null ? '' : weekLabel).trim(),
      weekdayTarget: cfg.weekdayTarget,
      weekendTarget: cfg.weekendTarget,
      goalDays: goalDays,
      achievedCount: achievedCount,
      success: achievedCount >= goalDays,
      period: riderFmtPeriod_(range.start, range.end),
      remainingDays: 0,
      baseDate: range.end,
      days: days
    };
  } catch (err) {
    return { enabled: false };
  }
}

var REALTIME_UPLOAD_KEY_PROP = 'REALTIME_UPLOAD_KEY';
var REALTIME_SHEET_HEADERS = ['USER_ID', '기준일', '수집시각', '거절무시_원본', '취소_원본', '완료_원본', '취소_추정', '완료_추정', '비고'];

function riderNewUploadKey_() {
  var a = Utilities.getUuid().replace(/-/g, '');
  var b = Utilities.getUuid().replace(/-/g, '');
  return a + b.slice(0, 16);
}

/* 1.0 / 0.8 정수 해 — deltaTenths 는 10배 정수(0.8 → 8, 1.0 → 10, 4.4 → 44).
   10*a + 8*b === t (a = 1.0 단건 수, b = 0.8 멀티배달 수) 를 만족하는 비음 정수 해 중
   b 가 가장 큰 해(멀티배달 비중 81.1% 반영)의 a + b 를 반환한다.
   정확한 해가 없을 때만(극히 드문 반올림 예외) Math.round(t / 8) 로 폴백. */
function rtSolveUnits_(deltaTenths) {
  var t = Math.round(Number(deltaTenths) || 0);
  if (t <= 0) return 0;
  for (var b = Math.floor(t / 8); b >= 0; b--) {
    var rem = t - 8 * b;
    if (rem % 10 === 0) return (rem / 10) + b;
  }
  return Math.round(t / 8);
}

/* 자동 수집용: 실시간_현황 시트에 기사별 현황을 한 번에 일괄 append (JSON POST action=pushRealtimeBatch) */
function pushRealtimeBatch(p) {
  try {
    p = p || {};
    var props = PropertiesService.getScriptProperties();
    var savedKey = props.getProperty(REALTIME_UPLOAD_KEY_PROP);
    if (!savedKey) {
      var newKey = riderNewUploadKey_();
      props.setProperty(REALTIME_UPLOAD_KEY_PROP, newKey);
      return { ok: false, reason: 'KEY_CREATED', key: newKey, message: '업로드 키를 새로 만들었습니다. 같은 키로 다시 호출하세요.' };
    }
    var given = String(p.key == null ? '' : p.key).trim();
    if (!given || given !== savedKey) {
      return { ok: false, reason: 'UNAUTHORIZED', message: '업로드 키가 올바르지 않습니다.' };
    }
    var date = String(p.date == null ? '' : p.date).trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return { ok: false, reason: 'BAD_DATE', message: 'date 는 YYYY-MM-DD 형식이어야 합니다.' };
    }
    var updatedAt = riderTimeText_(p.updatedAt);
    if (!/^\d{2}:\d{2}$/.test(updatedAt)) {
      return { ok: false, reason: 'BAD_TIME', message: 'updatedAt 은 HH:MM 형식이어야 합니다.' };
    }
    var rows = p.rows;
    if (!rows || Object.prototype.toString.call(rows) !== '[object Array]' || !rows.length) {
      return { ok: false, reason: 'NO_ROWS', message: 'rows 배열이 비어 있습니다.' };
    }
    if (rows.length > 600) {
      return { ok: false, reason: 'TOO_MANY_ROWS', message: '한 번에 최대 600행까지 업로드할 수 있습니다.' };
    }

    var ss = riderOpenSs_();
    var sh = ss.getSheetByName(RIDER_APP_SHEETS.REALTIME);
    if (!sh) sh = ss.insertSheet(RIDER_APP_SHEETS.REALTIME);
    var lastRow = sh.getLastRow();
    if (lastRow < 1) {
      sh.getRange(1, 1, 1, REALTIME_SHEET_HEADERS.length).setValues([REALTIME_SHEET_HEADERS]);
      lastRow = 1;
    }
    // 같은 date + 같은 updatedAt 의 기사별 배치가 이미 있으면 중복으로 보고 건너뜀
    if (lastRow > 1) {
      var existing = sh.getRange(2, 1, lastRow - 1, 3).getValues();
      for (var i = 0; i < existing.length; i++) {
        var eu = String(existing[i][0] == null ? '' : existing[i][0]).trim();
        if (eu.indexOf('전체') === 0) continue;
        if (riderNormDate_(existing[i][1]) === date && riderTimeText_(existing[i][2]) === updatedAt) {
          return { ok: true, added: 0, skipped: rows.length, duplicate: true, date: date, updatedAt: updatedAt };
        }
      }
    }

    var round1 = function (v) { return Math.round(riderNum_(v) * 10) / 10; };

    // 직전 배치(같은 기준일 · 이번 updatedAt 보다 이전 수집시각 중 가장 최근 배치)의 기사별 값 → prevByUser
    // 델타 방식: 직전 배치 대비 증가분을 1.0/0.8 정수 해로 환산해 누적한다.
    var prevByUser = {};
    if (lastRow > 1) {
      var curMins = riderTimeMinutes_(updatedAt);
      var metaAll = sh.getRange(2, 1, lastRow - 1, 3).getValues(); // USER_ID, 기준일, 수집시각
      var prevMins = -1;
      var prevIdx = [];
      for (var h = 0; h < metaAll.length; h++) {
        if (riderNormDate_(metaAll[h][1]) !== date) continue;
        var hm = riderTimeMinutes_(metaAll[h][2]);
        if (hm === null || curMins === null || hm >= curMins) continue;
        if (hm > prevMins) { prevMins = hm; prevIdx = [h]; }
        else if (hm === prevMins) { prevIdx.push(h); }
      }
      if (prevIdx.length) {
        var firstH = prevIdx[0];
        var lastH = prevIdx[prevIdx.length - 1];
        var prevSet = {};
        for (var pi = 0; pi < prevIdx.length; pi++) prevSet[prevIdx[pi]] = true;
        var span = sh.getRange(firstH + 2, 1, lastH - firstH + 1, REALTIME_SHEET_HEADERS.length).getValues();
        for (var pk = 0; pk < span.length; pk++) {
          if (!prevSet[firstH + pk]) continue;
          var prow = span[pk];
          var puid = String(prow[0] == null ? '' : prow[0]).trim();
          if (!puid) continue;
          prevByUser[puid] = {
            rejectRaw: riderNum_(prow[3]),
            cancelRaw: riderNum_(prow[4]),
            doneRaw: riderNum_(prow[5]),
            cancelEst: riderNum_(prow[6]),
            doneEst: riderNum_(prow[7]),
            note: String(prow[8] == null ? '' : prow[8]).trim() // v16: 운행 상태 전환 감지용 (DELIVERING/WAITING/ON/OFF)
          };
        }
      }
    }

    var matrix = rows.map(function (r) {
      r = r || {};
      var uid = String(r.userId == null ? '' : r.userId).trim();
      var rejectRaw = round1(riderNum_(r.rejectRaw));
      var cancelRaw = round1(riderNum_(r.cancelRaw));
      var doneRaw = round1(riderNum_(r.doneRaw));
      var prev = prevByUser[uid] || { rejectRaw: 0, cancelRaw: 0, doneRaw: 0, cancelEst: 0, doneEst: 0 };
      var dRejectT = Math.round((rejectRaw - prev.rejectRaw) * 10);
      var dCancel = round1(cancelRaw - prev.cancelRaw);
      var dDoneT = Math.round((doneRaw - prev.doneRaw) * 10);
      // 음수 보정 안전장치: 쿠팡에서 과거 건을 사후 조정/감소한 필드는 누적 델타 대신 원본에서 재계산
      var cancelEst = (dRejectT < 0 || dCancel < 0)
        ? rtSolveUnits_(Math.round(rejectRaw * 10)) + cancelRaw
        : prev.cancelEst + rtSolveUnits_(dRejectT) + dCancel;
      var doneEst = (dDoneT < 0)
        ? rtSolveUnits_(Math.round(doneRaw * 10))
        : prev.doneEst + rtSolveUnits_(dDoneT);
      return [
        uid,
        date,
        updatedAt,
        rejectRaw,
        cancelRaw,
        doneRaw,
        Math.round(cancelEst),
        Math.round(doneEst),
        String(r.note == null ? '' : r.note).slice(0, 200)
      ];
    });
    sh.getRange(lastRow + 1, 2, matrix.length, 2).setNumberFormat('@');
    sh.getRange(lastRow + 1, 1, matrix.length, REALTIME_SHEET_HEADERS.length).setValues(matrix);

    // v16: 쓰기 성공 → 서버 캐시 즉시 무효화 (조회는 다음 요청부터 새 데이터로 채워짐)
    try { riderCacheBump_(); } catch (eCache) {}

    // v16: 직전 배치 대비 운행 시작/종료 전환 감지 → 즐겨찾기 관리자에게 푸시 (실패해도 본업은 성공)
    var notified = 0;
    try {
      var pushRes = riderPushDetectTransitions_(ss, date, updatedAt, prevByUser, matrix);
      if (pushRes && pushRes.sent) notified = pushRes.sent;
    } catch (ePush) { notified = 0; }

    // v18: 실시간_현황 롤링 정리 — rtSolveUnits_ 델타 누적 계산과 새 배치 저장이 모두 끝난 뒤에만 실행
    //      (직전 배치를 먼저 지우면 다음 누적 계산이 0부터 다시 시작해 1건도 어긋날 수 있으므로 순서 고정)
    //      오늘 최신 2개 배치만 남기고 오래된 배치 삭제, 이전 영업일은 최종 1개 배치만 아카이브로 이동. 실패해도 본업은 성공.
    var archivedRows = 0;
    var prunedRows = 0;
    try {
      var archRes = archiveOldRealtimeRows();
      if (archRes && archRes.ok) {
        if (archRes.moved) archivedRows = archRes.moved;
        if (archRes.deletedToday) prunedRows = archRes.deletedToday;
      }
    } catch (eArch) {}

    return { ok: true, added: matrix.length, skipped: 0, duplicate: false, date: date, updatedAt: updatedAt, notified: notified, archived: archivedRows, pruned: prunedRows };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: String(err && err.message ? err.message : err) };
  }
}

function riderBuildHome_(ss, uid) {
  const statsT = riderTable_(ss, RIDER_APP_SHEETS.WEEKLY_STATS);
  let weekly = { has: false, period: '', done: 0, diff: '', upload: '', deductCount: 0 };
  for (let i = 0; i < statsT.rows.length; i++) {
    const r = statsT.rows[i];
    if (String(riderCell_(statsT, r, 'USER_ID')).trim() === uid) {
      weekly = {
        has: true,
        period: String(riderCell_(statsT, r, '기간표시')).trim(),
        done: Math.round(riderNum_(riderCell_(statsT, r, '이번주완료'))),
        diff: String(riderCell_(statsT, r, '대비표시')).trim(),
        upload: String(riderCell_(statsT, r, '업로드일시')).trim(),
        deductCount: Math.round(riderNum_(riderCell_(statsT, r, '차감건수')))
      };
      break;
    }
  }

  const rankT = riderTable_(ss, RIDER_APP_SHEETS.WEEKLY_RANKING);
  const ranking = [];
  let rankingPeriod = '';
  rankT.rows.forEach(function (r) {
    const rank = Math.round(riderNum_(riderCell_(rankT, r, '순위')));
    const count = Math.round(riderNum_(riderCell_(rankT, r, '완료건수')));
    if (!rankingPeriod) {
      const rp = String(riderCell_(rankT, r, '기간표시')).trim();
      if (rp) rankingPeriod = rp;
    }
    if (!rank && !count) return;
    ranking.push({
      rank: rank,
      count: count,
      text: String(riderCell_(rankT, r, '순위표시')).trim()
    });
  });
  const prevRank = riderPrevRanking_(ss);
  ranking.sort(function (a, b) { return a.rank - b.rank; });

  const sortMap = riderWeekSortMap_(ss);
  const summaryT = riderTable_(ss, RIDER_APP_SHEETS.SUMMARY);
  const weeks = [];
  summaryT.rows.forEach(function (r) {
    if (String(riderCell_(summaryT, r, 'USER_ID')).trim() !== uid) return;
    const wl = String(riderCell_(summaryT, r, 'WEEK_LABEL')).trim();
    if (!wl) return;
    weeks.push({
      weekLabel: wl,
      title: wl + ' 정산서',
      payout: Math.round(riderNum_(riderCell_(summaryT, r, 'TOTAL_PAYOUT'))),
      sort: riderWeekOrder_(wl, sortMap[wl])
    });
  });
  weeks.sort(function (a, b) { return b.sort - a.sort; });

  const deductPeriod = riderDeductPeriod_(ss);
  const deducts = riderDeductItems_(ss, uid, deductPeriod);
  const realtime = riderRealtime_(ss, uid);
  const mission = riderMission_(ss, uid, realtime);
  if (realtime && realtime._weekCtx) delete realtime._weekCtx;

  return {
    ok: true,
    user: { userId: uid },
    weekly: weekly,
    realtime: realtime,
    mission: mission,
    ranking: ranking.slice(0, 5),
    rankingPeriod: rankingPeriod || weekly.period || '',
    prevRanking: prevRank.items,
    prevRankingPeriod: prevRank.period,
    weeks: weeks.map(function (w) { return { weekLabel: w.weekLabel, title: w.title, payout: w.payout }; }),
    deductCount: deducts.length,
    deductPeriod: deductPeriod ? deductPeriod.label : ''
  };
}

/* 취소율(%) — 소수점 둘째 자리 반올림. 총 오더가 0이면 0 */
function riderCancelRate_(cancelCount, totalOrders) {
  return totalOrders > 0 ? Math.round((cancelCount / totalOrders * 100) * 100) / 100 : 0;
}

function riderCancelMsg_(cancelCount, totalOrders) {
  if (cancelCount <= 0) {
    return { text: '취소율 0.00% 이벤트 정상지급', level: 'ok' };
  }
  const rate = riderCancelRate_(cancelCount, totalOrders);
  if (rate >= 10) {
    const allowed = Math.floor(totalOrders * 0.10);
    const over = Math.max(0, cancelCount - allowed);
    return { text: '취소율 ' + rate.toFixed(2) + '% (허용+' + over + '건) 거절수량 주의 부탁드립니다', level: 'warn' };
  }
  return { text: '취소율 ' + rate.toFixed(2) + '% · 취소 ' + cancelCount + '건', level: 'info' };
}

function riderBuildSummary_(ss, uid, weekLabel) {
  const t = riderTable_(ss, RIDER_APP_SHEETS.SUMMARY);
  const matches = [];
  t.rows.forEach(function (r) {
    if (String(riderCell_(t, r, 'USER_ID')).trim() === uid) matches.push(r);
  });
  if (matches.length === 0) {
    return { ok: false, reason: 'NO_DATA', message: '정산 내역이 없습니다.' };
  }

  let row = null;
  const wl = String(weekLabel == null ? '' : weekLabel).trim();
  if (wl) {
    for (let i = 0; i < matches.length; i++) {
      if (String(riderCell_(t, matches[i], 'WEEK_LABEL')).trim() === wl) { row = matches[i]; break; }
    }
  }
  if (!row) {
    const sortMap = riderWeekSortMap_(ss);
    matches.sort(function (a, b) {
      const wa = String(riderCell_(t, a, 'WEEK_LABEL')).trim();
      const wb = String(riderCell_(t, b, 'WEEK_LABEL')).trim();
      return riderWeekOrder_(wb, sortMap[wb]) - riderWeekOrder_(wa, sortMap[wa]);
    });
    row = matches[0];
  }

  const label = String(riderCell_(t, row, 'WEEK_LABEL')).trim();
  const val = function (header) { return riderNum_(riderCell_(t, row, header)); };

  const totalOrders = Math.round(val('TOTAL_ORDERS'));
  const cancelCount = Math.round(val('CANCEL_COUNT'));
  const cancelRate = riderCancelRate_(cancelCount, totalOrders);
  const branchEvent = val('BRANCH_EVENT');
  const mission = riderWeekMission_(ss, uid, label);
  const missionMissed = !!(mission && mission.enabled && mission.isClosed && !mission.success);
  const cancelOver = cancelCount > 0 && cancelRate >= 10;
  let cancelMsg = riderCancelMsg_(cancelCount, totalOrders);
  /* 지사 이벤트(BRANCH_EVENT > 0) 가 있는 예외 지급자:
     취소율 10%↑ 또는 주간 미션 미달이어도 관리자 협의·요청으로 이번 주 지급 처리된 경우 → 주황(exception) 표시 */
  if (branchEvent > 0) {
    if (cancelOver && missionMissed) {
      const bothNote = '취소율·미션 기준에 미달했으나 관리자 협의·요청으로 이번 주는 지급 처리되었습니다. 다음 주부터는 기준 준수 부탁드립니다!';
      cancelMsg = { text: '취소율 ' + cancelRate.toFixed(2) + '% · ' + bothNote, level: 'exception' };
      mission.exceptionPaid = true;
      mission.exceptionNote = bothNote;
    } else if (cancelOver) {
      cancelMsg = { text: '취소율 ' + cancelRate.toFixed(2) + '% · 취소 기준을 초과했지만 관리자 협의·요청으로 이번 주는 지급 처리되었습니다. 다음 주부터는 취소율 관리 부탁드립니다!', level: 'exception' };
    } else if (missionMissed) {
      mission.exceptionPaid = true;
      mission.exceptionNote = '주 5일 미션에는 아쉽게 못 미쳤지만 관리자 협의·요청으로 이번 주는 지급 처리되었습니다. 다음 주는 목표 달성 부탁드립니다!';
    }
  }

  const segDefs = [
    ['BREAKFAST', 'Breakfast'],
    ['LUNCH_PEAK', 'Lunch Peak'],
    ['POST_LUNCH', 'Post Lunch'],
    ['DINNER_PEAK', 'Dinner Peak'],
    ['POST_DINNER', 'Post Dinner']
  ];
  const segments = [];
  segDefs.forEach(function (d) {
    const v = Math.round(val(d[0]));
    if (v !== 0) segments.push({ key: d[0], label: d[1], value: v });
  });

  const buildItems = function (defs) {
    const items = [];
    defs.forEach(function (d) {
      const v = val(d[0]);
      if (Math.round(v) !== 0) {
        items.push({ key: d[0], label: d[1], value: v, style: d[2] || 'normal' });
      }
    });
    return items;
  };

  const settleItems = buildItems([
    ['SETTLEMENT_AMT', '정산금액', 'normal'],
    ['TOTAL_SUBSIDY', '총 지원금', 'normal'],
    ['DEDUCTION_AMT', '차감내역', 'deduct'],
    ['COUPANG_SETTLEMENT', '쿠팡정산', 'normal']
  ]);

  const missionItems = buildItems([
    ['COUPANG_MISSION', '쿠팡 미션', 'normal'],
    ['TEMP_MISSION', '임시 미션', 'normal'],
    ['PREV_MISSING', '전주 누락분', 'normal'],
    ['BRANCH_EVENT', '지사 이벤트', 'bonus'],
    ['OTHER_EVENT', '기타 이벤트', 'normal']
  ]);

  const taxItems = buildItems([
    ['TOTAL_SETTLEMENT', '총 정산금액', 'normal'],
    ['EMP_INS', '고용보험', 'normal'],
    ['IND_INS', '산재보험', 'normal'],
    ['HOURLY_INS', '시간제보험', 'normal'],
    ['INS_RETRO', '보험료 소급', 'normal'],
    ['WITHHOLD_TAX', '원천세 (3.3%)', 'normal'],
    ['LEASE_FEE', '리스료', 'normal'],
    ['ADVANCE_PAY', '선지급', 'normal'],
    ['ETC_DEDUCTION', '기타', 'normal']
  ]);

  const groups = [
    { key: 'settle', title: '정산 / 지원 / 차감', items: settleItems },
    { key: 'mission', title: '미션 / 이벤트', items: missionItems },
    { key: 'tax', title: '과세 / 보험 / 세금 / 지사차감', items: taxItems }
  ].filter(function (g) { return g.items.length > 0; });

  let pdfView = String(riderCell_(t, row, 'PDF_VIEW_URL')).trim();
  let pdfDownload = String(riderCell_(t, row, 'PDF_DOWNLOAD_URL')).trim();
  if (!/^https?:\/\//i.test(pdfView)) pdfView = '';
  if (!/^https?:\/\//i.test(pdfDownload)) pdfDownload = '';

  return {
    ok: true,
    user: { userId: uid },
    weekLabel: label,
    title: label + ' 정산서',
    totalOrders: totalOrders,
    cancelCount: cancelCount,
    cancelMsg: cancelMsg.text,
    cancelLevel: cancelMsg.level,
    mission: mission,
    segments: segments,
    groups: groups,
    totalPayout: Math.round(val('TOTAL_PAYOUT')),
    pdfViewUrl: pdfView,
    pdfDownloadUrl: pdfDownload
  };
}

/* ------------------------------------------------------------------ */
/* 클라이언트 호출용 공개 API (매 호출마다 서버 검증)                       */
/* ------------------------------------------------------------------ */

function getRiderHome(userId, pin) {
  try {
    const auth = riderAuth_(userId, pin);
    if (!auth.ok) return auth;
    // v16: 90초 서버 캐시 (쓰기 API 성공 시 버전 증가로 즉시 무효화)
    const ck = riderCacheKey_('home', auth.userId);
    const hit = riderCacheGet_(ck);
    if (hit) return hit;
    const ss = riderOpenSs_();
    const out = riderBuildHome_(ss, auth.userId);
    riderCachePut_(ck, out);
    return out;
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: '데이터를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

function getRiderSummary(userId, pin, weekLabel) {
  try {
    const auth = riderAuth_(userId, pin);
    if (!auth.ok) return auth;
    const ck = riderCacheKey_('sum', auth.userId + '|' + String(weekLabel == null ? '' : weekLabel));
    const hit = riderCacheGet_(ck);
    if (hit) return hit;
    const ss = riderOpenSs_();
    const out = riderBuildSummary_(ss, auth.userId, weekLabel);
    if (out && out.ok) riderCachePut_(ck, out);
    return out;
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: '정산 내역을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

function getRiderDeductions(userId, pin) {
  try {
    const auth = riderAuth_(userId, pin);
    if (!auth.ok) return auth;
    const ck = riderCacheKey_('ded', auth.userId);
    const hit = riderCacheGet_(ck);
    if (hit) return hit;
    const ss = riderOpenSs_();
    const deductPeriod = riderDeductPeriod_(ss);
    const items = riderDeductItems_(ss, auth.userId, deductPeriod);
    const out = {
      ok: true,
      user: { userId: auth.userId },
      items: items,
      period: deductPeriod ? deductPeriod.label : '',
      periodStart: deductPeriod ? deductPeriod.start : '',
      periodEnd: deductPeriod ? deductPeriod.end : ''
    };
    riderCachePut_(ck, out);
    return out;
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: '차감내역을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

/* ------------------------------------------------------------------ */
/* 읽기 전용 점검 (Apps Script 편집기에서 실행 — 시트/데이터 변경 없음)      */
/* ------------------------------------------------------------------ */

function testRiderWebAppReadOnly() {
  const ss = riderOpenSs_();
  const out = {};
  out.sheets = ss.getSheets().map(function (s) { return s.getName(); });

  const usersT = riderTable_(ss, RIDER_APP_SHEETS.USERS);
  out.usersHeaders = usersT.headers;
  out.usersCount = usersT.rows.length;

  const detailT = riderTable_(ss, RIDER_APP_SHEETS.DAILY_DEDUCT);
  out.deductHeaders = detailT.headers;

  const summaryT = riderTable_(ss, RIDER_APP_SHEETS.SUMMARY);
  out.summaryHeaders = summaryT.headers;

  out.lookup_정승우4804 = lookupRider('정승우4804');
  out.lookup_박진성0738 = lookupRider('박진성0738');
  out.lookup_없는아이디 = lookupRider('없는아이디0000');

  const realtimeT = riderTable_(ss, RIDER_APP_SHEETS.REALTIME);
  out.realtimeHeaders = realtimeT.headers;
  out.realtimeRowCount = realtimeT.rows.length;
  out.realtime = riderRealtime_(ss, '정승우4804');

  out.home_정승우4804 = riderBuildHome_(ss, '정승우4804');
  out.home_박진성0738 = riderBuildHome_(ss, '박진성0738');

  out.summary_정승우4804 = riderBuildSummary_(ss, '정승우4804', '12-3주차');
  out.summary_박진성0738 = riderBuildSummary_(ss, '박진성0738', '12-3주차');

  out.deductions_정승우4804 = riderDeductItems_(ss, '정승우4804');
  out.deductions_박진성0738 = riderDeductItems_(ss, '박진성0738');

  // 인증 실패 경로(읽기 전용 — FAIL_COUNT 등 변경 없음)
  out.auth_emptyPin = riderAuth_('정승우4804', '');
  out.auth_wrongPin = riderAuth_('정승우4804', '0000');
  out.auth_missingUser = riderAuth_('없는아이디0000', '1234');

  const json = JSON.stringify(out);
  Logger.log('RIDER_WEBAPP_TEST_START');
  Logger.log(json);
  Logger.log('RIDER_WEBAPP_TEST_END len=' + json.length);
  return out;
}

/* ------------------------------------------------------------------ */
/* 홈 화면 아이콘 (공개 PNG 1회 생성 후 스크립트 속성에 URL 저장)          */
/* ------------------------------------------------------------------ */

function setupRiderAppIcon() {
  var props = PropertiesService.getScriptProperties();
  var fileName = 'team_attack_app_icon_160.png';
  var file = null;
  var files = DriveApp.getFilesByName(fileName);
  while (files.hasNext()) {
    var f = files.next();
    if (!f.isTrashed()) { file = f; break; }
  }
  if (!file) {
    var html = HtmlService.createHtmlOutputFromFile('RiderApp').getContent();
    var m = html.match(/rel=["']apple-touch-icon["'][^>]*href=["']data:image\/png;base64,([^"']+)["']/i);
    if (!m) throw new Error('RiderApp.html에서 아이콘 base64를 찾지 못했습니다.');
    var b64 = m[1].replace(/&#([0-9]+);/g, function (_, n) { return String.fromCharCode(Number(n)); }).replace(/&#x([0-9a-fA-F]+);/g, function (_, h) { return String.fromCharCode(parseInt(h, 16)); }).replace(/&amp;/g, '&');
    var blob = Utilities.newBlob(Utilities.base64Decode(b64), 'image/png', fileName);
    file = DriveApp.createFile(blob);
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  }
  var id = file.getId();
  var url = 'https://drive.google.com/thumbnail?id=' + id + '&sz=w256';
  props.setProperty('RIDER_APP_ICON_URL', url);
  props.setProperty('RIDER_APP_ICON_ID', id);
  Logger.log('RIDER_APP_ICON_ID=' + id);
  Logger.log('RIDER_APP_ICON_URL=' + url);
  return { ok: true, id: id, url: url };
}


function riderDateYmd_(v) {
  if (!v) return '';
  if (Object.prototype.toString.call(v) === '[object Date]' && !isNaN(v.getTime())) {
    return Utilities.formatDate(v, Session.getScriptTimeZone() || 'Asia/Seoul', 'yyyy-MM-dd');
  }
  const s = String(v).trim().replace(/\./g, '-').replace(/\/+/g, '-');
  const m = s.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (!m) return '';
  return m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2);
}

function riderFmtPeriod_(minYmd, maxYmd) {
  if (!minYmd || !maxYmd) return '';
  const a = minYmd.replace(/-/g, '.') + '.';
  const bParts = maxYmd.split('-');
  const aParts = minYmd.split('-');
  if (minYmd === maxYmd) return a;
  if (aParts[0] === bParts[0]) {
    return a + '~' + bParts[1] + '.' + bParts[2] + '.';
  }
  return a + '~' + maxYmd.replace(/-/g, '.') + '.';
}

function riderPrevRanking_(ss) {
  const empty = { period: '', items: [] };
  const sh = ss.getSheetByName('일정산_완료');
  if (!sh) return empty;
  const doneT = riderTable_(ss, '일정산_완료');
  if (!doneT.rows.length) return empty;

  const dateMap = {};
  const records = [];
  doneT.rows.forEach(function (r) {
    const ymd = riderDateYmd_(riderCell_(doneT, r, '기준일'));
    const nm = String(riderCell_(doneT, r, '성함')).trim();
    const cnt = Math.round(riderNum_(riderCell_(doneT, r, '완료건수')));
    if (!ymd || !nm) return;
    dateMap[ymd] = true;
    records.push({ ymd: ymd, nm: nm, cnt: cnt });
  });

  const dates = Object.keys(dateMap).sort();
  if (!dates.length) return empty;
  const latestStr = dates[dates.length - 1];
  const p = latestStr.split('-').map(Number);
  const latestDt = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
  // Coupang week: Wed(3) ~ Tue(2)
  const daysSinceWed = (latestDt.getUTCDay() - 3 + 7) % 7;
  const curStart = new Date(latestDt.getTime() - daysSinceWed * 86400000);
  const prevStart = new Date(curStart.getTime() - 7 * 86400000);
  const prevEnd = new Date(curStart.getTime() - 1 * 86400000);
  const fmtUtc = function (d) {
    return d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2) + '-' + ('0' + d.getUTCDate()).slice(-2);
  };
  const ps = fmtUtc(prevStart);
  const pe = fmtUtc(prevEnd);

  const totals = {};
  const usedDates = {};
  records.forEach(function (rec) {
    if (rec.ymd >= ps && rec.ymd <= pe) {
      usedDates[rec.ymd] = true;
      totals[rec.nm] = (totals[rec.nm] || 0) + rec.cnt;
    }
  });
  const used = Object.keys(usedDates).sort();
  if (!used.length) return empty;

  const sorted = Object.keys(totals).map(function (k) { return totals[k]; }).sort(function (a, b) { return b - a; }).slice(0, 5);
  return {
    period: riderFmtPeriod_(used[0], used[used.length - 1]),
    items: sorted.map(function (cnt, idx) {
      return { rank: idx + 1, count: cnt, text: (idx + 1) + '위 · ' + cnt + '건' };
    })
  };
}

/* ================================================================== */
/* v16 신규: 서버 캐시 (CacheService 90초 + 버전 무효화)                  */
/*   - CacheService 스크립트 캐시는 항목당 최대 100KB → 95,000자 초과 시 생략 */
/*   - 쓰기 API 성공 시 riderCacheBump_() 로 버전을 올리면 모든 조회 키가  */
/*     자동으로 빗나가 다음 요청에서 새 데이터로 다시 채워진다.             */
/* ================================================================== */

var RIDER_CACHE_TTL_SEC = 90;
var RIDER_CACHE_VER_PROP = 'DATA_CACHE_VERSION';
var RIDER_CACHE_NS = 'osv19';

function riderCacheVer_() {
  try {
    var v = PropertiesService.getScriptProperties().getProperty(RIDER_CACHE_VER_PROP);
    return String(v || '1');
  } catch (e) { return '1'; }
}

function riderCacheBump_() {
  try {
    var props = PropertiesService.getScriptProperties();
    var cur = Number(props.getProperty(RIDER_CACHE_VER_PROP) || '1');
    if (!cur || isNaN(cur)) cur = 1;
    props.setProperty(RIDER_CACHE_VER_PROP, String(cur + 1));
  } catch (e) {}
}

function riderCacheKey_(kind, suffix) {
  return RIDER_CACHE_NS + ':' + kind + ':' + riderCacheVer_() + ':' + String(suffix == null ? '' : suffix);
}

function riderCacheGet_(key) {
  try {
    var raw = CacheService.getScriptCache().get(key);
    if (!raw) return null;
    var parsed = JSON.parse(raw);
    return parsed == null ? null : parsed;
  } catch (e) { return null; }
}

function riderCachePut_(key, obj) {
  try {
    if (obj == null) return false;
    var raw = JSON.stringify(obj);
    if (!raw || raw.length > 95000) return false; // CacheService 값 최대 100KB
    CacheService.getScriptCache().put(key, raw, RIDER_CACHE_TTL_SEC);
    return true;
  } catch (e) { return false; }
}

function riderCacheRemove_(key) {
  try { CacheService.getScriptCache().remove(key); } catch (e) {}
}

/* ================================================================== */
/* v16 신규: OneSignal 웹 푸시 발송                                      */
/*   - App ID: 단일 앱 '팀어택 정산' (기사용·관리자용 공용)                 */
/*   - REST API Key 는 ScriptProperties 'ONESIGNAL_REST_API_KEY' 에만 저장 */
/*     (코드·로그·GitHub 어디에도 평문으로 남기지 않는다)                    */
/* ================================================================== */

var RIDER_ONESIGNAL_APP_ID = 'dbaf1f37-27d4-4ed2-9366-93d201be9c8b';
var RIDER_PUSH_REST_ENDPOINT = 'https://api.onesignal.com/notifications';
var RIDER_PUSH_KEY_PROP = 'ONESIGNAL_REST_API_KEY';
var RIDER_PUSH_RIDER_URL = 'https://dnjfao286-design.github.io/team-attack-rider/';
var RIDER_PUSH_ADMIN_URL = 'https://dnjfao286-design.github.io/team-attack-admin/';

function riderPushApiKey_() {
  try {
    return String(PropertiesService.getScriptProperties().getProperty(RIDER_PUSH_KEY_PROP) || '').trim();
  } catch (e) { return ''; }
}

/* OneSignal REST v2 발송 — 실패해도 예외를 던지지 않고 결과 객체만 반환 */
function riderPushSend_(payload) {
  var key = riderPushApiKey_();
  if (!key) return { ok: false, reason: 'NO_KEY', http: 0, recipients: null, errors: null };
  try {
    var res = UrlFetchApp.fetch(RIDER_PUSH_REST_ENDPOINT, {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Key ' + key },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });
    var code = res.getResponseCode();
    var json = null;
    try { json = JSON.parse(res.getContentText()); } catch (e) {}
    var ok = code >= 200 && code < 300;
    return {
      ok: ok,
      http: code,
      id: (json && json.id) ? json.id : '',
      recipients: (json && json.recipients != null) ? json.recipients : null,
      errors: (json && json.errors) ? json.errors : null,
      reason: ok ? '' : ('HTTP_' + code)
    };
  } catch (err) {
    var errMsg = String(err && err.message ? err.message : err);
    try { Logger.log('OneSignal push fetch error: ' + errMsg); } catch (eLog) {}
    return { ok: false, reason: 'FETCH_ERROR', http: 0, recipients: null, errors: null, message: errMsg };
  }
}

/* 실시간_현황 비고(note) → 상태 문자열 (adminStateFromNote_ 와 동일 규칙, 독립 정의) */
function riderPushStateFromNote_(note) {
  var s = String(note == null ? '' : note).trim().toUpperCase();
  if (!s) return '';
  if (s.indexOf('DELIVERING') >= 0) return 'delivering';
  if (s.indexOf('WAITING') >= 0) return 'waiting';
  if (/(^|[^A-Z])OFF([^A-Z]|$)/.test(s)) return 'offline';
  if (/(^|[^A-Z])ON([^A-Z]|$)/.test(s)) return 'online';
  return '';
}

function riderPushIsOnline_(state) {
  return state === 'delivering' || state === 'waiting' || state === 'online';
}

/* 직전 배치 상태와 비교해 운행 시작/종료 전환을 찾아 즐겨찾기 관리자에게 발송한다.
   matrix 행: [USER_ID, 기준일, 수집시각, 거절무시_원본, 취소_원본, 완료_원본, 취소_추정, 완료_추정, 비고]
   - OFF → DELIVERING/WAITING/ON : "🟢 {실명}님이 운행을 시작했습니다 ({시각} 기준)"
   - DELIVERING/WAITING/ON → OFF : "🟠 {실명}님이 운행을 종료했습니다 (금일 완료 {건수}건)" */
function riderPushDetectTransitions_(ss, date, updatedAt, prevByUser, matrix) {
  var transitions = [];
  for (var i = 0; i < matrix.length; i++) {
    var row = matrix[i];
    var uid = String(row[0] == null ? '' : row[0]).trim();
    if (!uid || uid.indexOf('전체') === 0) continue;
    var prev = prevByUser ? prevByUser[uid] : null;
    if (!prev) continue;
    var prevState = riderPushStateFromNote_(prev.note);
    var nextState = riderPushStateFromNote_(row[8]);
    var wasOnline = riderPushIsOnline_(prevState);
    var nowOnline = riderPushIsOnline_(nextState);
    if (prevState === 'offline' && nowOnline) {
      transitions.push({ uid: uid, type: 'start', doneEst: riderNum_(row[7]) });
    } else if (wasOnline && nextState === 'offline') {
      transitions.push({ uid: uid, type: 'end', doneEst: riderNum_(row[7]) });
    }
  }
  if (!transitions.length) return { transitions: 0, targeted: 0, sent: 0 };

  // 관리자_즐겨찾기: 기사 → 즐겨찾기한 관리자 목록
  var favT = riderTable_(ss, '관리자_즐겨찾기');
  var adminsByRider = {};
  favT.rows.forEach(function (r) {
    var aid = String(riderCell_(favT, r, 'ADMIN_ID')).trim();
    var rid = String(riderCell_(favT, r, 'USER_ID')).trim();
    if (!aid || !rid) return;
    if (!adminsByRider[rid]) adminsByRider[rid] = [];
    if (adminsByRider[rid].indexOf(aid) < 0) adminsByRider[rid].push(aid);
  });
  var targets = [];
  transitions.forEach(function (t) {
    var admins = adminsByRider[t.uid];
    if (admins && admins.length) { t.admins = admins; targets.push(t); }
  });
  if (!targets.length) return { transitions: transitions.length, targeted: 0, sent: 0 };

  // 실명: USERS.NAME → 연락처.NAME → 아이디에서 숫자 4자리 뗀 이름
  var nameByUid = {};
  var usersT = riderTable_(ss, RIDER_APP_SHEETS.USERS);
  usersT.rows.forEach(function (r) {
    var uid = String(riderCell_(usersT, r, 'USER_ID')).trim();
    var nm = String(riderCell_(usersT, r, 'NAME')).trim();
    if (uid && nm) nameByUid[uid] = nm;
  });
  var contactsT = riderTable_(ss, '연락처');
  contactsT.rows.forEach(function (r) {
    var uid = String(riderCell_(contactsT, r, 'USER_ID')).trim();
    var nm = String(riderCell_(contactsT, r, 'NAME')).trim();
    if (uid && nm && !nameByUid[uid]) nameByUid[uid] = nm;
  });

  var sent = 0;
  targets.forEach(function (t) {
    var nm = nameByUid[t.uid] || String(t.uid).replace(/\d{4}$/, '') || t.uid;
    var aliases = t.admins.map(function (a) { return 'admin:' + a; });
    var heading;
    if (t.type === 'start') {
      heading = '🟢 ' + nm + '님이 운행을 시작했습니다 (' + updatedAt + ' 기준)';
    } else {
      heading = '🟠 ' + nm + '님이 운행을 종료했습니다 (금일 완료 ' + Math.round(riderNum_(t.doneEst)) + '건)';
    }
    var r = riderPushSend_({
      app_id: RIDER_ONESIGNAL_APP_ID,
      include_aliases: { external_id: aliases },
      target_channel: 'push',
      headings: { ko: heading },
      contents: { ko: '즐겨찾기 기사 운행 알림 · 팀어택 정산' },
      url: RIDER_PUSH_ADMIN_URL
    });
    if (r && r.ok) sent++;
  });
  return { transitions: transitions.length, targeted: targets.length, sent: sent };
}

/* 관리자 앱 pushDeductionNotice / archiveRealtimeRows 액션을 위한 라우팅 (AdminWebApp.gs 의 adminApiDispatch_ 대신 여기서 처리) */
function pushDeductionNotice(p) {
  try {
    p = p || {};
    var savedKey = '';
    try { savedKey = PropertiesService.getScriptProperties().getProperty('REALTIME_UPLOAD_KEY') || ''; } catch (e) { savedKey = ''; }
    var given = String(p.key == null ? '' : p.key).trim();
    if (!savedKey || !given || given !== savedKey) {
      return { ok: false, reason: 'UNAUTHORIZED', message: '업로드 키가 올바르지 않습니다.' };
    }
    var ids = [];
    if (p.userIds && Object.prototype.toString.call(p.userIds) === '[object Array]') {
      p.userIds.forEach(function (u) { var x = String(u == null ? '' : u).trim(); if (x) ids.push(x); });
    }
    var one = String(p.userId == null ? '' : p.userId).trim();
    if (one && ids.indexOf(one) < 0) ids.push(one);
    if (!ids.length) return { ok: false, reason: 'NO_USER', message: 'userId 가 필요합니다.' };

    var count = Math.round(riderNum_(p.count));
    var amount = Math.round(riderNum_(p.amount != null ? p.amount : p.totalAmount));
    var store = String(p.store == null ? '' : p.store).trim();
    var heading = count > 0 ? ('새 차감내역이 ' + count + '건 발생했습니다') : '새 차감내역이 발생했습니다';
    var parts = [];
    if (amount !== 0) parts.push('합계 ' + amount.toLocaleString('ko-KR') + '원');
    if (store) parts.push(store);
    parts.push('소명이 필요하면 관리자에게 문의해 주세요.');
    var aliases = ids.map(function (u) { return 'rider:' + u; });
    var r = riderPushSend_({
      app_id: RIDER_ONESIGNAL_APP_ID,
      include_aliases: { external_id: aliases },
      target_channel: 'push',
      headings: { ko: heading },
      contents: { ko: parts.join(' · ') },
      url: RIDER_PUSH_RIDER_URL
    });
    return {
      ok: !!(r && r.ok),
      userIds: ids,
      sent: (r && r.ok) ? ids.length : 0,
      http: r ? r.http : 0,
      recipients: r ? r.recipients : null,
      errors: r ? r.errors : null,
      reason: (r && r.ok) ? '' : ((r && r.reason) || 'SEND_FAILED'),
      message: (r && !r.ok && r.message) ? r.message : ''
    };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: '차감 알림을 보내지 못했습니다.' };
  }
}

/* ================================================================== */
/* v18: 실시간_현황 롤링 정리 (초경량 유지)                                */
/*   - 실시간_현황: 기준일별로 최신 2개 배치만 유지. 3개 이상이면 오래된   */
/*     중간 배치를 자동 삭제한다.                                          */
/*   - 이전 영업일 행은 각 날짜의 최종(최신) 배치 1개만 실시간_아카이브로  */
/*     옮겨 보관하고, 실시간_현황에서는 제거한다.                          */
/*   - 실시간_아카이브: 기준일별 최종 1개 배치만 유지하고, 최근 14일과     */
/*     3,000행을 넘는 오래된 행은 자동 삭제한다.                          */
/*   - pushRealtimeBatch 에서는 rtSolveUnits_ 델타 계산·새 배치 저장 뒤에만 */
/*     이 함수를 호출한다. 수동 실행은 archiveRealtimeRows 액션.           */
/* ================================================================== */

var REALTIME_ARCHIVE_SHEET = '실시간_아카이브';
var REALTIME_KEEP_BATCHES_PER_DAY = 2;   // 같은 영업일 최신 2개 배치(직전 누적 + 최신)
var REALTIME_ARCHIVE_KEEP_DAYS = 14;    // 실시간_아카이브 최근 14일
var REALTIME_ARCHIVE_MAX_ROWS = 3000;   // 실시간_아카이브 최대 3,000행

function realtimeBatchAt_(v) {
  var s = riderTimeText_(v);
  return /^\d{2}:\d{2}$/.test(s) ? s : '';
}

function realtimeRowNonEmpty_(row) {
  for (var c = 0; c < row.length; c++) {
    if (String(row[c] == null ? '' : row[c]).trim() !== '') return true;
  }
  return false;
}

function realtimeYmdMinusDays_(ymd, days) {
  var p = String(ymd == null ? '' : ymd).split('-').map(Number);
  if (p.length !== 3 || !p[0]) return '';
  var d = new Date(Date.UTC(p[0], p[1] - 1, p[2]) - Number(days || 0) * 86400000);
  return d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2) + '-' + ('0' + d.getUTCDate()).slice(-2);
}

function archiveOldRealtimeRows() {
  try {
    var ss = riderOpenSs_();
    var sh = ss.getSheetByName(RIDER_APP_SHEETS.REALTIME);
    if (!sh) return { ok: true, moved: 0, kept: 0, deletedToday: 0, dates: [], message: '실시간_현황 탭이 없습니다.' };
    var lastRow = sh.getLastRow();
    if (lastRow <= 1) return { ok: true, moved: 0, kept: 0, deletedToday: 0, dates: [], message: '실시간_현황에 데이터가 없습니다.' };
    var width = Math.max(sh.getLastColumn(), REALTIME_SHEET_HEADERS.length);
    var header = sh.getRange(1, 1, 1, width).getValues()[0].map(function (x) { return String(x == null ? '' : x).trim(); });
    var cDate = -1, cAt = -1;
    for (var h = 0; h < header.length; h++) {
      if (header[h] === '기준일') cDate = h;
      if (header[h] === '수집시각') cAt = h;
    }
    if (cDate < 0) return { ok: false, reason: 'NO_DATE_COL', message: '기준일 컬럼을 찾지 못했습니다.' };
    if (cAt < 0) return { ok: false, reason: 'NO_TIME_COL', message: '수집시각 컬럼을 찾지 못했습니다.' };

    // 1) 실시간_현황 전체를 읽어 기준일·수집시각(영업일 분 키)으로 분류
    var body = sh.getRange(2, 1, lastRow - 1, width).getValues();
    var parsed = [];
    var datesSeen = {};
    var dates = [];
    var beforeLive = 0;
    for (var i = 0; i < body.length; i++) {
      var row = body[i];
      if (!realtimeRowNonEmpty_(row)) continue;
      beforeLive++;
      var d0 = riderNormDate_(row[cDate]);
      var at0 = realtimeBatchAt_(row[cAt]);
      var mins0 = at0 ? riderTimeMinutes_(row[cAt]) : null;
      if (!d0 || !at0 || mins0 === null) {
        parsed.push({ valid: false, row: row }); // 해석 불가한 알 수 없는 행은 지우지 않고 유지
        continue;
      }
      if (!datesSeen[d0]) { datesSeen[d0] = true; dates.push(d0); }
      parsed.push({ valid: true, row: row, date: d0, at: at0, mins: mins0 });
    }
    dates.sort();
    if (!dates.length) {
      return { ok: true, moved: 0, kept: beforeLive, deletedToday: 0, dates: [], message: '기준일이 있는 행이 없습니다.' };
    }
    var latestDate = dates[dates.length - 1];

    // 2) 날짜별 배치 목록 — 수집시각을 영업일 기준 분 키로 정렬
    var batches = {}; // date -> at -> { mins }
    parsed.forEach(function (p) {
      if (!p.valid) return;
      var dm = batches[p.date] || (batches[p.date] = {});
      if (!dm[p.at]) dm[p.at] = { mins: p.mins };
    });

    var latestKeepAt = {};   // 최신 기준일에서 남길 최신 2개 배치
    var latestBatchTimes = [];
    var priorFinalAt = {};   // 이전 영업일별 아카이브로 보낼 최종 배치
    var movedDates = [];
    dates.forEach(function (d) {
      var dm = batches[d];
      var ats = Object.keys(dm).sort(function (a, b) { return dm[a].mins - dm[b].mins; });
      if (!ats.length) return;
      if (d === latestDate) {
        var keepAts = ats.slice(Math.max(0, ats.length - REALTIME_KEEP_BATCHES_PER_DAY));
        keepAts.forEach(function (a) { latestKeepAt[a] = true; });
        latestBatchTimes = keepAts;
      } else {
        priorFinalAt[d] = ats[ats.length - 1];
        movedDates.push(d);
      }
    });

    // 3) 실시간_현황에 남길 행 / 오늘 삭제할 행 / 아카이브로 보낼 이전 날짜 최종 배치
    var stayRows = [];
    var archiveCandidates = [];
    var deletedToday = 0;
    var deletedPrior = 0;
    parsed.forEach(function (p) {
      if (!p.valid) { stayRows.push(p.row); return; }
      if (p.date === latestDate) {
        if (latestKeepAt[p.at]) stayRows.push(p.row);
        else deletedToday++;
      } else if (priorFinalAt[p.date] === p.at) {
        archiveCandidates.push({ date: p.date, at: p.at, mins: p.mins, row: p.row });
      } else {
        deletedPrior++;
      }
    });
    var stayCount = stayRows.length;

    // 4) 아카이브 탭 준비 (헤더 일치 확인)
    var arch = ss.getSheetByName(REALTIME_ARCHIVE_SHEET);
    var createdArch = false;
    if (!arch) { arch = ss.insertSheet(REALTIME_ARCHIVE_SHEET); createdArch = true; }
    var archLast = arch.getLastRow();
    if (archLast < 1 || arch.getLastColumn() < 1) {
      arch.getRange(1, 1, 1, header.length).setValues([header]);
      archLast = 1;
    } else {
      var ah = arch.getRange(1, 1, 1, header.length).getValues()[0].map(function (x) { return String(x == null ? '' : x).trim(); });
      if (ah.join('|') !== header.join('|')) {
        return { ok: false, reason: 'HEADER_MISMATCH', message: '실시간_아카이브 헤더가 실시간_현황과 다릅니다.' };
      }
    }

    // 5) 기존 아카이브 + 이전 날짜 최종 배치를 합쳐 기준일별 최종 1개 배치만 남긴다
    var archBatches = {}; // date -> at -> { mins, rows: [] }
    var archUnknown = [];
    var archBefore = 0;
    if (archLast > 1) {
      var archBody = arch.getRange(2, 1, archLast - 1, header.length).getValues();
      for (var ai = 0; ai < archBody.length; ai++) {
        var arow = archBody[ai];
        if (!realtimeRowNonEmpty_(arow)) continue;
        archBefore++;
        var ad = riderNormDate_(arow[cDate]);
        var aat = realtimeBatchAt_(arow[cAt]);
        var amins = aat ? riderTimeMinutes_(arow[cAt]) : null;
        if (!ad || !aat || amins === null) { archUnknown.push(arow); continue; }
        var adm = archBatches[ad] || (archBatches[ad] = {});
        var ab = adm[aat] || (adm[aat] = { mins: amins, rows: [] });
        ab.rows.push(arow);
      }
    }
    var candByDate = {}; // date -> { at, mins, rows: [] } — 이전 영업일 최종 배치
    archiveCandidates.forEach(function (c) {
      var cb = candByDate[c.date] || (candByDate[c.date] = { at: c.at, mins: c.mins, rows: [] });
      cb.rows.push(c.row);
    });
    Object.keys(candByDate).forEach(function (d) {
      var cb = candByDate[d];
      var dm = archBatches[d] || (archBatches[d] = {});
      dm[cb.at] = { mins: cb.mins, rows: cb.rows }; // 같은 배치가 이미 아카이브에 있으면 중복 대신 최신 원본으로 교체
    });
    var movedIntoArchive = archiveCandidates.length;

    // 6) 아카이브 정리: 기준일별 최종 1개 배치 + 최근 14일 + 최대 3,000행
    var archDates = Object.keys(archBatches).sort();
    var cutoff = realtimeYmdMinusDays_(latestDate, REALTIME_ARCHIVE_KEEP_DAYS - 1);
    var keptArchRows = [];
    var archDatesKept = [];
    var droppedOldDates = [];
    archDates.forEach(function (d) {
      if (cutoff && d < cutoff) { droppedOldDates.push(d); return; }
      var dm = archBatches[d];
      var ats = Object.keys(dm).sort(function (a, b) { return dm[a].mins - dm[b].mins; });
      if (!ats.length) return;
      var lastB = dm[ats[ats.length - 1]];
      for (var k = 0; k < lastB.rows.length; k++) keptArchRows.push(lastB.rows[k]);
      archDatesKept.push(d);
    });
    if (archUnknown.length) keptArchRows = archUnknown.concat(keptArchRows); // 해석 불가 행 보존
    var beforeTrim = keptArchRows.length;
    if (keptArchRows.length > REALTIME_ARCHIVE_MAX_ROWS) {
      keptArchRows = keptArchRows.slice(keptArchRows.length - REALTIME_ARCHIVE_MAX_ROWS);
    }
    var trimmedByRows = beforeTrim - keptArchRows.length;

    var archChanged = createdArch || movedIntoArchive > 0 || droppedOldDates.length > 0 || trimmedByRows > 0 ||
      (archLast - 1) !== keptArchRows.length || archBefore !== keptArchRows.length;
    if (archChanged) {
      if (keptArchRows.length) {
        arch.getRange(2, cDate + 1, keptArchRows.length, 1).setNumberFormat('@');
        arch.getRange(2, 1, keptArchRows.length, header.length).setValues(keptArchRows);
      }
      if (archLast > keptArchRows.length + 1) {
        arch.deleteRows(keptArchRows.length + 2, archLast - (keptArchRows.length + 1));
      }
    }
    var archAfter = arch.getLastRow() > 1 ? arch.getLastRow() - 1 : 0;

    // 7) 실시간_현황 쓰기 — 오늘 최신 2개 배치(+해석 불가 행)만 남기고 꼬리 삭제
    var liveChanged = (lastRow - 1) !== stayCount || beforeLive !== stayCount;
    if (liveChanged) {
      if (stayCount) {
        sh.getRange(2, cDate + 1, stayCount, 1).setNumberFormat('@');
        sh.getRange(2, 1, stayCount, header.length).setValues(stayRows);
      }
      if (lastRow > stayCount + 1) {
        sh.deleteRows(stayCount + 2, lastRow - (stayCount + 1));
      }
    }
    var afterLive = sh.getLastRow() > 1 ? sh.getLastRow() - 1 : 0;

    var liveOk = (afterLive === stayCount);
    var archOk = (archAfter === keptArchRows.length);
    if (liveChanged || archChanged) {
      try { riderCacheBump_(); } catch (eCache) {}
    }
    return {
      ok: liveOk && archOk,
      moved: movedIntoArchive,
      kept: afterLive,
      dates: dates,
      keptDates: [latestDate],
      keptBatchTimes: latestBatchTimes,
      movedDates: movedDates,
      beforeLive: beforeLive, afterLive: afterLive,
      beforeArch: archBefore, afterArch: archAfter,
      deletedToday: deletedToday,
      deletedPrior: deletedPrior,
      archiveKeptDates: archDatesKept,
      archiveDroppedDates: droppedOldDates,
      archiveTrimmedByRows: trimmedByRows,
      latestDate: latestDate,
      keepBatchesPerDay: REALTIME_KEEP_BATCHES_PER_DAY,
      archiveKeepDays: REALTIME_ARCHIVE_KEEP_DAYS,
      archiveMaxRows: REALTIME_ARCHIVE_MAX_ROWS,
      verified: liveOk && archOk
    };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: String(err && err.message ? err.message : err) };
  }
}


/* ================================================================== */
/* v19 신규: PC 자동수집 감시용 — 정산 파일 감지 깃발 + 경량 동기화 상태 API */
/*   - pushSettlementFlags : PC가 새 정산 파일(일/주/세금계산서)을 감지하면 깃발 기록
/*   - clearSettlementFlag : 메인 에이전트가 처리 완료 후 DONE 처리
/*   - getSyncStatus        : PC 생존(마지막 실시간 수집 시각)·깃발만 반환 (개인 기사 데이터 없음)
/*   - 모두 REALTIME_UPLOAD_KEY 인증
/*   - 정산_감지_깃발 탭: 종류 | 최신키 | 파일명 | 감지시각 | 상태 | 처리시각 | 비고
/*     종류: daily(일 정산) / weekly(주 정산) / taxInvoice(전자세금계산서 발행요청서)
/*     상태: NEW(새 파일 감지) / BASELINE(최초 기준선 — 알림 아님) / DONE(처리 완료)
/* ================================================================== */

var SETTLE_FLAG_SHEET = '정산_감지_깃발';
var SETTLE_FLAG_HEADERS = ['종류', '최신키', '파일명', '감지시각', '상태', '처리시각', '비고'];
var SETTLE_FLAG_TYPES = ['daily', 'weekly', 'taxInvoice'];

function settleFlagNow_() {
  return Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss');
}

function settleFlagAuth_(p) {
  var savedKey = '';
  try { savedKey = PropertiesService.getScriptProperties().getProperty(REALTIME_UPLOAD_KEY_PROP) || ''; } catch (e) { savedKey = ''; }
  var given = String((p && p.key) == null ? '' : p.key).trim();
  if (!savedKey || !given || given !== savedKey) return { ok: false, reason: 'UNAUTHORIZED', message: '업로드 키가 올바르지 않습니다.' };
  return null;
}

function settleFlagSheet_(ss) {
  var sh = ss.getSheetByName(SETTLE_FLAG_SHEET);
  if (!sh) {
    sh = ss.insertSheet(SETTLE_FLAG_SHEET);
    sh.getRange(1, 1, 1, SETTLE_FLAG_HEADERS.length).setValues([SETTLE_FLAG_HEADERS]);
    return sh;
  }
  var head = [];
  if (sh.getLastRow() >= 1) {
    head = sh.getRange(1, 1, 1, SETTLE_FLAG_HEADERS.length).getValues()[0].map(function (x) { return String(x == null ? '' : x).trim(); });
  }
  if (head.join('|') !== SETTLE_FLAG_HEADERS.join('|')) {
    // 헤더가 비었거나 어긋나면 1행 헤더만 맞춘다 (기존 데이터 행은 유지)
    sh.getRange(1, 1, 1, SETTLE_FLAG_HEADERS.length).setValues([SETTLE_FLAG_HEADERS]);
  }
  return sh;
}

function settleFlagRows_(sh) {
  var out = [];
  var lastRow = sh.getLastRow();
  if (lastRow < 2) return out;
  var vals = sh.getRange(2, 1, lastRow - 1, SETTLE_FLAG_HEADERS.length).getValues();
  var txt = function (v) {
    if (v instanceof Date) { try { return Utilities.formatDate(v, 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss'); } catch (e) { return String(v); } }
    return String(v == null ? '' : v).trim();
  };
  for (var i = 0; i < vals.length; i++) {
    var r = vals[i];
    var type = String(r[0] == null ? '' : r[0]).trim();
    if (!type) continue;
    out.push({
      rowNum: i + 2,
      type: type,
      latestKey: txt(r[1]),
      fileName: txt(r[2]),
      detectedAt: txt(r[3]),
      status: String(r[4] == null ? '' : r[4]).trim(),
      doneAt: txt(r[5]),
      note: txt(r[6])
    });
  }
  return out;
}

/* PC → 정산 파일 감지 깃발. 최신키가 기존 저장값과 달라졌을 때만 NEW(최초 기준선이면 BASELINE)로 기록 */
function pushSettlementFlags(p) {
  try {
    p = p || {};
    var bad = settleFlagAuth_(p);
    if (bad) return bad;
    var flags = p.flags;
    if (!flags || Object.prototype.toString.call(flags) !== '[object Array]' || !flags.length) {
      return { ok: false, reason: 'NO_FLAGS', message: 'flags 배열이 비어 있습니다.' };
    }
    if (flags.length > 20) return { ok: false, reason: 'TOO_MANY_FLAGS', message: '한 번에 최대 20개까지 보낼 수 있습니다.' };

    var ss = riderOpenSs_();
    var sh = settleFlagSheet_(ss);
    var rows = settleFlagRows_(sh);
    var byType = {};
    rows.forEach(function (r) { if (!byType[r.type]) byType[r.type] = r; });
    var now = settleFlagNow_();
    var topBaseline = p.baseline === true;
    var updated = [];

    for (var i = 0; i < flags.length; i++) {
      var f = flags[i] || {};
      var type = String(f.type == null ? '' : f.type).trim();
      if (SETTLE_FLAG_TYPES.indexOf(type) < 0) continue;
      var latestKey = String(f.latestKey == null ? '' : f.latestKey).trim().slice(0, 200);
      var fileName = String(f.fileName == null ? '' : f.fileName).trim().slice(0, 300);
      var note = String(f.note == null ? '' : f.note).trim().slice(0, 300);
      if (!latestKey) continue;
      var isBaseline = topBaseline || f.baseline === true;
      var prev = byType[type] || null;
      if (prev && prev.latestKey === latestKey) {
        updated.push({ type: type, latestKey: latestKey, status: prev.status, changed: false });
        continue;
      }
      var status = isBaseline ? 'BASELINE' : 'NEW';
      var previousKey = prev ? prev.latestKey : '';
      var rec = [type, latestKey, fileName, now, status, '', note];
      var rowNum = 0;
      if (prev) {
        rowNum = prev.rowNum;
        sh.getRange(rowNum, 1, 1, SETTLE_FLAG_HEADERS.length).setValues([rec]);
      } else {
        rowNum = Math.max(1, sh.getLastRow()) + 1;
        sh.getRange(rowNum, 1, 1, SETTLE_FLAG_HEADERS.length).setValues([rec]);
      }
      byType[type] = { rowNum: rowNum, type: type, latestKey: latestKey, fileName: fileName, detectedAt: now, status: status, doneAt: '', note: note };
      updated.push({ type: type, latestKey: latestKey, status: status, changed: true, previousKey: previousKey });
    }
    return { ok: true, updated: updated, serverTime: now };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: String(err && err.message ? err.message : err) };
  }
}

/* 메인 에이전트가 정산 처리 완료 후 깃발을 DONE 으로 내린다. latestKey 를 주면 그 키일 때만 처리 */
function clearSettlementFlag(p) {
  try {
    p = p || {};
    var bad = settleFlagAuth_(p);
    if (bad) return bad;
    var type = String(p.type == null ? '' : p.type).trim();
    if (SETTLE_FLAG_TYPES.indexOf(type) < 0) {
      return { ok: false, reason: 'BAD_TYPE', message: 'type 은 daily / weekly / taxInvoice 중 하나여야 합니다.' };
    }
    var wantKey = String(p.latestKey == null ? '' : p.latestKey).trim();
    var ss = riderOpenSs_();
    var sh = ss.getSheetByName(SETTLE_FLAG_SHEET);
    if (!sh) return { ok: false, reason: 'NO_FLAG_SHEET', message: '정산_감지_깃발 시트가 없습니다.' };
    var rows = settleFlagRows_(sh);
    var cur = null;
    for (var i = 0; i < rows.length; i++) { if (rows[i].type === type) { cur = rows[i]; break; } }
    if (!cur) return { ok: false, reason: 'NOT_FOUND', message: '해당 종류의 감지 기록이 없습니다.' };
    if (wantKey && wantKey !== cur.latestKey) {
      return { ok: false, reason: 'KEY_MISMATCH', latestKey: cur.latestKey, status: cur.status, message: '최신키가 달라 처리하지 않았습니다.' };
    }
    var now = settleFlagNow_();
    if (cur.status !== 'DONE' || !cur.doneAt) {
      sh.getRange(cur.rowNum, 5, 1, 2).setValues([['DONE', now]]);
    }
    return { ok: true, type: type, latestKey: cur.latestKey, status: 'DONE', clearedAt: now };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: String(err && err.message ? err.message : err) };
  }
}

/* PC 생존 + 정산 깃발만 돌려주는 경량 상태 API (개인 기사 데이터 없음) */
function getSyncStatus(p) {
  try {
    p = p || {};
    var bad = settleFlagAuth_(p);
    if (bad) return bad;
    var ss = riderOpenSs_();
    var serverTime = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss');

    var out = {
      ok: true,
      serverTime: serverTime,
      lastRealtimeDate: '',
      lastRealtimeAt: '',
      lastRealtimeEpochMs: 0,
      lastOnline: 0,
      lastDelivering: 0,
      lastWaiting: 0,
      lastRiders: 0,
      lastDoneRaw: 0,
      lastDashboardAt: '',
      lastDashboardSavedAt: '',
      flags: []
    };

    // 1) 실시간_현황 최신 배치 (기준일 + 수집시각 최대)
    var t = riderTable_(ss, RIDER_APP_SHEETS.REALTIME);
    if (t.rows.length) {
      var cUid = t.idx['USER_ID'] !== undefined ? t.idx['USER_ID'] : (t.idx['사용자'] !== undefined ? t.idx['사용자'] : t.idx['기사']);
      var cDate = t.idx['기준일'] !== undefined ? t.idx['기준일'] : (t.idx['영업일'] !== undefined ? t.idx['영업일'] : t.idx['날짜']);
      var cAt = t.idx['수집시각'] !== undefined ? t.idx['수집시각'] : (t.idx['수집시간'] !== undefined ? t.idx['수집시간'] : t.idx['시각']);
      var cDoneRaw = t.idx['완료_원본'] !== undefined ? t.idx['완료_원본'] : t.idx['완료원본'];
      var cNote = t.idx['비고'] !== undefined ? t.idx['비고'] : t.idx['NOTE'];
      var isBlank = function (row) {
        for (var b = 0; b < row.length; b++) { if (String(row[b] == null ? '' : row[b]).trim() !== '') return false; }
        return true;
      };
      var best = null;
      for (var i = 0; i < t.rows.length; i++) {
        var r = t.rows[i];
        if (!r || isBlank(r)) continue;
        var d = riderNormDate_(r[cDate]);
        if (!d) continue;
        var atText = riderTimeText_(r[cAt]);
        if (!/^\d{2}:\d{2}$/.test(atText)) continue;
        var mins = riderTimeMinutes_(r[cAt]);
        if (mins === null) continue;
        if (!best || d > best.date || (d === best.date && mins > best.mins)) {
          best = { date: d, at: atText, mins: mins };
        }
      }
      if (best) {
        out.lastRealtimeDate = best.date;
        out.lastRealtimeAt = best.at;
        var dayMs = Date.UTC(Number(best.date.slice(0, 4)), Number(best.date.slice(5, 7)) - 1, Number(best.date.slice(8, 10)), Number(best.at.slice(0, 2)), Number(best.at.slice(3, 5))) - 9 * 3600 * 1000;
        if (best.mins >= 1440) dayMs += 86400000; // 00:00~05:59 배치는 영업일 다음 날 새벽 시각
        out.lastRealtimeEpochMs = dayMs;
        var doneRawSum = 0;
        for (var j = 0; j < t.rows.length; j++) {
          var r2 = t.rows[j];
          if (!r2 || isBlank(r2)) continue;
          var uid = String(r2[cUid] == null ? '' : r2[cUid]).trim();
          if (!uid || uid.indexOf('전체') === 0) continue;
          if (riderNormDate_(r2[cDate]) !== best.date) continue;
          if (riderTimeText_(r2[cAt]) !== best.at) continue;
          out.lastRiders += 1;
          if (cDoneRaw !== undefined) doneRawSum += riderNum_(r2[cDoneRaw]);
          var st = riderPushStateFromNote_(cNote !== undefined ? r2[cNote] : '');
          if (st === 'delivering') { out.lastDelivering += 1; out.lastOnline += 1; }
          else if (st === 'waiting') { out.lastWaiting += 1; out.lastOnline += 1; }
          else if (st === 'online') { out.lastOnline += 1; }
        }
        out.lastDoneRaw = Math.round(doneRawSum * 10) / 10;
      }
    }

    // 2) 지사_대시보드 스냅샷 시각
    var dt = riderTable_(ss, '지사_대시보드');
    if (dt.rows.length) {
      var cK = dt.idx['KEY'], cV = dt.idx['VALUE'], cU = dt.idx['UPDATED_AT'];
      if (cK !== undefined && cV !== undefined) {
        for (var k = 0; k < dt.rows.length; k++) {
          if (String(dt.rows[k][cK] == null ? '' : dt.rows[k][cK]).trim() !== 'snapshot') continue;
          var savedAt = cU !== undefined ? dt.rows[k][cU] : '';
          var savedText = savedAt instanceof Date ? Utilities.formatDate(savedAt, 'Asia/Seoul', 'yyyy-MM-dd HH:mm') : String(savedAt == null ? '' : savedAt).trim();
          var snap = null;
          try { snap = JSON.parse(String(dt.rows[k][cV] == null ? '' : dt.rows[k][cV])); } catch (eSnap) { snap = null; }
          if (snap && snap.date && snap.updatedAt) out.lastDashboardAt = String(snap.date) + ' ' + String(snap.updatedAt);
          else out.lastDashboardAt = savedText;
          out.lastDashboardSavedAt = savedText;
          break;
        }
      }
    }

    // 3) 정산 파일 감지 깃발
    var fsh = ss.getSheetByName(SETTLE_FLAG_SHEET);
    if (fsh) {
      var frows = settleFlagRows_(fsh);
      out.flags = frows.map(function (f) {
        return { type: f.type, latestKey: f.latestKey, fileName: f.fileName, detectedAt: f.detectedAt, status: f.status, doneAt: f.doneAt, note: f.note };
      });
    }
    return out;
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: String(err && err.message ? err.message : err) };
  }
}
