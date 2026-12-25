/**
 * 팀어택 정산 관리자용 (관리자·슈퍼관리자 전용 PWA) 백엔드 — Google Apps Script
 * - 기존 기사용 RiderWebApp.gs(lookupRider / getRiderHome / ... ) 동작은 그대로 유지
 * - RiderWebApp.gs 의 doPost(e) 에서 admin* 액션만 adminApiDispatch_ 로 분기
 * - 모든 admin* 액션은 요청마다 adminId + adminPin 을 ADMINS 시트에서 서버 검증한다
 * - 시트 컬럼: ADMINS(USER_ID, NAME, ROLE, PIN_HASH, IS_ACTIVE, NOTE)
 *             USERS(USER_ID, NAME, ROLE, PIN_HASH, IS_BLOCKED, FAIL_COUNT, IS_LOCKED, UPDATED_AT)
 */

var ADMIN_SS_ID = '1-nDfd_UjeMnsxY4AZ-qZPgKWJjdFdefUU5aa6q7qt2E';

var ADMIN_SHEETS = {
  ADMINS: 'ADMINS',
  USERS: 'USERS',
  SUMMARY: 'SUMMARY',
  WEEKLY_STATS: '주간_실적',
  WEEKLY_RANKING: '주간_랭킹',
  DAILY_DEDUCT: '일정산_차감',
  REALTIME: '실시간_현황'
};

