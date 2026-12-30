/**
 * 팀어택 정산 관리자용 (관리자·슈퍼관리자 전용 PWA) 백엔드 — Google Apps Script
 * - 기존 기사용 RiderWebApp.gs(lookupRider / getRiderHome / ... ) 동작은 그대로 유지
 * - RiderWebApp.gs 의 doPost(e) 에서 admin* 액션만 adminApiDispatch_ 로 분기
 * - 모든 admin* 액션은 요청마다 adminId + adminPin 을 ADMINS 시트에서 서버 검증한다
 * - 시트 컬럼: ADMINS(USER_ID, NAME, ROLE, PIN_HASH, IS_ACTIVE, NOTE)
 *             USERS(USER_ID, NAME, ROLE, PIN_HASH, IS_BLOCKED, FAIL_COUNT, IS_LOCKED, UPDATED_AT)
 *             연락처(USER_ID, NAME, PHONE, UPDATED_AT) — 관리자 API 전용 (기사용 API 비노출)
 *             관리자_즐겨찾기(ADMIN_ID, USER_ID, CREATED_AT)
 *             출퇴근_기록(USER_ID, 날짜, 첫배정, 마지막완료, 완료건수)
 *
 * v12 (관리자용 v2): adminGetDashboard / adminToggleFavorite / adminSearchCommute / pushCommuteBatch
 * v13 (관리자용 v3): 지사_대시보드 스냅샷(pushDashboardSnapshot) · 실시간 비고 DELIVERING/WAITING/OFF ·
 *                     연락처(오늘자 송파중앙 명단) 기준 명단 고정 · 취소율 TOP 5 2x2(금일/이번 주 x 비율/건수) ·
 *                     즐겨찾기 최근 출퇴근 요약(commuteLatest)
 * v14 (관리자용 v4): pushDeductionNotice(차감 알림 발송 API) · archiveRealtimeRows(실시간_현황 아카이브 수동 실행) ·
 *                     서버 캐시(CacheService 90초, 쓰기 시 버전 무효화) — adminGetDashboard/adminListRiders/adminLogin
 * v15 (관리자용 v5): 자정 이후(00:00~05:59) 실시간 정렬 버그 수정 — adminRealtimeIndex_ 의 최신 스냅샷·기사별 최신 행 선택이
 *                     공유 헬퍼 riderTimeMinutes_(쿠팡 영업일 기준 분 키, 00:00~05:59 = +1440분)를 쓰도록 RiderWebApp v17 과 함께 배포
 * v16 (관리자용 v6): 실시간_현황 롤링 정리 — RiderWebApp v18 의 archiveOldRealtimeRows(최신 2개 배치 유지, 이전 영업일 최종 1개
 *                     배치 아카이브, 아카이브 최근 14일·3,000행)를 수동 archiveRealtimeRows 액션에서도 그대로 호출
 * v17 (관리자용 v7): adminGetDashboard '이번 주 TOP 5' 를 주간_실적(일정산 확정)만이 아니라
 *                     일정산_완료 확정일 + 오늘 실시간_현황 추정치 합산으로 계산 (기사 앱 riderRealtime_.week 와 같은 규칙).
 *                     weekTop5Note ('일정산 확정 N일 + 오늘 실시간 추정')·weekPeriod 도 합산 기간으로 내려준다.
 * v18 (관리자용 v8): 실시간_아카이브 보완 — 일정산_완료가 아직 없는 과거 영업일(예: 2026-12-27)은 실시간_현황에
 *                     없더라도 실시간_아카이브(날짜별 최종 1개 배치)의 기사별 최종 추정치로 이번 주 TOP 5 합산을 보완.
 *                     우선순위: 일정산 확정 > 실시간_현황 > 실시간_아카이브 > 없음. (RiderWebApp v21 과 동일)
 * v19 (관리자용 v9): 서버 캐시 TTL 90초 → 20초 — PC 상시수집이 1분 간격으로 올라와 관리자 화면 자동 새로고침(v13)과
 *                     맞춰 최신 데이터를 20초 안에 보여준다. (adminLogin 요약 / adminListRiders / adminGetDashboard)
 * v20 (관리자용 v15): 기사관리 탭 — 기사_활성상태(ACTIVE ON/OFF) · 벤더_명령큐(PC coupang_sync.py 가 실행) · 기사_접속로그.
 *                     adminListRidersMgmt / adminCreateVendorCommand(TOGGLE_ACTIVE·ADD_RIDER, 중복 PENDING 차단) /
 *                     adminGetRiderAccessLogs(기사별 최근 20건).
 * v22 (관리자용 v17): Supabase 미러 훅 — adminCreateVendorCommand(벤더_명령큐), pushDashboardSnapshot(지사_대시보드). try/catch 격리.
 * v23 (관리자용 v19): 3단계 권한 — SUPER_ADMIN > BRANCH_ADMIN(지점관리자) > ADMIN.
 *                     adminAuth_/adminLookup/adminSetInitialPin/adminAddAdmin 이 BRANCH_ADMIN 을 허용,
 *                     adminSetAdminRole(SUPER_ADMIN 전용 · ADMIN↔BRANCH_ADMIN 변경 · Supabase admins 미러 즉시 반영) 추가.
 * v21 (관리자용 v16): 상단 날씨 바 — getWeather 를 ADMIN_API_ACTIONS 에도 허용(공개 날씨 정보, 인증 불필요).
 *                     실제 조회·캐시(15분)는 RiderWebApp.gs v26 의 getWeather 가 처리한다.
 */

var ADMIN_SS_ID = '1-nDfd_UjeMnsxY4AZ-qZPgKWJjdFdefUU5aa6q7qt2E';

var ADMIN_SHEETS = {
  ADMINS: 'ADMINS',
  USERS: 'USERS',
  SUMMARY: 'SUMMARY',
  WEEKLY_STATS: '주간_실적',
  WEEKLY_RANKING: '주간_랭킹',
  DAILY_DEDUCT: '일정산_차감',
  REALTIME: '실시간_현황',
  CONTACTS: '연락처',
  FAVORITES: '관리자_즐겨찾기',
  COMMUTE: '출퇴근_기록',
  DASHBOARD: '지사_대시보드',
  DAILY_DONE: '일정산_완료'
};

var ADMIN_CONTACT_HEADERS = ['USER_ID', 'NAME', 'PHONE', 'UPDATED_AT'];
var ADMIN_FAV_HEADERS = ['ADMIN_ID', 'USER_ID', 'CREATED_AT'];
var ADMIN_COMMUTE_HEADERS = ['USER_ID', '날짜', '첫배정', '마지막완료', '완료건수'];
var ADMIN_DASHBOARD_HEADERS = ['KEY', 'VALUE', 'UPDATED_AT'];
var ADMIN_REALTIME_ARCHIVE_SHEET = '실시간_아카이브';
var ADMIN_CACHE_TTL_SEC = 20; // v19: 관리자 데이터 서버 캐시 20초 (RiderWebApp v22 riderCachePut_ 선택 인자)

var ADMIN_API_ACTIONS = [
  'adminLookup', 'adminSetInitialPin', 'adminLogin',
  'adminListRiders', 'adminGetRiderDetail',
  'adminResetRiderPin', 'adminToggleRiderLock',
  'adminListAdmins', 'adminAddAdmin', 'adminToggleAdminActive', 'adminResetAdminPin', 'adminSetAdminRole',
  'adminGetDashboard', 'adminToggleFavorite', 'adminSearchCommute', 'pushCommuteBatch',
  'pushDashboardSnapshot',
  'pushDeductionNotice', 'archiveRealtimeRows',
  'adminListRidersMgmt', 'adminCreateVendorCommand', 'adminGetRiderAccessLogs',
  'getWeather'
];

function adminApiDispatch_(action, p) {
  p = p || {};
  if (action === 'adminLookup') return adminLookup(p.adminId);
  if (action === 'adminSetInitialPin') return adminSetInitialPin(p.adminId, p.pin, p.pinConfirm);
  if (action === 'adminLogin') return adminLogin(p.adminId, p.pin);
  if (action === 'adminListRiders') return adminListRiders(p.adminId, p.pin);
  if (action === 'adminGetRiderDetail') return adminGetRiderDetail(p.adminId, p.pin, p.riderId);
  if (action === 'adminResetRiderPin') return adminResetRiderPin(p.adminId, p.pin, p.riderId);
  if (action === 'adminToggleRiderLock') return adminToggleRiderLock(p.adminId, p.pin, p.riderId);
  if (action === 'adminListAdmins') return adminListAdmins(p.adminId, p.pin);
  if (action === 'adminAddAdmin') return adminAddAdmin(p.adminId, p.pin, p.newAdmin || p);
  if (action === 'adminToggleAdminActive') return adminToggleAdminActive(p.adminId, p.pin, p.targetId);
  if (action === 'adminResetAdminPin') return adminResetAdminPin(p.adminId, p.pin, p.targetId);
  if (action === 'adminSetAdminRole') return adminSetAdminRole(p.adminId, p.pin, p.targetId, p.role);
  if (action === 'adminGetDashboard') return adminGetDashboard(p.adminId, p.pin);
  if (action === 'adminToggleFavorite') return adminToggleFavorite(p.adminId, p.pin, p.userId);
  if (action === 'adminSearchCommute') return adminSearchCommute(p.adminId, p.pin, p.query);
  if (action === 'pushCommuteBatch') return pushCommuteBatch(p);
  if (action === 'pushDashboardSnapshot') return pushDashboardSnapshot(p);
  if (action === 'pushDeductionNotice') return pushDeductionNotice(p);
  if (action === 'archiveRealtimeRows') return pushArchiveRealtimeRows_(p);
  if (action === 'adminListRidersMgmt') return adminListRidersMgmt(p.adminId, p.pin);
  if (action === 'adminCreateVendorCommand') return adminCreateVendorCommand(p.adminId, p.pin, p);
  if (action === 'adminGetRiderAccessLogs') return adminGetRiderAccessLogs(p.adminId, p.pin, p.riderId);
  if (action === 'getWeather') return getWeather(p);
  return { ok: false, reason: 'UNKNOWN_ACTION', message: '알 수 없는 요청입니다.' };
}

/* ------------------------------------------------------------------ */
/* 공통                                                                */
/* ------------------------------------------------------------------ */

function adminSs_() {
  return SpreadsheetApp.openById(ADMIN_SS_ID);
}

function adminPublic_(auth) {
  return { userId: auth.adminId, name: auth.name, role: auth.role };
}

function adminUrl_(v) {
  var s = String(v == null ? '' : v).trim();
  return /^https?:\/\//i.test(s) ? s : '';
}

function adminNowText_() {
  return Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm');
}

function adminAdminsTable_(ss) {
  return riderTable_(ss, ADMIN_SHEETS.ADMINS);
}

function adminFindRow_(t, uid) {
  var cId = t.idx['USER_ID'];
  if (cId === undefined) return -1;
  for (var i = 0; i < t.rows.length; i++) {
    if (String(t.rows[i][cId] == null ? '' : t.rows[i][cId]).trim() === uid) return i;
  }
  return -1;
}

/* ------------------------------------------------------------------ */
/* 연락처 · 즐겨찾기 · 온라인 판정 도우미 (관리자 API 전용)                */
/* ------------------------------------------------------------------ */

/* 실시간_현황 비고(note) 상태 판정 (v13)
   - DELIVERING(배달중) / WAITING(대기중) / OFF(오프라인) 우선 지원
   - 기존 ON(온라인) 행도 '운행중'으로 호환: ON → online */
function adminStateFromNote_(note) {
  var s = String(note == null ? '' : note).trim().toUpperCase();
  if (!s) return '';
  if (s.indexOf('DELIVERING') >= 0) return 'delivering';
  if (s.indexOf('WAITING') >= 0) return 'waiting';
  if (/(^|[^A-Z])OFF([^A-Z]|$)/.test(s)) return 'offline';
  if (/(^|[^A-Z])ON([^A-Z]|$)/.test(s)) return 'online';
  return '';
}

/* 온라인 여부: DELIVERING·WAITING·ON → true, OFF → false, 없음 → null */
function adminOnlineFromNote_(note) {
  var st = adminStateFromNote_(note);
  if (st === 'delivering' || st === 'waiting' || st === 'online') return true;
  if (st === 'offline') return false;
  return null;
}

/* 연락처 탭: USER_ID → { name, phone } (getAdmin* API 에서만 사용, 기사용 API 비노출) */
function adminContactsMap_(ss) {
  var t = riderTable_(ss, ADMIN_SHEETS.CONTACTS);
  var map = {};
  t.rows.forEach(function (r) {
    var uid = String(riderCell_(t, r, 'USER_ID')).trim();
    if (!uid) return;
    map[uid] = {
      name: String(riderCell_(t, r, 'NAME')).trim(),
      phone: String(riderCell_(t, r, 'PHONE')).trim()
    };
  });
  return map;
}

/* 관리자_즐겨찾기 탭: 해당 관리자의 USER_ID 집합 */
function adminFavoritesMap_(ss, adminId) {
  var t = riderTable_(ss, ADMIN_SHEETS.FAVORITES);
  var map = {};
  var aid = String(adminId == null ? '' : adminId).trim();
  t.rows.forEach(function (r) {
    if (String(riderCell_(t, r, 'ADMIN_ID')).trim() !== aid) return;
    var uid = String(riderCell_(t, r, 'USER_ID')).trim();
    if (uid) map[uid] = true;
  });
  return map;
}

/* USER_ID(이름+뒷4자리)에서 이름 부분만 뽑기 */
function adminNameFromUid_(uid) {
  var m = String(uid == null ? '' : uid).match(/^(.*?)(\d{4})$/);
  return m ? m[1] : String(uid == null ? '' : uid);
}