var ADMIN_API_ACTIONS = [
  'adminLookup', 'adminSetInitialPin', 'adminLogin',
  'adminListRiders', 'adminGetRiderDetail',
  'adminResetRiderPin', 'adminToggleRiderLock',
  'adminListAdmins', 'adminAddAdmin', 'adminToggleAdminActive', 'adminResetAdminPin'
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
/* 관리자 인증 (요청마다 ADMINS 시트에서 검증)                            */
/* ------------------------------------------------------------------ */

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
  if (role !== 'ADMIN' && role !== 'SUPER_ADMIN') {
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
  if (savedPin !== pinStr) return { ok: false, reason: 'WRONG_PIN', message: 'PIN이 일치하지 않습니다. 다시 확인해 주세요.' };

  var name = cName !== undefined ? String(row[cName] == null ? '' : row[cName]).trim() : '';
  return { ok: true, adminId: aid, role: role, name: name || aid, rowIndex: rowIndex };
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
    if (role !== 'ADMIN' && role !== 'SUPER_ADMIN') {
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
    if (!/^\d{4,12}$/.test(p)) return { ok: false, reason: 'INVALID_PIN', message: 'PIN은 숫자 4자리 이상으로 입력해 주세요.' };
    if (p !== pc) return { ok: false, reason: 'PIN_MISMATCH', message: 'PIN 확인이 일치하지 않습니다.' };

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
    if (role !== 'ADMIN' && role !== 'SUPER_ADMIN') {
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
    sh.getRange(rowNum, cPin + 1).setNumberFormat('@').setValue(p);
    return { ok: true, adminId: aid };
  } catch (err) {
    return { ok: false, reason: 'ERROR', message: 'PIN 설정 중 오류가 발생했습니다. 잠시 후 다시 시도해 주세요.' };
  }
}

/* ------------------------------------------------------------------ */
/* 지사 요약 + 실시간_현황 색인                                          */
/* ------------------------------------------------------------------ */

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
  var today = { date: baseDate, driving: 0, completed: 0, cancelled: 0 };
  Object.keys(latestByUserDay).forEach(function (k) {
    var it = latestByUserDay[k];
    var u = byUser[it.uid];
    if (!u) u = byUser[it.uid] = { today: null, week: { done: 0, cancel: 0, days: 0, period: '' } };
    if (it.date === baseDate) {
      u.today = { done: doneVal(it.row), cancel: cancelVal(it.row), at: it.atText };
      today.driving += 1;
      today.completed += u.today.done;
      today.cancelled += u.today.cancel;
    }
    if (weekStart && it.date >= weekStart && it.date <= weekEnd) {
      u.week.done += doneVal(it.row);
      u.week.cancel += cancelVal(it.row);
      u.week.days += 1;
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
  var totalRiders = 0, blockedRiders = 0, needsInitRiders = 0;
  usersT.rows.forEach(function (r) {
    var uid = String(riderCell_(usersT, r, 'USER_ID')).trim();
    if (!uid) return;
    var role = String(riderCell_(usersT, r, 'ROLE')).trim().toUpperCase();
    if (role.indexOf('ADMIN') >= 0) return; // 관리자 계정은 기사 수에서 제외
    totalRiders++;
    if (riderIsTrue_(riderCell_(usersT, r, 'IS_BLOCKED'))) blockedRiders++;
    if (String(riderCell_(usersT, r, 'PIN_HASH')).trim() === '') needsInitRiders++;
  });

  var deductT = riderTable_(ss, ADMIN_SHEETS.DAILY_DEDUCT);
  var dedRiders = {};
  var deductCount = 0, deductTotal = 0;
  deductT.rows.forEach(function (r) {
    var nm = String(riderCell_(deductT, r, '성함')).trim();
    var amt = Math.round(riderNum_(riderCell_(deductT, r, '금액')));
    if (!nm || !amt) return;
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
    var ss = adminSs_();
    var rt = adminRealtimeIndex_(ss);
    return {
      ok: true,
      admin: adminPublic_(auth),
      summary: adminDistrictSummary_(ss, rt),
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

    var ss = adminSs_();
    var rt = adminRealtimeIndex_(ss);
    var usersT = riderTable_(ss, ADMIN_SHEETS.USERS);
    var statsT = riderTable_(ss, ADMIN_SHEETS.WEEKLY_STATS);
    var deductT = riderTable_(ss, ADMIN_SHEETS.DAILY_DEDUCT);
    var sumT = riderTable_(ss, ADMIN_SHEETS.SUMMARY);
    var sortMap = riderWeekSortMap_(ss);

    var dedByUser = {};
    deductT.rows.forEach(function (r) {
      var nm = String(riderCell_(deductT, r, '성함')).trim();
      var amt = Math.round(riderNum_(riderCell_(deductT, r, '금액')));
      if (!nm || !amt) return;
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

    var riders = [];
    usersT.rows.forEach(function (r) {
      var uid = String(riderCell_(usersT, r, 'USER_ID')).trim();
      if (!uid) return;
      var role = String(riderCell_(usersT, r, 'ROLE')).trim().toUpperCase();
      if (role.indexOf('ADMIN') >= 0) return; // 관리자 계정은 기사 목록에서 제외
      var rtu = rt.byUser[uid] || null;
      var st = statsByUser[uid] || null;
      var dd = dedByUser[uid] || null;
      var ls = latestSum[uid] || null;
      riders.push({
        userId: uid,
        name: String(riderCell_(usersT, r, 'NAME')).trim(),
        role: role || 'RIDER',
        blocked: riderIsTrue_(riderCell_(usersT, r, 'IS_BLOCKED')),
        locked: riderIsTrue_(riderCell_(usersT, r, 'IS_LOCKED')),
        needsInit: String(riderCell_(usersT, r, 'PIN_HASH')).trim() === '',
        today: rtu && rtu.today ? rtu.today : null,
        week: rtu ? rtu.week : { done: 0, cancel: 0, days: 0, period: '' },
        weekly: st,
        deductCount: dd ? dd.count : 0,
        deductAmount: dd ? dd.amount : 0,
        latestWeek: ls ? ls.weekLabel : '',
        latestPayout: ls ? ls.payout : null
      });
    });

    return {
      ok: true,
      admin: adminPublic_(auth),
      summary: adminDistrictSummary_(ss, rt),
      riders: riders,
      generatedAt: adminNowText_()
    };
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
    return {
      weekLabel: w.weekLabel,
      title: w.weekLabel + ' 정산서',
      totalOrders: w.totalOrders,
      cancelCount: w.cancelCount,
      totalSettlement: w.totalSettlement,
      totalPayout: w.totalPayout,
      pdfViewUrl: w.pdfViewUrl,
      pdfDownloadUrl: w.pdfDownloadUrl
    };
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
    var found = riderFindUser_(usersT, uid);
    if (found && found.error) return { ok: false, reason: 'SHEET_ERROR', message: '기사 정보를 확인할 수 없습니다.' };
    if (!found) return { ok: false, reason: 'NOT_FOUND', message: '등록된 기사가 없습니다.' };

    var c = found.cols;
    var row = found.row;
    var role = c.role !== undefined ? String(row[c.role] == null ? '' : row[c.role]).trim().toUpperCase() : 'RIDER';
    var user = {
      userId: uid,
      name: usersT.idx['NAME'] !== undefined ? String(row[usersT.idx['NAME']] == null ? '' : row[usersT.idx['NAME']]).trim() : '',
      role: role || 'RIDER',
      blocked: c.blocked !== undefined && riderIsTrue_(row[c.blocked]),
      locked: c.locked !== undefined && riderIsTrue_(row[c.locked]),
      needsInit: String(row[c.pin] == null ? '' : row[c.pin]).trim() === ''
    };

    var home = riderBuildHome_(ss, uid);
    var deductions = riderDeductItems_(ss, uid);
    var weeks = adminSummaryWeeks_(ss, uid);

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
    if (role !== 'ADMIN' && role !== 'SUPER_ADMIN') {
      return { ok: false, reason: 'BAD_ROLE', message: '권한은 ADMIN 또는 SUPER_ADMIN만 선택할 수 있습니다.' };
    }
    if (apin && !/^\d{4,12}$/.test(apin)) {
      return { ok: false, reason: 'INVALID_PIN', message: 'PIN은 숫자 4자리 이상으로 입력해 주세요.' };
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
    if (t.idx['PIN_HASH'] !== undefined) out[t.idx['PIN_HASH']] = apin;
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