/* 탭이 비어 있으면 헤더를 보장한다 */
function adminEnsureHeader_(ss, sheetName, headers) {
  var sh = ss.getSheetByName(sheetName);
  if (!sh) {
    sh = ss.insertSheet(sheetName);
    sh.getRange(1, 1, 1, headers.length).setValues([headers]);
    return sh;
  }
  if (sh.getLastRow() < 1 || sh.getLastColumn() < 1) {
    sh.getRange(1, 1, 1, headers.length).setValues([headers]);
  }
  return sh;
}

/* ------------------------------------------------------------------ */
/* 관리자 인증 (요청마다 ADMINS 시트에서 검증)                            */
/* ------------------------------------------------------------------ */

/* v23 (관리자용 v19): 3단계 권한 — SUPER_ADMIN > BRANCH_ADMIN(지점관리자) > ADMIN */
function adminRoleAllowed_(role) {
  var r = String(role == null ? '' : role).trim().toUpperCase();
  return r === 'ADMIN' || r === 'BRANCH_ADMIN' || r === 'SUPER_ADMIN';
}

function adminAuth_(adminId, pin) {
  var aid = String(adminId == null ? '' : adminId).trim();
  var pinStr = String(pin == null ? '' : pin).trim();
  if (!aid) return { ok: false, reason: 'NO_ID', message: '아이디를 입력해 주세요.' };

  var ss = adminSs_();
  var t = adminAdminsTable_(ss);
  var cId = t.idx['USER_ID'];
  var cName = t.idx['NAME'];
  var cRole = t.idx['ROLE'];
  var cPin = t.idx['PIN_HASH'];
  var cActive = t.idx['IS_ACTIVE'];
  if (cId === undefined || cPin === undefined) {
    return { ok: false, reason: 'SHEET_ERROR', message: '관리자 정보를 확인할 수 없습니다.' };
  }

  var rowIndex = adminFindRow_(t, aid);
  if (rowIndex < 0) {
    return { ok: false, reason: 'NOT_FOUND', message: '등록된 관리자 아이디가 없습니다. 아이디를 다시 확인해 주세요.' };
  }
  var row = t.rows[rowIndex];
  var role = cRole !== undefined ? String(row[cRole] == null ? '' : row[cRole]).trim().toUpperCase() : '';
  if (!adminRoleAllowed_(role)) {
    return { ok: false, reason: 'FORBIDDEN', message: '관리자 권한이 없는 계정입니다.' };
  }
  if (cActive !== undefined && !riderIsTrue_(row[cActive])) {
    return { ok: false, reason: 'BLOCKED', message: '차단된 관리자 계정입니다. 최고관리자에게 문의해 주세요.' };
  }
  var savedPin = String(row[cPin] == null ? '' : row[cPin]).trim();
  if (savedPin === '') {
    return { ok: false, reason: 'NEED_INIT', needsInit: true, message: '초기 PIN 설정이 필요합니다.' };
  }
  if (!pinStr) return { ok: false, reason: 'NO_PIN', message: 'PIN을 입력해 주세요.' };
  if (savedPin !== pinStr && savedPin !== adminHashPw_(pinStr)) return { ok: false, reason: 'WRONG_PIN', message: 'PIN이 일치하지 않습니다. 다시 확인해 주세요.' };

  var name = cName !== undefined ? String(row[cName] == null ? '' : row[cName]).trim() : '';
  return { ok: true, adminId: aid, role: role, name: name || aid, rowIndex: rowIndex };
}

/* 관리자 비밀번호: 영문·숫자·특수문자 4~20자, 공백 불가 (기사용 4자리 숫자 PIN 과 별개) */
function adminValidPw_(pw) {
  return /^[\x21-\x7E]{4,20}$/.test(String(pw == null ? '' : pw));
}

/* 관리자 비밀번호 저장용 SHA-256 해시 (소문자 hex 64자) */
function adminHashPw_(pw) {
  var raw = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(pw == null ? '' : pw), Utilities.Charset.UTF_8);
  var hex = '';
  for (var i = 0; i < raw.length; i++) {
    var b = (raw[i] + 256) % 256;
    hex += ('0' + b.toString(16)).slice(-2);
  }
  return hex;
}

function adminRequireSuper_(auth) {
  if (auth.role !== 'SUPER_ADMIN') {
    return { ok: false, reason: 'FORBIDDEN', message: '최고관리자(SUPER_ADMIN)만 사용할 수 있는 기능입니다.' };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* 로그인 전 아이디 확인 + 초기 PIN 설정                                 */
/* ------------------------------------------------------------------ */

function adminLookup(adminId) {
  try {
    var aid = String(adminId == null ? '' : adminId).trim();
    if (!aid) return { ok: false, reason: 'NO_ID', message: '아이디를 입력해 주세요.' };

    var ss = adminSs_();
    var t = adminAdminsTable_(ss);
    var cId = t.idx['USER_ID'];
    var cName = t.idx['NAME'];
    var cRole = t.idx['ROLE'];
    var cPin = t.idx['PIN_HASH'];
    var cActive = t.idx['IS_ACTIVE'];
    if (cId === undefined || cPin === undefined) {
      return { ok: false, reason: 'SHEET_ERROR', message: '관리자 정보를 확인할 수 없습니다.' };
    }
    var rowIndex = adminFindRow_(t, aid);
    if (rowIndex < 0) {
      return { ok: false, reason: 'NOT_FOUND', message: '등록된 관리자 아이디가 없습니다. 아이디를 다시 확인해 주세요.' };
    }
    var row = t.rows[rowIndex];
    var role = cRole !== undefined ? String(row[cRole] == null ? '' : row[cRole]).trim().toUpperCase() : '';
    if (!adminRoleAllowed_(role)) {
      return { ok: false, reason: 'FORBIDDEN', message: '관리자 권한이 없는 계정입니다.' };
    }
    if (cActive !== undefined && !riderIsTrue_(row[cActive])) {
      return { ok: false, reason: 'BLOCKED', message: '차단된 관리자 계정입니다. 최고관리자에게 문의해 주세요.' };
    }
    var savedPin = String(row[cPin] == null ? '' : row[cPin]).trim();
    return {
      ok: true,
      adminId: aid,
      name: cName !== undefined ? String(row[cName] == null ? '' : row[cName]).trim() : '',
      role: role,
      needsInit: savedPin === ''
    };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: '확인 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

function adminSetInitialPin(adminId, pin, pinConfirm) {
  try {
    var aid = String(adminId == null ? '' : adminId).trim();
    var p = String(pin == null ? '' : pin).trim();
    var pc = String(pinConfirm == null ? '' : pinConfirm).trim();
    if (!aid) return { ok: false, reason: 'NO_ID', message: '아이디를 입력해 주세요.' };
    if (!adminValidPw_(p)) return { ok: false, reason: 'INVALID_PIN', message: '비밀번호는 영문·숫자·특수문자 4~20자로 입력해 주세요. (공백 불가)' };
    if (p !== pc) return { ok: false, reason: 'PIN_MISMATCH', message: '비밀번호 확인이 일치하지 않습니다.' };

    var ss = adminSs_();
    var sh = ss.getSheetByName(ADMIN_SHEETS.ADMINS);
    if (!sh) return { ok: false, reason: 'SHEET_ERROR', message: '관리자 정보를 확인할 수 없습니다.' };
    var t = adminAdminsTable_(ss);
    var rowIndex = adminFindRow_(t, aid);
    if (rowIndex < 0) return { ok: false, reason: 'NOT_FOUND', message: '등록된 관리자 아이디가 없습니다.' };
    var row = t.rows[rowIndex];
    var cRole = t.idx['ROLE'];
    var cPin = t.idx['PIN_HASH'];
    var cActive = t.idx['IS_ACTIVE'];
    var role = cRole !== undefined ? String(row[cRole] == null ? '' : row[cRole]).trim().toUpperCase() : '';
    if (!adminRoleAllowed_(role)) {
      return { ok: false, reason: 'FORBIDDEN', message: '관리자 권한이 없는 계정입니다.' };
    }
    if (cActive !== undefined && !riderIsTrue_(row[cActive])) {
      return { ok: false, reason: 'BLOCKED', message: '차단된 관리자 계정입니다. 최고관리자에게 문의해 주세요.' };
    }
    var savedPin = String(row[cPin] == null ? '' : row[cPin]).trim();
    if (savedPin !== '') {
      return { ok: false, reason: 'ALREADY_SET', message: '이미 PIN이 설정되어 있습니다. PIN을 잊으셨다면 최고관리자에게 문의해 주세요.' };
    }

    var rowNum = rowIndex + 2; // 헤더 1행
    sh.getRange(rowNum, cPin + 1).setNumberFormat('@').setValue(adminHashPw_(p));
    try { riderCacheBump_(); } catch (eCache) {}
    return { ok: true, adminId: aid };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: 'PIN 설정 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

/* ------------------------------------------------------------------ */
/* 지사 요약 + 실시간_현황 색인                                          */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* v18: 실시간_아카이브 → 날짜별·기사별 최종 배치 추정치                    */
/*   - 기준일별 최신 수집시각(영업일 분 키) 배치 1개만 사용               */
/*   - 합계 행(전체*) 제외, 컬럼 매핑은 실시간_현황과 동일한 별칭 허용       */
/*   - 반환: { byDay: { date: { uid: { done, cancel } } }, dates: {} }    */
/* ------------------------------------------------------------------ */
function adminArchiveRtByDay_(ss) {
  var out = { byDay: {}, dates: {} };
  var t;
  try { t = riderTable_(ss, ADMIN_REALTIME_ARCHIVE_SHEET); } catch (e) { return out; }
  if (!t || !t.rows || !t.rows.length) return out;
  var pick = function (names) {
    for (var i = 0; i < names.length; i++) {
      if (t.idx[names[i]] !== undefined) return t.idx[names[i]];
    }
    return undefined;
  };
  var cUid = pick(['USER_ID', '사용자', '기사']);
  var cDate = pick(['기준일', '영업일', '날짜', 'DATE']);
  var cAt = pick(['수집시각', '수집시간', '시각', '업데이트시각', 'UPDATED_AT']);
  var cDone = pick(['완료_추정', '완료추정', '예상완료', '완료건수', '완료', 'COMPLETED']);
  var cCancel = pick(['취소_추정', '취소추정', '보정취소', '예상취소', '취소건수', '취소', 'CANCELLED']);
  var cDoneRaw = pick(['완료_원본', '완료원본']);
  var cCancelRaw = pick(['취소_원본', '취소원본', '거절무시_원본']);
  if (cUid === undefined || cDate === undefined || cAt === undefined) return out;

  var cell = function (row, ci) { return ci === undefined ? '' : row[ci]; };
  var isBlankRow = function (row) {
    for (var i = 0; i < row.length; i++) {
      if (String(row[i] == null ? '' : row[i]).trim() !== '') return false;
    }
    return true;
  };
  var doneVal = function (row) {
    if (cDone !== undefined) return Math.round(riderNum_(cell(row, cDone)));
    if (cDoneRaw !== undefined) return Math.round(riderNum_(cell(row, cDoneRaw)));
    return 0;
  };
  var cancelVal = function (row) {
    if (cCancel !== undefined) return Math.round(riderNum_(cell(row, cCancel)));
    if (cCancelRaw !== undefined) return Math.round(riderNum_(cell(row, cCancelRaw)));
    return 0;
  };

  var latestMins = {};
  var parsed = [];
  for (var i = 0; i < t.rows.length; i++) {
    var r = t.rows[i];
    if (isBlankRow(r)) continue;
    var uid = String(cell(r, cUid) == null ? '' : cell(r, cUid)).trim();
    if (!uid || uid.indexOf('전체') === 0) continue; // 합계 행 제외
    var date = riderNormDate_(cell(r, cDate));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    var mins = riderTimeMinutes_(cell(r, cAt));
    if (mins === null) continue;
    if (latestMins[date] === undefined || mins > latestMins[date]) latestMins[date] = mins;
    parsed.push({ row: r, uid: uid, date: date, mins: mins });
  }
  for (var j = 0; j < parsed.length; j++) {
    var p = parsed[j];
    if (p.mins !== latestMins[p.date]) continue; // 날짜별 최신 배치 1개만
    if (!out.byDay[p.date]) out.byDay[p.date] = {};
    out.byDay[p.date][p.uid] = { done: doneVal(p.row), cancel: cancelVal(p.row) };
    out.dates[p.date] = true;
  }
  return out;
}

function adminRealtimeIndex_(ss) {
  var t = riderTable_(ss, ADMIN_SHEETS.REALTIME);
  var pick = function (names) {
    for (var i = 0; i < names.length; i++) {
      if (t.idx[names[i]] !== undefined) return t.idx[names[i]];
    }
    return undefined;
  };
  var cUid = pick(['USER_ID', '사용자', '기사']);
  var cDate = pick(['기준일', '영업일', '날짜', 'DATE']);
  var cAt = pick(['수집시각', '수집시간', '시각', '업데이트시각', 'UPDATED_AT']);
  var cDone = pick(['완료_추정', '완료추정', '예상완료', '완료건수', '완료', 'COMPLETED']);
  var cCancel = pick(['취소_추정', '취소추정', '보정취소', '예상취소', '취소건수', '취소', 'CANCELLED']);
  var cDoneRaw = pick(['완료_원본', '완료원본']);
  var cCancelRaw = pick(['취소_원본', '취소원본', '거절무시_원본']);
  var cNote = pick(['비고', 'NOTE', '온라인', '상태']);

  var empty = {
    baseDate: '', weekStart: '', weekEnd: '', updatedAt: '', byUser: {},
    today: { date: '', driving: 0, completed: 0, cancelled: 0 }
  };
  if (!t.rows.length) return empty;

  var cell = function (row, ci) { return ci === undefined ? '' : row[ci]; };
  var isBlankRow = function (row) {
    for (var i = 0; i < row.length; i++) {
      if (String(row[i] == null ? '' : row[i]).trim() !== '') return false;
    }
    return true;
  };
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

  var rows = [];
  for (var i = 0; i < t.rows.length; i++) {
    var r = t.rows[i];
    if (isBlankRow(r)) continue;
    var uid = String(cell(r, cUid) == null ? '' : cell(r, cUid)).trim();
    if (!uid || uid.indexOf('전체') === 0) continue; // 합계 행 제외
    var at0 = cell(r, cAt);
    rows.push({
      row: r, idx: i, uid: uid,
      date: riderNormDate_(cell(r, cDate)),
      mins: riderTimeMinutes_(at0),
      atText: riderTimeText_(at0)
    });
  }
  if (!rows.length) return empty;

  // v15: a.mins / b.mins 는 riderTimeMinutes_ 의 쿠팡 영업일 기준 분 키(00:00~05:59 = +1440)
  var later = function (a, b) {
    if (a.date !== b.date) return a.date > b.date;
    var am = a.mins === null ? -1 : a.mins;
    var bm = b.mins === null ? -1 : b.mins;
    if (am !== bm) return am > bm;
    return a.idx > b.idx;
  };

  var overallLatest = rows[0];
  for (var j = 1; j < rows.length; j++) {
    if (later(rows[j], overallLatest)) overallLatest = rows[j];
  }
  var baseDate = overallLatest.date || '';

  var weekStart = '', weekEnd = '';
  if (/^\d{4}-\d{2}-\d{2}$/.test(baseDate)) {
    var lp = baseDate.split('-').map(Number);
    var ldt = new Date(Date.UTC(lp[0], lp[1] - 1, lp[2]));
    var dsw = (ldt.getUTCDay() - 3 + 7) % 7; // 수~화
    var wsDt = new Date(ldt.getTime() - dsw * 86400000);
    var weDt = new Date(wsDt.getTime() + 6 * 86400000);
    var fmtU = function (d) {
      return d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2) + '-' + ('0' + d.getUTCDate()).slice(-2);
    };
    weekStart = fmtU(wsDt);
    weekEnd = fmtU(weDt);
  }

  // 같은 기사·같은 날짜의 최신 수집 행 하나만 남긴다
  var latestByUserDay = {};
  rows.forEach(function (it) {
    if (!it.date) return;
    var k = it.uid + '|' + it.date;
    if (!latestByUserDay[k] || later(it, latestByUserDay[k])) latestByUserDay[k] = it;
  });

  var byUser = {};
  var today = { date: baseDate, driving: 0, completed: 0, cancelled: 0, delivering: 0, waiting: 0, offline: 0, online: 0 };
  Object.keys(latestByUserDay).forEach(function (k) {
    var it = latestByUserDay[k];
    var u = byUser[it.uid];
    if (!u) u = byUser[it.uid] = { today: null, week: { done: 0, cancel: 0, days: 0, period: '' }, byDay: {} };
    if (it.date === baseDate) {
      var stT = adminStateFromNote_(cell(it.row, cNote));
      u.today = { done: doneVal(it.row), cancel: cancelVal(it.row), at: it.atText, online: adminOnlineFromNote_(cell(it.row, cNote)), state: stT };
      if (stT === 'delivering') today.delivering += 1;
      else if (stT === 'waiting') today.waiting += 1;
      else if (stT === 'offline') today.offline += 1;
      if (stT === 'delivering' || stT === 'waiting' || stT === 'online') { today.online += 1; today.driving += 1; }
      today.completed += u.today.done;
      today.cancelled += u.today.cancel;
    }
    if (weekStart && it.date >= weekStart && it.date <= weekEnd) {
      u.week.done += doneVal(it.row);
      u.week.cancel += cancelVal(it.row);
      u.week.days += 1;
      // v18: adminWeekCombined_ 가 날짜별 실시간_현황(라이브) 값을 쓸 수 있게 보관
      u.byDay[it.date] = { done: doneVal(it.row), cancel: cancelVal(it.row) };
      if (!u.week.firstDate || it.date < u.week.firstDate) u.week.firstDate = it.date;
      if (!u.week.lastDate || it.date > u.week.lastDate) u.week.lastDate = it.date;
    }
  });
  Object.keys(byUser).forEach(function (k) {
    var w = byUser[k].week;
    if (w.days > 0) w.period = riderFmtPeriod_(w.firstDate, w.lastDate);
    delete w.firstDate;
    delete w.lastDate;
  });

  return {
    baseDate: baseDate, weekStart: weekStart, weekEnd: weekEnd,
    updatedAt: overallLatest.atText || '', byUser: byUser, today: today
  };
}

function adminDistrictSummary_(ss, rtIdx) {
  var usersT = riderTable_(ss, ADMIN_SHEETS.USERS);
  var contacts = adminContactsMap_(ss);
  var userByUid = {};
  usersT.rows.forEach(function (r) {
    var uid = String(riderCell_(usersT, r, 'USER_ID')).trim();
    if (!uid) return;
    var role = String(riderCell_(usersT, r, 'ROLE')).trim().toUpperCase();
    if (role.indexOf('ADMIN') >= 0) return; // 관리자 계정은 기사 수에서 제외
    userByUid[uid] = r;
  });
  // v13: 기준 명단 = 오늘자 쿠팡 송파중앙 명단(연락처 탭). 연락처에 있는 기사만 현역으로 센다.
  var rosterUids = Object.keys(contacts);
  var totalRiders = rosterUids.length;
  var blockedRiders = 0, needsInitRiders = 0;
  rosterUids.forEach(function (uid) {
    var ur = userByUid[uid];
    if (!ur) { needsInitRiders++; return; } // USERS 미등록(앱 미가입) → PIN 미설정으로 집계
    if (riderIsTrue_(riderCell_(usersT, ur, 'IS_BLOCKED'))) blockedRiders++;
    if (String(riderCell_(usersT, ur, 'PIN_HASH')).trim() === '') needsInitRiders++;
  });

  var deductT = riderTable_(ss, ADMIN_SHEETS.DAILY_DEDUCT);
  var deductPeriod = riderDeductPeriod_(ss); // 이번 주 실적(주간_실적) 기간 기준 — 기사용 앱과 동일
  var dedRiders = {};
  var deductCount = 0, deductTotal = 0;
  deductT.rows.forEach(function (r) {
    var nm = String(riderCell_(deductT, r, '성함')).trim();
    var amt = Math.round(riderNum_(riderCell_(deductT, r, '금액')));
    if (!nm || !amt) return;
    if (deductPeriod) {
      var ymd = riderNormDate_(riderCell_(deductT, r, '기준일'));
      if (!(ymd >= deductPeriod.start && ymd <= deductPeriod.end)) return;
    }
    dedRiders[nm] = true;
    deductCount++;
    deductTotal += amt;
  });

  return {
    totalRiders: totalRiders,
    blockedRiders: blockedRiders,
    needsInitRiders: needsInitRiders,
    deductRiders: Object.keys(dedRiders).length,
    deductCount: deductCount,
    deductTotal: deductTotal,
    deductPeriod: deductPeriod ? deductPeriod.label : '',
    today: rtIdx.today,
    updatedAt: rtIdx.updatedAt
  };
}

/* ------------------------------------------------------------------ */
/* 로그인                                                              */
/* ------------------------------------------------------------------ */

function adminLogin(adminId, pin) {
  try {
    var auth = adminAuth_(adminId, pin);
    if (!auth.ok) return auth;
    // v14: 지사 요약은 서버 캐시 (v19: 90초 → 20초, 쓰기 API 성공 시 버전 증가로 즉시 무효화)
    var loginCk = riderCacheKey_('adm_login', 'summary');
    var summary = riderCacheGet_(loginCk);
    if (!summary) {
      var ss = adminSs_();
      var rt = adminRealtimeIndex_(ss);
      summary = adminDistrictSummary_(ss, rt);
      riderCachePut_(loginCk, summary, ADMIN_CACHE_TTL_SEC);
    }
    return {
      ok: true,
      admin: adminPublic_(auth),
      summary: summary,
      generatedAt: adminNowText_()
    };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: '로그인 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

/* ------------------------------------------------------------------ */
/* 기사 목록                                                            */
/* ------------------------------------------------------------------ */

function adminListRiders(adminId, pin) {
  try {
    var auth = adminAuth_(adminId, pin);
    if (!auth.ok) return auth;

    // v14: 서버 캐시 — v19: 90초 → 20초. 요청한 관리자 정보(admin)만 현재 요청 기준으로 다시 붙인다
    var ridersCk = riderCacheKey_('adm_riders', 'all');
    var ridersHit = riderCacheGet_(ridersCk);
    if (ridersHit) { ridersHit.admin = adminPublic_(auth); return ridersHit; }

    var ss = adminSs_();
    var rt = adminRealtimeIndex_(ss);
    var contacts = adminContactsMap_(ss);
    var usersT = riderTable_(ss, ADMIN_SHEETS.USERS);
    var statsT = riderTable_(ss, ADMIN_SHEETS.WEEKLY_STATS);
    var deductT = riderTable_(ss, ADMIN_SHEETS.DAILY_DEDUCT);
    var sumT = riderTable_(ss, ADMIN_SHEETS.SUMMARY);
    var sortMap = riderWeekSortMap_(ss);

    var deductPeriod = riderDeductPeriod_(ss); // 이번 주 실적(주간_실적) 기간 기준
    var dedByUser = {};
    deductT.rows.forEach(function (r) {
      var nm = String(riderCell_(deductT, r, '성함')).trim();
      var amt = Math.round(riderNum_(riderCell_(deductT, r, '금액')));
      if (!nm || !amt) return;
      if (deductPeriod) {
        var ymd = riderNormDate_(riderCell_(deductT, r, '기준일'));
        if (!(ymd >= deductPeriod.start && ymd <= deductPeriod.end)) return;
      }
      if (!dedByUser[nm]) dedByUser[nm] = { count: 0, amount: 0 };
      dedByUser[nm].count++;
      dedByUser[nm].amount += amt;
    });

    var statsByUser = {};
    statsT.rows.forEach(function (r) {
      var uid = String(riderCell_(statsT, r, 'USER_ID')).trim();
      if (!uid) return;
      statsByUser[uid] = {
        period: String(riderCell_(statsT, r, '기간표시')).trim(),
        done: Math.round(riderNum_(riderCell_(statsT, r, '이번주완료'))),
        prev: Math.round(riderNum_(riderCell_(statsT, r, '전주완료'))),
        diff: String(riderCell_(statsT, r, '대비표시')).trim(),
        upload: String(riderCell_(statsT, r, '업로드일시')).trim()
      };
    });

    var latestSum = {};
    sumT.rows.forEach(function (r) {
      var uid = String(riderCell_(sumT, r, 'USER_ID')).trim();
      var wl = String(riderCell_(sumT, r, 'WEEK_LABEL')).trim();
      if (!uid || !wl) return;
      var sort = riderWeekOrder_(wl, sortMap[wl]);
      var cur = latestSum[uid];
      if (!cur || sort > cur.sort) {
        latestSum[uid] = {
          weekLabel: wl, sort: sort,
          payout: Math.round(riderNum_(riderCell_(sumT, r, 'TOTAL_PAYOUT')))
        };
      }
    });

    // v13: 기사목록도 오늘자 쿠팡 송파중앙 명단(연락처 탭)에 있는 기사만 표시 (퇴사자 숨김)
    var usersByUid = {};
    usersT.rows.forEach(function (r) {
      var uid = String(riderCell_(usersT, r, 'USER_ID')).trim();
      if (!uid) return;
      var role0 = String(riderCell_(usersT, r, 'ROLE')).trim().toUpperCase();
      if (role0.indexOf('ADMIN') >= 0) return; // 관리자 계정은 기사 목록에서 제외
      usersByUid[uid] = r;
    });

    var riders = [];
    Object.keys(contacts).forEach(function (uid) {
      var r = usersByUid[uid] || null;
      var cinfo = contacts[uid] || { name: '', phone: '' };
      var rtu = rt.byUser[uid] || null;
      var st = statsByUser[uid] || null;
      var dd = dedByUser[uid] || null;
      var ls = latestSum[uid] || null;
      var role = r ? String(riderCell_(usersT, r, 'ROLE')).trim().toUpperCase() : '';
      riders.push({
        userId: uid,
        name: (r ? String(riderCell_(usersT, r, 'NAME')).trim() : '') || cinfo.name || adminNameFromUid_(uid),
        phone: cinfo.phone || '',
        registration: r ? 'REGISTERED' : 'NONE',
        role: role || 'RIDER',
        blocked: r ? riderIsTrue_(riderCell_(usersT, r, 'IS_BLOCKED')) : false,
        locked: r ? riderIsTrue_(riderCell_(usersT, r, 'IS_LOCKED')) : false,
        needsInit: r ? String(riderCell_(usersT, r, 'PIN_HASH')).trim() === '' : true,
        today: rtu && rtu.today ? rtu.today : null,
        week: rtu ? rtu.week : { done: 0, cancel: 0, days: 0, period: '' },
        weekly: st,
        deductCount: dd ? dd.count : 0,
        deductAmount: dd ? dd.amount : 0,
        latestWeek: ls ? ls.weekLabel : '',
        latestPayout: ls ? ls.payout : null
      });
    });

    var ridersOut = {
      ok: true,
      admin: adminPublic_(auth),
      summary: adminDistrictSummary_(ss, rt),
      deductPeriod: deductPeriod ? deductPeriod.label : '',
      riders: riders,
      generatedAt: adminNowText_()
    };
    riderCachePut_(ridersCk, ridersOut, ADMIN_CACHE_TTL_SEC);
    return ridersOut;
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: '기사 목록을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

/* ------------------------------------------------------------------ */
/* 선택기사 정산 상세                                                   */
/* ------------------------------------------------------------------ */

function adminSummaryWeeks_(ss, uid) {
  var t = riderTable_(ss, ADMIN_SHEETS.SUMMARY);
  var sortMap = riderWeekSortMap_(ss);
  var rows = [];
  t.rows.forEach(function (r) {
    if (String(riderCell_(t, r, 'USER_ID')).trim() !== uid) return;
    var wl = String(riderCell_(t, r, 'WEEK_LABEL')).trim();
    if (!wl) return;
    rows.push({
      weekLabel: wl,
      sort: riderWeekOrder_(wl, sortMap[wl]),
      totalOrders: Math.round(riderNum_(riderCell_(t, r, 'TOTAL_ORDERS'))),
      cancelCount: Math.round(riderNum_(riderCell_(t, r, 'CANCEL_COUNT'))),
      totalSettlement: Math.round(riderNum_(riderCell_(t, r, 'TOTAL_SETTLEMENT'))),
      totalPayout: Math.round(riderNum_(riderCell_(t, r, 'TOTAL_PAYOUT'))),
      pdfViewUrl: adminUrl_(riderCell_(t, r, 'PDF_VIEW_URL')),
      pdfDownloadUrl: adminUrl_(riderCell_(t, r, 'PDF_DOWNLOAD_URL'))
    });
  });
  rows.sort(function (a, b) { return b.sort - a.sort; });
  // 기존 앱시트 '주간 정산내역'처럼 최신 2주치만
  return rows.slice(0, 2).map(function (w) {
    var out = {
      weekLabel: w.weekLabel,
      title: w.weekLabel + ' 정산서',
      totalOrders: w.totalOrders,
      cancelCount: w.cancelCount,
      totalSettlement: w.totalSettlement,
      totalPayout: w.totalPayout,
      pdfViewUrl: w.pdfViewUrl,
      pdfDownloadUrl: w.pdfDownloadUrl
    };
    // v3: 주차별 상세 내역 (기사용 주간 정산 요약과 동일 — 수행 구간 · 그룹별 항목 · 지사 주간 미션)
    try {
      var det = riderBuildSummary_(ss, uid, w.weekLabel);
      if (det && det.ok) {
        out.cancelMsg = det.cancelMsg || '';
        out.cancelLevel = det.cancelLevel || '';
        out.segments = det.segments || [];
        out.groups = det.groups || [];
        out.mission = det.mission || null;
        out.detailOk = true;
      }
    } catch (e) {}
    return out;
  });
}

function adminGetRiderDetail(adminId, pin, riderId) {
  try {
    var auth = adminAuth_(adminId, pin);
    if (!auth.ok) return auth;

    var uid = String(riderId == null ? '' : riderId).trim();
    if (!uid) return { ok: false, reason: 'NO_ID', message: '기사 아이디가 없습니다.' };

    var ss = adminSs_();
    var usersT = riderTable_(ss, ADMIN_SHEETS.USERS);
    var contacts = adminContactsMap_(ss);
    var found = riderFindUser_(usersT, uid);
    if (found && found.error) return { ok: false, reason: 'SHEET_ERROR', message: '기사 정보를 확인할 수 없습니다.' };

    var user;
    if (!found) {
      // v13: USERS 행이 없어도 오늘자 명단(연락처)에 있으면 상세를 보여 준다 (앱 미등록 상태)
      if (!contacts[uid]) return { ok: false, reason: 'NOT_FOUND', message: '등록된 기사가 없습니다.' };
      user = {
        userId: uid,
        name: contacts[uid].name || adminNameFromUid_(uid),
        role: 'RIDER', blocked: false, locked: false, needsInit: true, registered: false
      };
    } else {
      var c = found.cols;
      var row = found.row;
      var role = c.role !== undefined ? String(row[c.role] == null ? '' : row[c.role]).trim().toUpperCase() : 'RIDER';
      user = {
        userId: uid,
        name: usersT.idx['NAME'] !== undefined ? String(row[usersT.idx['NAME']] == null ? '' : row[usersT.idx['NAME']]).trim() : '',
        role: role || 'RIDER',
        blocked: c.blocked !== undefined && riderIsTrue_(row[c.blocked]),
        locked: c.locked !== undefined && riderIsTrue_(row[c.locked]),
        needsInit: String(row[c.pin] == null ? '' : row[c.pin]).trim() === '',
        registered: true
      };
    }

    var home = riderBuildHome_(ss, uid);
    var deductions = riderDeductItems_(ss, uid);
    var weeks = adminSummaryWeeks_(ss, uid);
    var phone = contacts[uid] ? contacts[uid].phone : '';
    user.phone = phone;

    return {
      ok: true,
      admin: adminPublic_(auth),
      user: user,
      weekly: home.weekly,
      realtime: home.realtime,
      ranking: home.ranking,
      rankingPeriod: home.rankingPeriod,
      prevRanking: home.prevRanking,
      prevRankingPeriod: home.prevRankingPeriod,
      deductCount: deductions.length,
      deductPeriod: home.deductPeriod || '',
      deductions: deductions,
      weeks: weeks,
      generatedAt: adminNowText_()
    };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: '기사 상세를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

/* ------------------------------------------------------------------ */
/* 기사 PIN 초기화 / 기사 차단·해제 (ADMIN·SUPER_ADMIN 공용)               */
/* ------------------------------------------------------------------ */

function adminResetRiderPin(adminId, pin, riderId) {
  try {
    var auth = adminAuth_(adminId, pin);
    if (!auth.ok) return auth;
    var uid = String(riderId == null ? '' : riderId).trim();
    if (!uid) return { ok: false, reason: 'NO_ID', message: '기사 아이디가 없습니다.' };

    var ss = adminSs_();
    var sh = ss.getSheetByName(ADMIN_SHEETS.USERS);
    if (!sh) return { ok: false, reason: 'SHEET_ERROR', message: '기사 정보를 확인할 수 없습니다.' };
    var usersT = riderTable_(ss, ADMIN_SHEETS.USERS);
    var found = riderFindUser_(usersT, uid);
    if (!found) return { ok: false, reason: 'NOT_FOUND', message: '등록된 기사가 없습니다.' };
    if (found.error) return { ok: false, reason: 'SHEET_ERROR', message: '기사 정보를 확인할 수 없습니다.' };

    var rowNum = found.rowIndex + 2;
    sh.getRange(rowNum, found.cols.pin + 1).setNumberFormat('@').setValue('');
    try { riderCacheBump_(); } catch (eCache) {}
    return { ok: true, riderId: uid, admin: adminPublic_(auth) };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: 'PIN을 초기화하지 못했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

function adminToggleRiderLock(adminId, pin, riderId) {
  try {
    var auth = adminAuth_(adminId, pin);
    if (!auth.ok) return auth;
    var uid = String(riderId == null ? '' : riderId).trim();
    if (!uid) return { ok: false, reason: 'NO_ID', message: '기사 아이디가 없습니다.' };

    var ss = adminSs_();
    var sh = ss.getSheetByName(ADMIN_SHEETS.USERS);
    if (!sh) return { ok: false, reason: 'SHEET_ERROR', message: '기사 정보를 확인할 수 없습니다.' };
    var usersT = riderTable_(ss, ADMIN_SHEETS.USERS);
    var found = riderFindUser_(usersT, uid);
    if (!found) return { ok: false, reason: 'NOT_FOUND', message: '등록된 기사가 없습니다.' };
    if (found.error) return { ok: false, reason: 'SHEET_ERROR', message: '기사 정보를 확인할 수 없습니다.' };

    var c = found.cols;
    if (c.blocked === undefined) return { ok: false, reason: 'SHEET_ERROR', message: '차단 컬럼을 찾을 수 없습니다.' };
    var cur = riderIsTrue_(found.row[c.blocked]);
    var next = !cur;
    var rowNum = found.rowIndex + 2;
    sh.getRange(rowNum, c.blocked + 1).setValue(next);
    if (usersT.idx['UPDATED_AT'] !== undefined) {
      sh.getRange(rowNum, usersT.idx['UPDATED_AT'] + 1).setValue(new Date());
    }
    try { riderCacheBump_(); } catch (eCache) {}
    return { ok: true, riderId: uid, blocked: next, admin: adminPublic_(auth) };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: '차단 상태를 바꾸지 못했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

/* ------------------------------------------------------------------ */
/* 관리자관리 (SUPER_ADMIN 전용)                                        */
/* ------------------------------------------------------------------ */

function adminListAdmins(adminId, pin) {
  try {
    var auth = adminAuth_(adminId, pin);
    if (!auth.ok) return auth;
    var denied = adminRequireSuper_(auth);
    if (denied) return denied;

    var ss = adminSs_();
    var t = adminAdminsTable_(ss);
    var admins = [];
    t.rows.forEach(function (r) {
      var uid = String(riderCell_(t, r, 'USER_ID')).trim();
      if (!uid) return;
      var role = String(riderCell_(t, r, 'ROLE')).trim().toUpperCase();
      admins.push({
        userId: uid,
        name: String(riderCell_(t, r, 'NAME')).trim(),
        role: role,
        isActive: t.idx['IS_ACTIVE'] === undefined ? true : riderIsTrue_(riderCell_(t, r, 'IS_ACTIVE')),
        needsInit: String(riderCell_(t, r, 'PIN_HASH')).trim() === '',
        isSelf: uid === auth.adminId
      });
    });
    return { ok: true, admin: adminPublic_(auth), admins: admins };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: '관리자 목록을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

function adminAddAdmin(adminId, pin, data) {
  try {
    var auth = adminAuth_(adminId, pin);
    if (!auth.ok) return auth;
    var denied = adminRequireSuper_(auth);
    if (denied) return denied;

    data = data || {};
    var uid = String(data.userId == null ? '' : data.userId).trim();
    var name = String(data.name == null ? '' : data.name).trim();
    var role = String(data.role == null ? '' : data.role).trim().toUpperCase() || 'ADMIN';
    var apin = String(data.pin == null ? '' : data.pin).trim();

    if (!uid) return { ok: false, reason: 'NO_ID', message: '아이디를 입력해 주세요.' };
    if (!name) return { ok: false, reason: 'NO_NAME', message: '이름을 입력해 주세요.' };
    if (!adminRoleAllowed_(role)) {
      return { ok: false, reason: 'BAD_ROLE', message: '권한은 ADMIN · BRANCH_ADMIN · SUPER_ADMIN 중 하나만 선택할 수 있습니다.' };
    }
    if (apin && !adminValidPw_(apin)) {
      return { ok: false, reason: 'INVALID_PIN', message: '비밀번호는 영문·숫자·특수문자 4~20자로 입력해 주세요. (공백 불가)' };
    }

    var ss = adminSs_();
    var sh = ss.getSheetByName(ADMIN_SHEETS.ADMINS);
    if (!sh) return { ok: false, reason: 'SHEET_ERROR', message: '관리자 시트를 찾을 수 없습니다.' };
    var t = adminAdminsTable_(ss);
    if (adminFindRow_(t, uid) >= 0) {
      return { ok: false, reason: 'ALREADY_EXISTS', message: '이미 등록된 관리자 아이디입니다.' };
    }

    var out = new Array(t.headers.length);
    for (var i = 0; i < out.length; i++) out[i] = '';
    if (t.idx['USER_ID'] !== undefined) out[t.idx['USER_ID']] = uid;
    if (t.idx['NAME'] !== undefined) out[t.idx['NAME']] = name;
    if (t.idx['ROLE'] !== undefined) out[t.idx['ROLE']] = role;
    if (t.idx['PIN_HASH'] !== undefined) out[t.idx['PIN_HASH']] = apin ? adminHashPw_(apin) : '';
    if (t.idx['IS_ACTIVE'] !== undefined) out[t.idx['IS_ACTIVE']] = true;
    if (t.idx['NOTE'] !== undefined) out[t.idx['NOTE']] = '';

    var lastRow = sh.getLastRow();
    if (t.idx['PIN_HASH'] !== undefined) {
      sh.getRange(lastRow + 1, t.idx['PIN_HASH'] + 1).setNumberFormat('@');
    }
    sh.getRange(lastRow + 1, 1, 1, t.headers.length).setValues([out]);
    return { ok: true, userId: uid, name: name, role: role, hasPin: apin !== '' };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: '관리자를 추가하지 못했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

function adminToggleAdminActive(adminId, pin, targetId) {
  try {
    var auth = adminAuth_(adminId, pin);
    if (!auth.ok) return auth;
    var denied = adminRequireSuper_(auth);
    if (denied) return denied;

    var tid = String(targetId == null ? '' : targetId).trim();
    if (!tid) return { ok: false, reason: 'NO_ID', message: '대상 관리자 아이디가 없습니다.' };
    if (tid === auth.adminId) {
      return { ok: false, reason: 'SELF', message: '본인 계정은 차단할 수 없습니다.' };
    }

    var ss = adminSs_();
    var sh = ss.getSheetByName(ADMIN_SHEETS.ADMINS);
    if (!sh) return { ok: false, reason: 'SHEET_ERROR', message: '관리자 시트를 찾을 수 없습니다.' };
    var t = adminAdminsTable_(ss);
    var rowIndex = adminFindRow_(t, tid);
    if (rowIndex < 0) return { ok: false, reason: 'NOT_FOUND', message: '등록된 관리자가 없습니다.' };
    var cActive = t.idx['IS_ACTIVE'];
    if (cActive === undefined) return { ok: false, reason: 'SHEET_ERROR', message: '활성 컬럼을 찾을 수 없습니다.' };

    var cur = riderIsTrue_(t.rows[rowIndex][cActive]);
    var next = !cur;
    sh.getRange(rowIndex + 2, cActive + 1).setValue(next);
    return { ok: true, userId: tid, isActive: next };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: '관리자 상태를 바꾸지 못했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

/* v23 (관리자용 v19): 권한 변경 — SUPER_ADMIN 전용. ADMIN ↔ BRANCH_ADMIN (본인·다른 SUPER_ADMIN 은 변경 불가) */
function adminSetAdminRole(adminId, pin, targetId, role) {
  try {
    var auth = adminAuth_(adminId, pin);
    if (!auth.ok) return auth;
    var denied = adminRequireSuper_(auth);
    if (denied) return denied;

    var tid = String(targetId == null ? '' : targetId).trim();
    var next = String(role == null ? '' : role).trim().toUpperCase();
    if (!tid) return { ok: false, reason: 'NO_ID', message: '대상 관리자 아이디가 없습니다.' };
    if (next !== 'ADMIN' && next !== 'BRANCH_ADMIN') {
      return { ok: false, reason: 'BAD_ROLE', message: '권한은 ADMIN(일반 관리자) 또는 BRANCH_ADMIN(지점관리자)으로만 바꿀 수 있습니다.' };
    }
    if (tid === auth.adminId) {
      return { ok: false, reason: 'SELF', message: '본인 권한은 바꿀 수 없습니다.' };
    }

    var ss = adminSs_();
    var sh = ss.getSheetByName(ADMIN_SHEETS.ADMINS);
    if (!sh) return { ok: false, reason: 'SHEET_ERROR', message: '관리자 시트를 찾을 수 없습니다.' };
    var t = adminAdminsTable_(ss);
    var rowIndex = adminFindRow_(t, tid);
    if (rowIndex < 0) return { ok: false, reason: 'NOT_FOUND', message: '등록된 관리자가 없습니다.' };
    var cRole = t.idx['ROLE'];
    if (cRole === undefined) return { ok: false, reason: 'SHEET_ERROR', message: '권한 컬럼을 찾을 수 없습니다.' };
    var cur = String(t.rows[rowIndex][cRole] == null ? '' : t.rows[rowIndex][cRole]).trim().toUpperCase();
    if (cur === 'SUPER_ADMIN') {
      return { ok: false, reason: 'SUPER_IMMUTABLE', message: '슈퍼관리자 권한은 이 화면에서 바꿀 수 없습니다.' };
    }
    sh.getRange(rowIndex + 2, cRole + 1).setValue(next);
    try { riderCacheBump_(); } catch (eCache) {}
    var synced = false;
    try {
      if (typeof sbxUpsert_ === 'function' && typeof sbxBuildAdmins_ === 'function') {
        sbxUpsert_('admins', sbxBuildAdmins_(ss), 'user_id');
        synced = true;
      }
    } catch (eSync) {}
    return { ok: true, userId: tid, role: next, synced: synced };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: '관리자 권한을 바꾸지 못했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

function adminResetAdminPin(adminId, pin, targetId) {
  try {
    var auth = adminAuth_(adminId, pin);
    if (!auth.ok) return auth;
    var denied = adminRequireSuper_(auth);
    if (denied) return denied;

    var tid = String(targetId == null ? '' : targetId).trim();
    if (!tid) return { ok: false, reason: 'NO_ID', message: '대상 관리자 아이디가 없습니다.' };

    var ss = adminSs_();
    var sh = ss.getSheetByName(ADMIN_SHEETS.ADMINS);
    if (!sh) return { ok: false, reason: 'SHEET_ERROR', message: '관리자 시트를 찾을 수 없습니다.' };
    var t = adminAdminsTable_(ss);
    var rowIndex = adminFindRow_(t, tid);
    if (rowIndex < 0) return { ok: false, reason: 'NOT_FOUND', message: '등록된 관리자가 없습니다.' };
    var cPin = t.idx['PIN_HASH'];
    if (cPin === undefined) return { ok: false, reason: 'SHEET_ERROR', message: 'PIN 컬럼을 찾을 수 없습니다.' };

    sh.getRange(rowIndex + 2, cPin + 1).setNumberFormat('@').setValue('');
    return { ok: true, userId: tid };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: '관리자 PIN을 초기화하지 못했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

/* ------------------------------------------------------------------ */
/* 관리자용 v2: 메인 대시보드                                           */
/* ------------------------------------------------------------------ */

/* v13 도우미 — 이번 주(진행 중 최신 주차) 정산서 취소 현황 (SUMMARY 최신 주차)
   · 최신 주차 = SUMMARY WEEK_LABEL 중 riderWeekOrder_ 가 가장 큰 주차 (예: 12-4주차)
   · 기준일·기간은 주간_실적 '기간표시' (예: 2026.12.23.~12.25.) 와 같은 주차
   · 취소율 = 정산서 CANCEL_RATE (취소 ÷ 완료 × 100) — 시트 값 그대로 */
function adminWeeklyCancel_(ss, contacts, nameByUid) {
  var t = riderTable_(ss, ADMIN_SHEETS.SUMMARY);
  var sortMap = riderWeekSortMap_(ss);
  var latestLabel = '', latestSort = -1;
  t.rows.forEach(function (r) {
    var wl = String(riderCell_(t, r, 'WEEK_LABEL')).trim();
    if (!wl) return;
    var sort = riderWeekOrder_(wl, sortMap[wl]);
    if (sort > latestSort) { latestSort = sort; latestLabel = wl; }
  });
  var out = { weekLabel: latestLabel, period: '', riders: [] };
  if (!latestLabel) return out;

  var statsT = riderTable_(ss, ADMIN_SHEETS.WEEKLY_STATS);
  for (var i = 0; i < statsT.rows.length; i++) {
    var pd = String(riderCell_(statsT, statsT.rows[i], '기간표시')).trim();
    if (pd) { out.period = pd; break; }
  }

  t.rows.forEach(function (r) {
    if (String(riderCell_(t, r, 'WEEK_LABEL')).trim() !== latestLabel) return;
    var uid = String(riderCell_(t, r, 'USER_ID')).trim();
    if (!uid || !contacts[uid]) return; // 오늘자 명단(연락처)에 있는 현역만
    var done = Math.round(riderNum_(riderCell_(t, r, 'TOTAL_ORDERS')));
    var cancel = Math.round(riderNum_(riderCell_(t, r, 'CANCEL_COUNT')));
    var rate = Math.round(riderNum_(riderCell_(t, r, 'CANCEL_RATE')) * 100) / 100;
    if (!rate && done > 0 && cancel > 0) rate = Math.round(cancel / done * 10000) / 100;
    out.riders.push({
      userId: uid,
      name: nameByUid[uid] || adminNameFromUid_(uid),
      phone: contacts[uid].phone || '',
      done: done, cancel: cancel, cancelRate: rate
    });
  });
  return out;
}

/* 지사_대시보드 탭의 snapshot 행(KEY='snapshot') 읽기 */
function adminDashboardSnapshot_(ss) {
  var t = riderTable_(ss, ADMIN_SHEETS.DASHBOARD);
  var cK = t.idx['KEY'], cV = t.idx['VALUE'], cU = t.idx['UPDATED_AT'];
  if (cK === undefined || cV === undefined) return null;
  var raw = '';
  var savedAt = '';
  t.rows.forEach(function (r) {
    if (String(r[cK] == null ? '' : r[cK]).trim() !== 'snapshot') return;
    raw = String(r[cV] == null ? '' : r[cV]).trim();
    savedAt = cU !== undefined ? String(r[cU] == null ? '' : r[cU]).trim() : '';
  });
  if (!raw) return null;
  var snap = null;
  try { snap = JSON.parse(raw); } catch (e) { return null; }
  if (!snap || typeof snap !== 'object') return null;
  snap.savedAt = savedAt;
  return snap;
}

/* v18: 이번 주 합산 모델 — 일정산_완료(확정) + 미확정일 실시간 추정(실시간_현황 → 실시간_아카이브)
   (기사 앱 riderWeekCtx_/riderRealtime_.week 와 같은 우선순위 규칙)
   - weekDates: 기준일(rt.baseDate)이 속한 수~화 7일
   - settledDates[ymd]: 일정산_완료에 그 날짜 행이 1개 이상 있으면 확정일
   - settledByDay[uid][ymd]: 기사별 일정산 완료건수 합
   - liveByDay[ymd][uid]: 실시간_현황 최신 배치의 기사별 완료_추정/취소_추정 (rt.byUser[uid].byDay, 없으면 today 폴백)
   - archByDay[ymd][uid]: 실시간_아카이브 날짜별 최종 1개 배치의 기사별 완료_추정/취소_추정
   날짜별 우선순위: 일정산 확정 > 실시간_현황 > 실시간_아카이브 > 없음
   반환: { byUser: {uid: 합산건수}, period, note, settledDays, realtimeDays, todayRealtime, weekStart, weekEnd } */
function adminWeekCombined_(ss, rt, weekByUser) {
  var out = { byUser: {}, period: '', note: '', settledDays: 0, realtimeDays: 0, todayRealtime: false, weekStart: '', weekEnd: '' };
  var baseDate = String(rt && rt.baseDate ? rt.baseDate : '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(baseDate)) {
    // 실시간_현황 데이터가 없으면 주간_실적(일정산 확정)만 사용 (기존 동작 폴백)
    Object.keys(weekByUser || {}).forEach(function (u) { out.byUser[u] = Math.round(Number(weekByUser[u].done) || 0); });
    return out;
  }
  var p = baseDate.split('-').map(Number);
  var ldt = new Date(Date.UTC(p[0], p[1] - 1, p[2]));
  var dsw = (ldt.getUTCDay() - 3 + 7) % 7; // 수요일 시작
  var wsMs = ldt.getTime() - dsw * 86400000;
  var fmtU = function (d) {
    return d.getUTCFullYear() + '-' + ('0' + (d.getUTCMonth() + 1)).slice(-2) + '-' + ('0' + d.getUTCDate()).slice(-2);
  };
  var weekDates = [];
  for (var i = 0; i < 7; i++) weekDates.push(fmtU(new Date(wsMs + i * 86400000)));
  out.weekStart = weekDates[0];
  out.weekEnd = weekDates[6];

  // 일정산_완료: 기준일 / 성함(=USER_ID) / 완료건수
  var settledDates = {};
  var settledByDay = {};
  var doneT = riderTable_(ss, ADMIN_SHEETS.DAILY_DONE);
  if (doneT.rows.length) {
    var idCol = doneT.idx['USER_ID'] !== undefined ? 'USER_ID' : '성함';
    for (var ri = 0; ri < doneT.rows.length; ri++) {
      var row = doneT.rows[ri];
      var ymd = riderNormDate_(riderCell_(doneT, row, '기준일'));
      if (!ymd || ymd < weekDates[0] || ymd > weekDates[6]) continue;
      var nm = String(riderCell_(doneT, row, idCol) == null ? '' : riderCell_(doneT, row, idCol)).trim();
      if (!nm) continue;
      settledDates[ymd] = true;
      if (!settledByDay[nm]) settledByDay[nm] = {};
      settledByDay[nm][ymd] = (settledByDay[nm][ymd] || 0) + Math.round(riderNum_(riderCell_(doneT, row, '완료건수')));
    }
  }

  // 실시간_현황(라이브) — 날짜별 기사별 추정치 (byDay 우선, 구형 응답은 today 로 폴백)
  var liveByDay = {};
  if (rt && rt.byUser) {
    Object.keys(rt.byUser).forEach(function (uid) {
      var u = rt.byUser[uid];
      if (!u) return;
      if (u.byDay) {
        Object.keys(u.byDay).forEach(function (dk) {
          if (!liveByDay[dk]) liveByDay[dk] = {};
          liveByDay[dk][uid] = {
            done: Math.round(Number(u.byDay[dk].done) || 0),
            cancel: Math.round(Number(u.byDay[dk].cancel) || 0)
          };
        });
      }
      if (u.today) {
        if (!liveByDay[baseDate]) liveByDay[baseDate] = {};
        if (!liveByDay[baseDate][uid]) {
          liveByDay[baseDate][uid] = {
            done: Math.round(Number(u.today.done) || 0),
            cancel: Math.round(Number(u.today.cancel) || 0)
          };
        }
      }
    });
  }

  // v18: 실시간_아카이브(날짜별 최종 1개 배치) — 일정산도 실시간_현황도 없는 날짜 보완용
  var arch = adminArchiveRtByDay_(ss);
  var archByDay = (arch && arch.byDay) ? arch.byDay : {};
  var weekIndex = {};
  weekDates.forEach(function (dk) { weekIndex[dk] = true; });

  var dayMode = {}; // dk -> 'settled' | 'live' | 'archive' | ''
  var settledDays = 0, realtimeDays = 0, usedFirst = '', usedLast = '';
  weekDates.forEach(function (dk) {
    var mode = '';
    if (settledDates[dk]) mode = 'settled';
    else if (liveByDay[dk] && Object.keys(liveByDay[dk]).length) mode = 'live';
    else if (archByDay[dk] && Object.keys(archByDay[dk]).length) mode = 'archive';
    dayMode[dk] = mode;
    if (mode === 'settled') settledDays++;
    else if (mode) realtimeDays++;
    if (mode) { if (!usedFirst) usedFirst = dk; usedLast = dk; }
  });
  out.settledDays = settledDays;
  out.realtimeDays = realtimeDays;
  out.todayRealtime = !!(dayMode[baseDate] && dayMode[baseDate] !== 'settled');

  var uids = {};
  Object.keys(settledByDay).forEach(function (u) { uids[u] = true; });
  Object.keys(liveByDay).forEach(function (dk) {
    Object.keys(liveByDay[dk]).forEach(function (u) { uids[u] = true; });
  });
  Object.keys(archByDay).forEach(function (dk) {
    if (!weekIndex[dk] || settledDates[dk]) return;
    Object.keys(archByDay[dk]).forEach(function (u) { uids[u] = true; });
  });
  Object.keys(weekByUser || {}).forEach(function (u) { uids[u] = true; });

  Object.keys(uids).forEach(function (uid) {
    var tot = 0;
    weekDates.forEach(function (dk) {
      var mode = dayMode[dk];
      if (mode === 'settled') tot += (settledByDay[uid] && settledByDay[uid][dk]) || 0;
      else if (mode === 'live') tot += (liveByDay[dk][uid] && liveByDay[dk][uid].done) || 0;
      else if (mode === 'archive') tot += (archByDay[dk][uid] && archByDay[dk][uid].done) || 0;
    });
    out.byUser[uid] = tot;
  });

  out.period = riderFmtPeriod_(usedFirst, usedLast);
  if (settledDays && realtimeDays) out.note = '일정산 확정 ' + settledDays + '일 + 실시간 추정 ' + realtimeDays + '일';
  else if (settledDays) out.note = '일정산 확정 ' + settledDays + '일';
  else if (realtimeDays) out.note = '실시간 추정 ' + realtimeDays + '일';
  return out;
}

function adminGetDashboard(adminId, pin) {
  try {
    var auth = adminAuth_(adminId, pin);
    if (!auth.ok) return auth;

    // v14: 관리자별 90초 서버 캐시 (즐겨찾기·카운트 포함 응답 그대로 / 쓰기 시 버전 증가로 즉시 무효화)
    var dashCk = riderCacheKey_('adm_dash', auth.adminId);
    var dashHit = riderCacheGet_(dashCk);
    if (dashHit) return dashHit;

    var ss = adminSs_();
    var rt = adminRealtimeIndex_(ss);
    var contacts = adminContactsMap_(ss);
    var usersT = riderTable_(ss, ADMIN_SHEETS.USERS);
    var favMap = adminFavoritesMap_(ss, auth.adminId);

    var nameByUid = {};
    usersT.rows.forEach(function (r) {
      var uid = String(riderCell_(usersT, r, 'USER_ID')).trim();
      if (!uid) return;
      var role = String(riderCell_(usersT, r, 'ROLE')).trim().toUpperCase();
      if (role.indexOf('ADMIN') >= 0) return; // 관리자 계정 제외
      nameByUid[uid] = String(riderCell_(usersT, r, 'NAME')).trim();
    });
    Object.keys(contacts).forEach(function (uid) {
      if (!nameByUid[uid] && contacts[uid] && contacts[uid].name) nameByUid[uid] = contacts[uid].name;
    });

    var nameOf = function (uid) {
      return nameByUid[uid] || adminNameFromUid_(uid);
    };

    // 최근 출·퇴근 기록 (출퇴근_기록 탭에서 기사별 가장 최근 날짜 1건)
    var commuteT = riderTable_(ss, ADMIN_SHEETS.COMMUTE);
    var commuteLatest = {};
    commuteT.rows.forEach(function (r) {
      var cuid = String(riderCell_(commuteT, r, 'USER_ID')).trim();
      var cdate = riderNormDate_(riderCell_(commuteT, r, '날짜'));
      if (!cuid || !cdate) return;
      if (!commuteLatest[cuid] || cdate > commuteLatest[cuid].date) {
        commuteLatest[cuid] = {
          date: cdate,
          firstAssign: String(riderCell_(commuteT, r, '첫배정')).trim(),
          lastDone: String(riderCell_(commuteT, r, '마지막완료')).trim(),
          orders: Math.round(riderNum_(riderCell_(commuteT, r, '완료건수')))
        };
      }
    });

    // v13: 기준 명단 = 오늘자 쿠팡 송파중앙 명단(연락처 탭) 207명만 표시 (퇴사자 숨김)
    var riders = [];
    Object.keys(contacts).forEach(function (uid) {
      var cinfo = contacts[uid] || { name: '', phone: '' };
      var tu = (rt.byUser[uid] && rt.byUser[uid].today) ? rt.byUser[uid].today : null;
      var doneEst = tu ? Math.round(Number(tu.done) || 0) : 0;
      var cancelEst = tu ? Math.round(Number(tu.cancel) || 0) : 0;
      var total = doneEst + cancelEst;
      var rate = total > 0 ? Math.round(cancelEst / total * 1000) / 10 : 0;
      var stt = tu && tu.state ? tu.state : '';
      var isOnline = !!(tu && tu.online === true);
      // 정승우님 확정 규칙: 온라인(DELIVERING·WAITING·ON) → 운행중 / 오프라인+0건 → 미운행 / 오프라인+1건 이상 → 운행종료
      var status = isOnline ? 'driving' : (doneEst > 0 ? 'ended' : 'idle');
      riders.push({
        userId: uid,
        name: nameOf(uid),
        phone: cinfo.phone || '',
        todayDoneEst: doneEst,
        todayCancelEst: cancelEst,
        todayCancelRate: rate,
        status: status,
        state: stt,
        isOnline: isOnline,
        hasToday: !!tu,
        isFav: !!favMap[uid],
        commuteLatest: commuteLatest[uid] || null
      });
    });

    var statusOrder = { driving: 0, ended: 1, idle: 2 };
    riders.sort(function (a, b) {
      if (statusOrder[a.status] !== statusOrder[b.status]) return statusOrder[a.status] - statusOrder[b.status];
      if (b.todayDoneEst !== a.todayDoneEst) return b.todayDoneEst - a.todayDoneEst;
      return a.userId < b.userId ? -1 : (a.userId > b.userId ? 1 : 0);
    });

    var counts = { driving: 0, idle: 0, ended: 0, fav: 0, delivering: 0, waiting: 0, offline: 0, onlineLegacy: 0 };
    riders.forEach(function (r) {
      counts[r.status] += 1;
      if (r.isFav) counts.fav += 1;
      if (r.state === 'delivering') counts.delivering += 1;
      else if (r.state === 'waiting') counts.waiting += 1;
      else if (r.state === 'offline') counts.offline += 1;
      else if (r.state === 'online') counts.onlineLegacy += 1;
    });
    // 수행중 오더(추정) = 배달중 인원 x 0.8 (소수 첫째 자리)
    var inProgressOrdersEst = Math.round(counts.delivering * 0.8 * 10) / 10;

    // 금일 취소율 TOP 5 — 실명, 분모(완료+취소) 1건 이상 · 취소 1건 이상
    var rateCands = riders.filter(function (r) {
      return r.todayCancelEst > 0 && (r.todayDoneEst + r.todayCancelEst) >= 1;
    });
    rateCands.sort(function (a, b) {
      if (b.todayCancelRate !== a.todayCancelRate) return b.todayCancelRate - a.todayCancelRate;
      if (b.todayCancelEst !== a.todayCancelEst) return b.todayCancelEst - a.todayCancelEst;
      if (b.todayDoneEst !== a.todayDoneEst) return b.todayDoneEst - a.todayDoneEst;
      return a.userId < b.userId ? -1 : 1;
    });
    var todayCancelRateTop5 = rateCands.slice(0, 5).map(function (r, i) {
      return {
        rank: i + 1, userId: r.userId, name: r.name, phone: r.phone,
        cancelRate: r.todayCancelRate, done: r.todayDoneEst, cancel: r.todayCancelEst
      };
    });

    // 금일 취소 건수 TOP 5
    var countCands = rateCands.slice().sort(function (a, b) {
      if (b.todayCancelEst !== a.todayCancelEst) return b.todayCancelEst - a.todayCancelEst;
      if (b.todayCancelRate !== a.todayCancelRate) return b.todayCancelRate - a.todayCancelRate;
      if (b.todayDoneEst !== a.todayDoneEst) return b.todayDoneEst - a.todayDoneEst;
      return a.userId < b.userId ? -1 : 1;
    });
    var todayCancelCountTop5 = countCands.slice(0, 5).map(function (r, i) {
      return {
        rank: i + 1, userId: r.userId, name: r.name, phone: r.phone,
        cancelRate: r.todayCancelRate, done: r.todayDoneEst, cancel: r.todayCancelEst
      };
    });

    // 이번 주(최신 주차 SUMMARY) 취소율·취소건수 TOP 5
    var weekCancel = adminWeeklyCancel_(ss, contacts, nameByUid);
    var weekCancelRiders = weekCancel.riders.filter(function (w) { return w.cancel > 0; });
    var wRateSorted = weekCancelRiders.slice().sort(function (a, b) {
      if (b.cancelRate !== a.cancelRate) return b.cancelRate - a.cancelRate;
      if (b.cancel !== a.cancel) return b.cancel - a.cancel;
      if (b.done !== a.done) return b.done - a.done;
      return a.userId < b.userId ? -1 : 1;
    });
    var wCountSorted = weekCancelRiders.slice().sort(function (a, b) {
      if (b.cancel !== a.cancel) return b.cancel - a.cancel;
      if (b.cancelRate !== a.cancelRate) return b.cancelRate - a.cancelRate;
      if (b.done !== a.done) return b.done - a.done;
      return a.userId < b.userId ? -1 : 1;
    });
    var weekCancelRateTop5 = wRateSorted.slice(0, 5).map(function (w, i) {
      return { rank: i + 1, userId: w.userId, name: w.name, phone: w.phone, cancelRate: w.cancelRate, done: w.done, cancel: w.cancel };
    });
    var weekCancelCountTop5 = wCountSorted.slice(0, 5).map(function (w, i) {
      return { rank: i + 1, userId: w.userId, name: w.name, phone: w.phone, cancelRate: w.cancelRate, done: w.done, cancel: w.cancel };
    });

    // 이번 주 TOP 5 (v18) — 일정산_완료 확정일 + 실시간_현황 + 실시간_아카이브 보완 합산 (기사 앱 riderRealtime_.week 와 같은 규칙)
    var statsT = riderTable_(ss, ADMIN_SHEETS.WEEKLY_STATS);
    var weekByUser = {};
    var weekPeriod = '';
    statsT.rows.forEach(function (r) {
      var uid = String(riderCell_(statsT, r, 'USER_ID')).trim();
      if (!uid) return;
      weekByUser[uid] = {
        done: Math.round(riderNum_(riderCell_(statsT, r, '이번주완료'))),
        diff: String(riderCell_(statsT, r, '대비표시')).trim()
      };
      if (!weekPeriod) {
        var pd2 = String(riderCell_(statsT, r, '기간표시')).trim();
        if (pd2) weekPeriod = pd2;
      }
    });
    var weekComb = adminWeekCombined_(ss, rt, weekByUser);
    var weekCands = Object.keys(weekComb.byUser).filter(function (uid) {
      return weekComb.byUser[uid] > 0 && !!contacts[uid];
    }).map(function (uid) {
      return {
        userId: uid, name: nameOf(uid),
        phone: contacts[uid] ? contacts[uid].phone : '',
        done: weekComb.byUser[uid],
        diff: (weekByUser[uid] && weekByUser[uid].diff) ? weekByUser[uid].diff : ''
      };
    });
    weekCands.sort(function (a, b) {
      if (b.done !== a.done) return b.done - a.done;
      return a.userId < b.userId ? -1 : 1;
    });
    var weekTop5 = weekCands.slice(0, 5).map(function (w, i) {
      return { rank: i + 1, userId: w.userId, name: w.name, phone: w.phone, done: w.done, diff: w.diff };
    });

    // 지사 실적 현황 (지사_대시보드 스냅샷 + 진행중 구간 완료 추정치)
    var snap = adminDashboardSnapshot_(ss);
    var dashboard = null;
    if (snap) {
      var peaksOut = [];
      var srcPeaks = (snap.peaks && Object.prototype.toString.call(snap.peaks) === '[object Array]') ? snap.peaks : [];
      srcPeaks.forEach(function (pk) {
        pk = pk || {};
        var pDone = Number(pk.done) || 0;
        var pTarget = Number(pk.target) || 0;
        var pActive = String(pk.status || 'done').toLowerCase() !== 'done';
        var row = {
          key: String(pk.key || ''), label: String(pk.label || ''),
          target: pTarget, done: pDone,
          rate: pk.rate != null ? Number(pk.rate) : (pTarget > 0 ? Math.round(pDone / pTarget * 1000) / 10 : 0),
          status: pActive ? 'progress' : 'done'
        };
        if (pActive) {
          // 진행중 구간: 완료 추정치 = 현재 완료 + (배달중 인원 x 0.8) — 최소 기준(소수 첫째 자리)
          row.doneEst = Math.round((pDone + counts.delivering * 0.8) * 10) / 10;
          row.deliveringUsed = counts.delivering;
        }
        peaksOut.push(row);
      });
      dashboard = {
        date: String(snap.date || ''),
        updatedAt: String(snap.updatedAt || ''),
        savedAt: String(snap.savedAt || ''),
        today: snap.today || null,
        peaks: peaksOut,
        week: snap.week || null
      };
    }

    var dashOut = {
      ok: true,
      admin: adminPublic_(auth),
      baseDate: rt.baseDate,
      updatedAt: rt.updatedAt,
      totalRiders: riders.length,
      counts: counts,
      inProgressOrdersEst: inProgressOrdersEst,
      riders: riders,
      todayCancelRateTop5: todayCancelRateTop5,
      todayCancelCountTop5: todayCancelCountTop5,
      cancelTop5: {
        today: { rate: todayCancelRateTop5, count: todayCancelCountTop5 },
        week: { rate: weekCancelRateTop5, count: weekCancelCountTop5 }
      },
      weekCancelPeriod: weekCancel.period,
      weekCancelLabel: weekCancel.weekLabel,
      weekTop5: weekTop5,
      weekPeriod: weekComb.period || weekPeriod,
      weekTop5Note: weekComb.note,
      weekTop5Meta: {
        settledDays: weekComb.settledDays, realtimeDays: weekComb.realtimeDays,
        todayRealtime: weekComb.todayRealtime, weekStart: weekComb.weekStart, weekEnd: weekComb.weekEnd,
        baseDate: rt.baseDate
      },
      dashboard: dashboard,
      generatedAt: adminNowText_()
    };
    riderCachePut_(dashCk, dashOut, ADMIN_CACHE_TTL_SEC);
    return dashOut;
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: '관리 현황을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

/* ------------------------------------------------------------------ */
/* 관리자 즐겨찾기 토글 (로그인한 관리자 본인 기준)                        */
/* ------------------------------------------------------------------ */

function adminToggleFavorite(adminId, pin, userId) {
  try {
    var auth = adminAuth_(adminId, pin);
    if (!auth.ok) return auth;
    var uid = String(userId == null ? '' : userId).trim();
    if (!uid) return { ok: false, reason: 'NO_ID', message: '기사 아이디가 없습니다.' };

    var ss = adminSs_();
    var sh = adminEnsureHeader_(ss, ADMIN_SHEETS.FAVORITES, ADMIN_FAV_HEADERS);
    var t = riderTable_(ss, ADMIN_SHEETS.FAVORITES);
    var cA = t.idx['ADMIN_ID'];
    var cU = t.idx['USER_ID'];
    if (cA === undefined || cU === undefined) {
      return { ok: false, reason: 'SHEET_ERROR', message: '즐겨찾기 시트 형식을 확인할 수 없습니다.' };
    }
    var found = -1;
    for (var i = 0; i < t.rows.length; i++) {
      var ra = String(t.rows[i][cA] == null ? '' : t.rows[i][cA]).trim();
      var ru = String(t.rows[i][cU] == null ? '' : t.rows[i][cU]).trim();
      if (ra === auth.adminId && ru === uid) { found = i; break; }
    }
    if (found >= 0) {
      sh.deleteRow(found + 2); // 헤더 1행
      try { riderCacheBump_(); } catch (eCache) {}
      return { ok: true, userId: uid, isFav: false, admin: adminPublic_(auth) };
    }
    var out = [];
    for (var h = 0; h < t.headers.length; h++) {
      var hd = t.headers[h];
      if (hd === 'ADMIN_ID') out.push(auth.adminId);
      else if (hd === 'USER_ID') out.push(uid);
      else if (hd === 'CREATED_AT') out.push(adminNowText_());
      else out.push('');
    }
    sh.getRange(sh.getLastRow() + 1, 1, 1, out.length).setValues([out]);
    try { riderCacheBump_(); } catch (eCache) {}
    return { ok: true, userId: uid, isFav: true, admin: adminPublic_(auth) };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: '즐겨찾기를 변경하지 못했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

/* ------------------------------------------------------------------ */
/* 출퇴근_기록 검색 (USER_ID 또는 이름)                                 */
/* ------------------------------------------------------------------ */

function adminSearchCommute(adminId, pin, query) {
  try {
    var auth = adminAuth_(adminId, pin);
    if (!auth.ok) return auth;

    var q = String(query == null ? '' : query).trim();
    if (!q) return { ok: false, reason: 'NO_QUERY', message: '이름 또는 아이디(뒷자리)를 입력해 주세요.' };
    var ql = q.toLowerCase().replace(/\s+/g, '');

    var ss = adminSs_();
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
      if (!nameByUid[uid]) nameByUid[uid] = contacts[uid].name;
    });

    var t = riderTable_(ss, ADMIN_SHEETS.COMMUTE);
    var byUser = {};
    t.rows.forEach(function (r) {
      var uid = String(riderCell_(t, r, 'USER_ID')).trim();
      var date = riderNormDate_(riderCell_(t, r, '날짜'));
      if (!uid || !date) return;
      if (!byUser[uid]) byUser[uid] = [];
      byUser[uid].push({
        date: date,
        firstAssign: String(riderCell_(t, r, '첫배정')).trim(),
        lastDone: String(riderCell_(t, r, '마지막완료')).trim(),
        orders: Math.round(riderNum_(riderCell_(t, r, '완료건수')))
      });
    });

    var matched = [];
    Object.keys(byUser).forEach(function (uid) {
      var nm = nameByUid[uid] || adminNameFromUid_(uid);
      var ul = uid.toLowerCase();
      var nl = String(nm).toLowerCase();
      var score = 0;
      if (ul === ql || nl === ql) score = 3;
      else if (nl.indexOf(ql) === 0 || ul.indexOf(ql) === 0) score = 2;
      else if (ul.indexOf(ql) >= 0 || nl.indexOf(ql) >= 0) score = 1;
      if (!score) return;
      var recs = byUser[uid].slice().sort(function (a, b) {
        return a.date < b.date ? 1 : (a.date > b.date ? -1 : 0); // 최근 날짜순
      });
      var totalOrders = 0;
      recs.forEach(function (x) { totalOrders += x.orders; });
      matched.push({
        userId: uid,
        name: nm,
        phone: contacts[uid] ? contacts[uid].phone : '',
        days: recs.length,
        totalOrders: totalOrders,
        lastDate: recs.length ? recs[0].date : '',
        score: score,
        records: recs
      });
    });
    matched.sort(function (a, b) {
      if (b.score !== a.score) return b.score - a.score;
      if (b.days !== a.days) return b.days - a.days;
      if (b.totalOrders !== a.totalOrders) return b.totalOrders - a.totalOrders;
      return a.userId < b.userId ? -1 : 1;
    });
    var top = matched.slice(0, 20);
    return {
      ok: true,
      admin: adminPublic_(auth),
      query: q,
      count: matched.length,
      riders: top
    };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: '출·퇴근 기록을 검색하지 못했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

/* ------------------------------------------------------------------ */
/* 출퇴근_기록 일괄 upsert/append (기존 realtime-upload-key 인증)          */
/*   payload: { key, rows: [{ userId, date, firstAssign, lastDone, orders }] } */
/* ------------------------------------------------------------------ */

function pushCommuteBatch(p) {
  try {
    p = p || {};
    var savedKey = '';
    try {
      savedKey = PropertiesService.getScriptProperties().getProperty('REALTIME_UPLOAD_KEY') || '';
    } catch (e) { savedKey = ''; }
    var given = String(p.key == null ? '' : p.key).trim();
    if (!savedKey || !given || given !== savedKey) {
      return { ok: false, reason: 'UNAUTHORIZED', message: '업로드 키가 올바르지 않습니다.' };
    }
    var rows = p.rows;
    if (!rows || Object.prototype.toString.call(rows) !== '[object Array]' || !rows.length) {
      return { ok: false, reason: 'NO_ROWS', message: 'rows 배열이 비어 있습니다.' };
    }
    if (rows.length > 2000) {
      return { ok: false, reason: 'TOO_MANY_ROWS', message: '한 번에 최대 2000행까지 업로드할 수 있습니다.' };
    }

    var ss = adminSs_();
    var sh = adminEnsureHeader_(ss, ADMIN_SHEETS.COMMUTE, ADMIN_COMMUTE_HEADERS);
    var t = riderTable_(ss, ADMIN_SHEETS.COMMUTE);
    var cU = t.idx['USER_ID'];
    var cD = t.idx['날짜'];
    if (cU === undefined || cD === undefined) {
      return { ok: false, reason: 'SHEET_ERROR', message: '출퇴근_기록 시트 형식을 확인할 수 없습니다.' };
    }
    var rowByKey = {};
    for (var i = 0; i < t.rows.length; i++) {
      var kuid = String(t.rows[i][cU] == null ? '' : t.rows[i][cU]).trim();
      var kdate = riderNormDate_(t.rows[i][cD]);
      if (kuid && kdate) rowByKey[kuid + '|' + kdate] = i + 2;
    }

    var makeRow = function (uid, date, fa, ld, orders) {
      var out = [];
      for (var h = 0; h < t.headers.length; h++) {
        var hd = t.headers[h];
        if (hd === 'USER_ID') out.push(uid);
        else if (hd === '날짜') out.push(date);
        else if (hd === '첫배정') out.push(fa);
        else if (hd === '마지막완료') out.push(ld);
        else if (hd === '완료건수') out.push(orders);
        else out.push('');
      }
      return out;
    };

    var added = 0, updated = 0, skipped = 0;
    var appends = [];
    var seen = {};
    for (var j = 0; j < rows.length; j++) {
      var r = rows[j] || {};
      var uid = String(r.userId == null ? '' : r.userId).trim();
      var date = riderNormDate_(r.date);
      if (!uid || !/^\d{4}-\d{2}-\d{2}$/.test(date)) { skipped++; continue; }
      var key = uid + '|' + date;
      if (seen[key]) { skipped++; continue; }
      seen[key] = true;
      var rec = makeRow(
        uid, date,
        String(r.firstAssign == null ? '' : r.firstAssign).trim(),
        String(r.lastDone == null ? '' : r.lastDone).trim(),
        Math.round(riderNum_(r.orders))
      );
      var rowNum = rowByKey[key];
      if (rowNum) {
        sh.getRange(rowNum, 1, 1, rec.length).setValues([rec]);
        updated++;
      } else {
        appends.push(rec);
        added++;
      }
    }
    if (appends.length) {
      var lastRow = sh.getLastRow();
      var dateCol = cD + 1;
      sh.getRange(lastRow + 1, dateCol, appends.length, 1).setNumberFormat('@');
      sh.getRange(lastRow + 1, 1, appends.length, appends[0].length).setValues(appends);
    }
    try { riderCacheBump_(); } catch (eCache) {}
    return { ok: true, added: added, updated: updated, skipped: skipped, total: rows.length };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: String(err && err.message ? err.message : err) };
  }
}

/* ------------------------------------------------------------------ */
/* 지사 실적 대시보드 스냅샷 업로드 (기존 realtime-upload-key 인증)          */
/*   payload: { key, snapshot: { date, updatedAt, today:{...}, peaks:[...], week:{...} } } */
/* ------------------------------------------------------------------ */

function pushDashboardSnapshot(p) {
  try {
    p = p || {};
    var savedKey = '';
    try {
      savedKey = PropertiesService.getScriptProperties().getProperty('REALTIME_UPLOAD_KEY') || '';
    } catch (e) { savedKey = ''; }
    var given = String(p.key == null ? '' : p.key).trim();
    if (!savedKey || !given || given !== savedKey) {
      return { ok: false, reason: 'UNAUTHORIZED', message: '업로드 키가 올바르지 않습니다.' };
    }
    var snap = p.snapshot;
    if (!snap || typeof snap !== 'object' || Object.prototype.toString.call(snap) === '[object Array]') {
      return { ok: false, reason: 'NO_SNAPSHOT', message: 'snapshot 객체가 필요합니다.' };
    }
    var json = JSON.stringify(snap);
    if (json.length > 45000) return { ok: false, reason: 'TOO_LARGE', message: '스냅샷이 너무 큽니다.' };

    var now = adminNowText_();
    var ss = adminSs_();
    var sh = adminEnsureHeader_(ss, ADMIN_SHEETS.DASHBOARD, ADMIN_DASHBOARD_HEADERS);
    var t = riderTable_(ss, ADMIN_SHEETS.DASHBOARD);
    var cK = t.idx['KEY'], cV = t.idx['VALUE'];
    if (cK === undefined || cV === undefined) {
      return { ok: false, reason: 'SHEET_ERROR', message: '지사_대시보드 시트 형식을 확인할 수 없습니다.' };
    }
    var rowNum = -1;
    for (var i = 0; i < t.rows.length; i++) {
      if (String(t.rows[i][cK] == null ? '' : t.rows[i][cK]).trim() === 'snapshot') { rowNum = i + 2; break; }
    }
    var out = [];
    for (var h = 0; h < t.headers.length; h++) {
      var hd = t.headers[h];
      if (hd === 'KEY') out.push('snapshot');
      else if (hd === 'VALUE') out.push(json);
      else if (hd === 'UPDATED_AT') out.push(now);
      else out.push('');
    }
    if (rowNum > 0) {
      sh.getRange(rowNum, cV + 1).setNumberFormat('@');
      sh.getRange(rowNum, 1, 1, out.length).setValues([out]);
    } else {
      var lastRow = Math.max(1, sh.getLastRow());
      sh.getRange(lastRow + 1, cV + 1).setNumberFormat('@');
      sh.getRange(lastRow + 1, 1, 1, out.length).setValues([out]);
    }
    // v22: Supabase 미러(지사_대시보드 스냅샷) — 실패해도 본업은 성공
    try { if (typeof sbxMirrorDashboardRow_ === 'function') sbxMirrorDashboardRow_('snapshot', snap, now); } catch (eSbx) {}
    try { riderCacheBump_(); } catch (eCache) {}
    return { ok: true, savedAt: now, updatedAt: snap.updatedAt || '', date: snap.date || '' };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: String(err && err.message ? err.message : err) };
  }
}

/* ------------------------------------------------------------------ */
/* v14: 실시간_현황 아카이브 수동 실행 (기존 realtime-upload-key 인증)       */
/*   payload: { key }  →  archiveOldRealtimeRows() 실행 결과 반환           */
/* ------------------------------------------------------------------ */

function pushArchiveRealtimeRows_(p) {
  try {
    p = p || {};
    var savedKey = '';
    try {
      savedKey = PropertiesService.getScriptProperties().getProperty('REALTIME_UPLOAD_KEY') || '';
    } catch (e) { savedKey = ''; }
    var given = String(p.key == null ? '' : p.key).trim();
    if (!savedKey || !given || given !== savedKey) {
      return { ok: false, reason: 'UNAUTHORIZED', message: '업로드 키가 올바르지 않습니다.' };
    }
    return archiveOldRealtimeRows();
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: String(err && err.message ? err.message : err) };
  }
}

/* ================================================================== */
/* v20 신규: 기사관리 탭 — 활성상태 · 벤더_명령큐 · 기사_접속로그            */
/*   (시트: 기사_활성상태 / 벤더_명령큐 / 기사_접속로그 — RiderWebApp v25 와 공유) */
/* ================================================================== */

function adminFmtPhone_(raw) {
  var d = riderFixPhoneDigits_(raw);
  if (d.length === 11) return d.slice(0, 3) + '-' + d.slice(3, 7) + '-' + d.slice(7);
  if (d.length === 10) return d.slice(0, 3) + '-' + d.slice(3, 6) + '-' + d.slice(6);
  return String(raw == null ? '' : raw).trim();
}

/* 기사_활성상태: USER_ID → { active, updatedAt, note, phone, name } */
function adminActiveMap_(ss) {
  var map = {};
  var t = riderTable_(ss, RIDER_ACTIVE_SHEET);
  for (var i = 0; i < t.rows.length; i++) {
    var r = t.rows[i];
    var uid = String(riderCell_(t, r, 'USER_ID')).trim();
    if (!uid) continue;
    map[uid] = {
      active: riderActiveNorm_(riderCell_(t, r, 'ACTIVE')),
      updatedAt: riderNormDateTime_(riderCell_(t, r, 'UPDATED_AT')),
      note: String(riderCell_(t, r, 'NOTE')).trim(),
      phone: riderFixPhoneDigits_(riderCell_(t, r, 'PHONE')),
      name: String(riderCell_(t, r, 'NAME')).trim()
    };
  }
  return map;
}

/* 기사_접속로그: USER_ID → { lastSeen, lastEvent, count } */
function adminAccessLogMap_(ss) {
  var map = {};
  var t = riderTable_(ss, RIDER_ACCESS_LOG_SHEET);
  for (var i = 0; i < t.rows.length; i++) {
    var r = t.rows[i];
    var uid = String(riderCell_(t, r, 'USER_ID')).trim();
    if (!uid) continue;
    var ts = riderNormDateTime_(riderCell_(t, r, 'TIMESTAMP'));
    var ev = String(riderCell_(t, r, 'EVENT')).trim().toUpperCase();
    var cur = map[uid];
    if (!cur) cur = map[uid] = { lastSeen: '', lastEvent: '', count: 0 };
    cur.count++;
    if (ts && (!cur.lastSeen || ts > cur.lastSeen)) { cur.lastSeen = ts; cur.lastEvent = ev; }
  }
  return map;
}

/* 벤더_명령큐 최근 N건 (최신순) */
function adminMgmtCommands_(ss, maxRows) {
  var t = riderTable_(ss, VENDOR_CMD_SHEET);
  var out = [];
  for (var i = 0; i < t.rows.length; i++) {
    var c = riderVendorCmdRow_(t.rows[i], i, t.idx);
    if (!c.id) continue;
    c._i = i;
    out.push(c);
  }
  out.sort(function (x, y) {
    if (x.createdAt < y.createdAt) return 1;
    if (x.createdAt > y.createdAt) return -1;
    return y._i - x._i;
  });
  return out.slice(0, maxRows || 20).map(function (x) {
    return {
      id: x.id, createdAt: x.createdAt, requestedBy: x.requestedBy, type: x.type,
      riderName: x.riderName, phone: x.phone, targetActive: x.targetActive,
      branch: x.branch, role: x.role, note: x.note, status: x.status,
      updatedAt: x.updatedAt, message: x.message
    };
  });
}

/* 관리자용 기사관리 목록: 전체 기사(연락처 ∪ 기사_활성상태) + active(ON/OFF/미확인) + 최근 접속 시각 + 최근 명령 20건 */
function adminListRidersMgmt(adminId, pin) {
  try {
    var auth = adminAuth_(adminId, pin);
    if (!auth.ok) return auth;
    var ss = adminSs_();
    var contacts = adminContactsMap_(ss);
    var activeMap = adminActiveMap_(ss);
    var logMap = adminAccessLogMap_(ss);
    var usersT = riderTable_(ss, ADMIN_SHEETS.USERS);
    var usersByUid = {};
    usersT.rows.forEach(function (r) {
      var uid = String(riderCell_(usersT, r, 'USER_ID')).trim();
      if (!uid) return;
      var role0 = String(riderCell_(usersT, r, 'ROLE')).trim().toUpperCase();
      if (role0.indexOf('ADMIN') >= 0) return; // 관리자 계정 제외
      usersByUid[uid] = r;
    });

    var seen = {};
    var uids = [];
    Object.keys(contacts).forEach(function (u) { if (!seen[u]) { seen[u] = true; uids.push(u); } });
    Object.keys(activeMap).forEach(function (u) { if (!seen[u]) { seen[u] = true; uids.push(u); } });

    var riders = uids.map(function (uid) {
      var cinfo = contacts[uid] || null;
      var act = activeMap[uid] || null;
      var ur = usersByUid[uid] || null;
      var lg = logMap[uid] || null;
      var name = (ur ? String(riderCell_(usersT, ur, 'NAME')).trim() : '') ||
                 (cinfo ? cinfo.name : '') || (act ? act.name : '') || adminNameFromUid_(uid);
      var phoneRaw = (cinfo && cinfo.phone) || (act && act.phone) || '';
      return {
        userId: uid,
        name: name,
        phone: adminFmtPhone_(phoneRaw),
        active: act ? act.active : '',
        activeUpdatedAt: act ? act.updatedAt : '',
        lastSeen: lg ? lg.lastSeen : '',
        lastEvent: lg ? lg.lastEvent : '',
        accessCount: lg ? lg.count : 0,
        registration: ur ? 'REGISTERED' : 'NONE',
        needsInit: ur ? String(riderCell_(usersT, ur, 'PIN_HASH')).trim() === '' : true
      };
    });
    riders.sort(function (x, y) { return x.name < y.name ? -1 : (x.name > y.name ? 1 : 0); });

    var counts = { all: riders.length, on: 0, off: 0, unknown: 0 };
    riders.forEach(function (x) {
      if (x.active === 'ON') counts.on++;
      else if (x.active === 'OFF') counts.off++;
      else counts.unknown++;
    });

    return {
      ok: true,
      admin: adminPublic_(auth),
      riders: riders,
      commands: adminMgmtCommands_(ss, 20),
      counts: counts,
      generatedAt: adminNowText_()
    };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: '기사 관리 정보를 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

/* 같은 휴대폰번호가 이미 기사 명단(연락처·기사_활성상태)에 있는지 — 있으면 그 이름 반환 */
function adminRiderExistsByPhone_(ss, phone) {
  var target = riderDigitsPhone_(phone);
  if (!target) return '';
  var contacts = adminContactsMap_(ss);
  var keys = Object.keys(contacts);
  for (var i = 0; i < keys.length; i++) {
    if (riderDigitsPhone_(contacts[keys[i]].phone) === target) return contacts[keys[i]].name || keys[i];
  }
  var t = riderTable_(ss, RIDER_ACTIVE_SHEET);
  for (var k = 0; k < t.rows.length; k++) {
    if (riderDigitsPhone_(riderCell_(t, t.rows[k], 'PHONE')) === target) {
      return String(riderCell_(t, t.rows[k], 'NAME')).trim() || String(riderCell_(t, t.rows[k], 'USER_ID')).trim();
    }
  }
  return '';
}

/* 관리자용: 벤더 명령 등록 (TOGGLE_ACTIVE / ADD_RIDER) → PENDING 행 생성 */
function adminCreateVendorCommand(adminId, pin, data) {
  try {
    var auth = adminAuth_(adminId, pin);
    if (!auth.ok) return auth;
    data = data || {};
    var type = String(data.type == null ? '' : data.type).trim().toUpperCase();
    if (type !== 'TOGGLE_ACTIVE' && type !== 'ADD_RIDER') {
      return { ok: false, reason: 'BAD_TYPE', message: '알 수 없는 요청 종류입니다.' };
    }
    var riderName = String(data.riderName == null ? '' : data.riderName).replace(/\s+/g, ' ').trim();
    if (!riderName) return { ok: false, reason: 'NO_NAME', message: '기사 이름을 입력해 주세요.' };
    if (riderName.length > 30) return { ok: false, reason: 'BAD_NAME', message: '이름은 30자 이내로 입력해 주세요.' };
    var phone = riderDigitsPhone_(data.phone);
    if (!/^01\d{8,9}$/.test(phone)) {
      return { ok: false, reason: 'BAD_PHONE', message: '휴대폰번호를 숫자만 10~11자리로 입력해 주세요. (예: 01012345678)' };
    }
    var note = String(data.note == null ? '' : data.note).replace(/\s+/g, ' ').trim().slice(0, 200);
    var targetActive = '';
    var branch = '';
    var role = '';
    if (type === 'TOGGLE_ACTIVE') {
      targetActive = riderActiveNorm_(data.targetActive);
      if (!targetActive) return { ok: false, reason: 'BAD_TARGET', message: '전환할 상태(ON/OFF)가 올바르지 않습니다.' };
      branch = String(data.branch == null ? '' : data.branch).trim() || '송파중앙';
      role = '';
    } else {
      branch = String(data.branch == null ? '' : data.branch).trim() || '송파중앙';
      if (branch !== '송파중앙' && branch !== '송파서부') {
        return { ok: false, reason: 'BAD_BRANCH', message: '소속은 송파중앙 또는 송파서부만 선택할 수 있습니다.' };
      }
      role = String(data.role == null ? '' : data.role).trim() || '배달 업무 수행';
      if (role !== '배달 업무 수행' && role !== '현장 운영') {
        return { ok: false, reason: 'BAD_ROLE', message: '역할은 배달 업무 수행 또는 현장 운영만 선택할 수 있습니다.' };
      }
    }

    var ss = adminSs_();
    var sh = riderVendorCmdSheet_(ss);
    var t = riderTable_(ss, VENDOR_CMD_SHEET);
    var cId = t.idx['CMD_ID'], cType = t.idx['TYPE'], cPhone = t.idx['PHONE'], cStatus = t.idx['STATUS'];
    if (cId === undefined || cType === undefined || cPhone === undefined || cStatus === undefined) {
      return { ok: false, reason: 'SHEET_ERROR', message: '벤더_명령큐 시트 형식을 확인할 수 없습니다.' };
    }

    // 같은 기사·같은 종류의 미완료 요청(PENDING/RUNNING)이 있으면 중복 등록 금지
    for (var i = 0; i < t.rows.length; i++) {
      var st = String(t.rows[i][cStatus] == null ? '' : t.rows[i][cStatus]).trim().toUpperCase();
      if (st !== 'PENDING' && st !== 'RUNNING') continue;
      if (String(t.rows[i][cType] == null ? '' : t.rows[i][cType]).trim().toUpperCase() !== type) continue;
      if (riderDigitsPhone_(t.rows[i][cPhone]) === phone) {
        return {
          ok: false, reason: 'DUPLICATE',
          message: st === 'PENDING' ? '이미 처리 대기 중인 요청이 있어요. PC가 처리하면 상태가 바뀝니다.' : 'PC가 처리 중인 요청이 있어요. 잠시만 기다려 주세요.',
          commandId: String(t.rows[i][cId] == null ? '' : t.rows[i][cId]).trim()
        };
      }
    }

    if (type === 'ADD_RIDER') {
      var dupName = adminRiderExistsByPhone_(ss, phone);
      if (dupName) {
        return { ok: false, reason: 'ALREADY_EXISTS', message: '이미 기사 명단에 있는 휴대폰번호예요. (' + dupName + ')' };
      }
    }

    var now = riderNowFull_();
    var uuid = '';
    try { uuid = String(Utilities.getUuid()).replace(/[^0-9A-Za-z]/g, '').toUpperCase(); } catch (eUuid) { uuid = ''; }
    if (uuid.length < 6) uuid = ('000000' + Math.floor(Math.random() * 1679616).toString(36).toUpperCase()).slice(-6);
    var cmdId = 'CMD-' + Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyyMMdd-HHmmss') + '-' + uuid.slice(0, 6);

    var rec = [cmdId, now, auth.adminId, type, riderName, phone, targetActive, branch, role, note, 'PENDING', now, ''];
    var lr = sh.getLastRow();
    // v25b: 시각·전화번호가 숫자/날짜 값으로 바뀌지 않게 행 전체를 텍스트 서식으로 쓰기
    sh.getRange(lr + 1, 1, 1, VENDOR_CMD_HEADERS.length).setNumberFormat('@');
    sh.getRange(lr + 1, 1, 1, VENDOR_CMD_HEADERS.length).setValues([rec]);
    // v22: Supabase 미러(벤더_명령큐) — 실패해도 본업은 성공
    try { if (typeof sbxMirrorVendorCommands_ === 'function') sbxMirrorVendorCommands_(ss); } catch (eSbx) {}
    try { riderCacheBump_(); } catch (eC) {}

    return {
      ok: true,
      command: {
        id: cmdId, createdAt: now, requestedBy: auth.adminId, type: type, riderName: riderName,
        phone: phone, targetActive: targetActive, branch: branch, role: role, note: note,
        status: 'PENDING', updatedAt: now, message: ''
      },
      message: '요청을 등록했어요. PC가 처리하면 상태가 바뀝니다.'
    };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: String(err && err.message ? err.message : err) };
  }
}

/* 관리자용: 기사 접속 로그 최근 20건 (최신순) */
function adminGetRiderAccessLogs(adminId, pin, riderId) {
  try {
    var auth = adminAuth_(adminId, pin);
    if (!auth.ok) return auth;
    var rid = String(riderId == null ? '' : riderId).trim();
    if (!rid) return { ok: false, reason: 'NO_RIDER', message: '기사 아이디가 필요합니다.' };
    var ss = adminSs_();
    var t = riderTable_(ss, RIDER_ACCESS_LOG_SHEET);
    var logs = [];
    for (var i = 0; i < t.rows.length; i++) {
      var r = t.rows[i];
      if (String(riderCell_(t, r, 'USER_ID')).trim() !== rid) continue;
      logs.push({
        timestamp: riderNormDateTime_(riderCell_(t, r, 'TIMESTAMP')),
        eventType: String(riderCell_(t, r, 'EVENT')).trim().toUpperCase() || 'APP_OPEN',
        appVersion: String(riderCell_(t, r, 'APP_VER')).trim(),
        userAgentShort: String(riderCell_(t, r, 'DEVICE')).trim(),
        _i: i
      });
    }
    var total = logs.length;
    logs.sort(function (x, y) {
      if (x.timestamp < y.timestamp) return 1;
      if (x.timestamp > y.timestamp) return -1;
      return y._i - x._i;
    });
    var out = logs.slice(0, 20).map(function (x) {
      return { timestamp: x.timestamp, eventType: x.eventType, appVersion: x.appVersion, userAgentShort: x.userAgentShort };
    });
    return { ok: true, riderId: rid, logs: out, total: total };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: '접속 기록을 불러오지 못했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}
