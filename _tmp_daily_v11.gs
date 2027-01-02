const DAILY_SETTLEMENT_CFG = {
  FOLDER_ID: '1KOcM2HCtGgJbaY_C9mlT-RM18-EuSRqH',
  DONE_SHEET: '일정산_완료',
  DEDUCT_SHEET: '일정산_차감',
  DONE_HEADERS: ['기준일', '성함', '완료건수', '업로드일시'],
  DEDUCT_HEADERS: ['기준일', '주문일자', '축약형ID', '성함', '구분', '스토어명', '배정시간', '메뉴가', '배달비', '금액', '업로드일시'],
  COMMUTE_SHEET: '출퇴근_기록',
  COMMUTE_HEADERS: ['USER_ID', '날짜', '첫배정', '마지막완료', '완료건수']
};

function runDailySettlementFromDriveExcel() {
  const ui = SpreadsheetApp.getUi();
  try {
    const res = syncDailySettlementFromDriveExcel_();
    if (!res.ok) {
      ui.alert('일정산 반영 중단', res.message, ui.ButtonSet.OK);
      return;
    }
    ui.alert(
      '일정산 반영 완료',
      '파일: ' + res.fileName +
        '\n기준일: ' + res.baseDate +
        '\n완료건수: ' + res.doneCount + '명 (합계 ' + res.totalOrders + '건)' +
        '\n차감내역: ' + res.deductCount + '건',
      ui.ButtonSet.OK
    );
  } catch (err) {
    ui.alert('일정산 오류', String(err && err.message ? err.message : err), ui.ButtonSet.OK);
    throw err;
  }
}

function syncDailySettlementFromDriveExcel_() {
  const folder = DriveApp.getFolderById(DAILY_SETTLEMENT_CFG.FOLDER_ID);
  const files = folder.getFilesByType(MimeType.MICROSOFT_EXCEL);
  let latestFile = null;
  while (files.hasNext()) {
    const f = files.next();
    if (!latestFile || f.getLastUpdated() > latestFile.getLastUpdated()) {
      latestFile = f;
    }
  }
  if (!latestFile) {
    return { ok: false, message: '일정산 폴더에 .xlsx 파일이 없습니다.' };
  }

  const blob = latestFile.getBlob();
  const converted = Drive.Files.create(
    { name: '[임시변환_일정산] ' + latestFile.getName(), mimeType: MimeType.GOOGLE_SHEETS },
    blob
  );
  const tempSsId = converted.id;

  try {
    const srcSs = SpreadsheetApp.openById(tempSsId);
    const srcTz = srcSs.getSpreadsheetTimeZone() || 'Asia/Seoul';
    const summarySh = srcSs.getSheetByName('종합');
    if (!summarySh) {
      return { ok: false, message: '종합 시트를 찾을 수 없습니다.' };
    }
    const baseDate = extractDailyBaseDate_(latestFile.getName(), summarySh.getRange('B4').getValue());
    const nowText = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss');

    const summaryValues = summarySh.getDataRange().getValues();
    const doneRows = [];
    let totalOrders = 0;
    for (let i = 13; i < summaryValues.length; i++) {
      const row = summaryValues[i];
      const name = String(row[2] || '').trim();
      if (!name) continue;
      const orders = Number(row[5]) || 0;
      totalOrders += orders;
      doneRows.push([baseDate, name, orders, nowText]);
    }

    const deductSh = srcSs.getSheetByName('차감내역');
    const deductRows = [];
    if (deductSh) {
      const deductValues = deductSh.getDataRange().getValues();
      for (let i = 10; i < deductValues.length; i++) {
        const row = deductValues[i];
        const orderId = String(row[2] || '').trim();
        const name = String(row[3] || '').trim();
        if (!orderId && !name) continue;
        deductRows.push([
          baseDate,
          formatDailyDate_(row[1], 'yyyy-MM-dd', srcTz),
          orderId,
          name,
          String(row[4] || '').trim(),
          String(row[5] || '').trim(),
          formatDailyDate_(row[6], 'yyyy-MM-dd HH:mm:ss', srcTz),
          Number(row[7]) || 0,
          Number(row[8]) || 0,
          Number(row[9]) || 0,
          nowText
        ]);
      }
    }

    const dstSs = SpreadsheetApp.getActiveSpreadsheet();
    replaceRowsByBaseDate_(dstSs, DAILY_SETTLEMENT_CFG.DONE_SHEET, DAILY_SETTLEMENT_CFG.DONE_HEADERS, baseDate, doneRows);
    replaceRowsByBaseDate_(dstSs, DAILY_SETTLEMENT_CFG.DEDUCT_SHEET, DAILY_SETTLEMENT_CFG.DEDUCT_HEADERS, baseDate, deductRows);
    const commuteCount = updateCommuteFromDailySs_(dstSs, srcSs, baseDate, srcTz);
    rebuildWeeklyStatsAndRanking_(dstSs);
    // 2027-01-02 v1.1: 일정산에 새로 나온 기사를 USERS(원본)+Supabase riders 에 자동 등록
    try { if (typeof sbxEnsureUsersFromLiveAndDaily_ === 'function') sbxEnsureUsersFromLiveAndDaily_(dstSs, {}); } catch (eAuto) {}

    return {
      ok: true,
      fileName: latestFile.getName(),
      baseDate: baseDate,
      doneCount: doneRows.length,
      totalOrders: totalOrders,
      deductCount: deductRows.length,
      commuteCount: commuteCount
    };
  } finally {
    DriveApp.getFileById(tempSsId).setTrashed(true);
  }
}

function replaceRowsByBaseDate_(ss, sheetName, headers, baseDate, newRows) {
  let sh = ss.getSheetByName(sheetName);
  if (!sh) {
    sh = ss.insertSheet(sheetName);
  }
  const existing = sh.getDataRange().getValues();
  const kept = [];
  if (existing.length > 1) {
    for (let i = 1; i < existing.length; i++) {
      const d = formatDailyDate_(existing[i][0], 'yyyy-MM-dd');
      if (d && d !== baseDate) {
        kept.push(existing[i].slice(0, headers.length));
      }
    }
  }
  sh.clearContents();
  sh.getRange(1, 1, 1, headers.length).setValues([headers]);
  const allRows = kept.concat(newRows);
  if (allRows.length > 0) {
    sh.getRange(2, 1, allRows.length, headers.length).setValues(allRows);
  }
}

function extractDailyBaseDate_(fileName, cellVal) {
  const m = String(fileName || '').match(/(20\d{2})(\d{2})(\d{2})/);
  if (m) return m[1] + '-' + m[2] + '-' + m[3];
  return formatDailyDate_(cellVal, 'yyyy-MM-dd');
}

function formatDailyDate_(val, pattern, tz) {
  if (!val) return '';
  if (Object.prototype.toString.call(val) === '[object Date]' && !isNaN(val.getTime())) {
    return Utilities.formatDate(val, tz || 'Asia/Seoul', pattern);
  }
  const s = String(val).trim();
  const m = s.match(/(20\d{2})[-./](\d{1,2})[-./](\d{1,2})/);
  if (m && pattern === 'yyyy-MM-dd') {
    return m[1] + '-' + ('0' + m[2]).slice(-2) + '-' + ('0' + m[3]).slice(-2);
  }
  return s;
}


function rebuildWeeklyStatsFromExistingSheets() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  rebuildWeeklyStatsAndRanking_(ss);
}

function rebuildWeeklyStatsAndRanking_(ss) {
  const doneSh = ss.getSheetByName(DAILY_SETTLEMENT_CFG.DONE_SHEET);
  if (!doneSh) return;
  const doneVals = doneSh.getDataRange().getValues();
  if (doneVals.length <= 1) return;

  const dateSet = {};
  let latestDate = '';
  let latestUpload = '';
  for (let i = 1; i < doneVals.length; i++) {
    const d = formatDailyDate_(doneVals[i][0], 'yyyy-MM-dd');
    if (!d) continue;
    dateSet[d] = true;
    if (d > latestDate) {
      latestDate = d;
      latestUpload = doneVals[i][3] || '';
    }
  }
  if (!latestDate) return;

  const latestDt = parseYmd_(latestDate);
  const dow = latestDt.getDay(); // 0=Sun..6=Sat, Wed=3
  const daysSinceWed = (dow + 4) % 7;
  const curStartDt = addDays_(latestDt, -daysSinceWed);
  const prevStartDt = addDays_(curStartDt, -7);
  const prevEndDt = addDays_(latestDt, -7);

  const curStart = formatYmd_(curStartDt);
  const prevStart = formatYmd_(prevStartDt);
  const prevEnd = formatYmd_(prevEndDt);

  const curDates = Object.keys(dateSet).filter(function(d) { return d >= curStart && d <= latestDate; }).sort();
  const hasPrev = Object.keys(dateSet).some(function(d) { return d >= prevStart && d <= prevEnd; });

  const minCurDate = curDates.length > 0 ? curDates[0] : latestDate;
  const periodLabel = (minCurDate === latestDate)
    ? toDotDate_(latestDate)
    : toDotDate_(minCurDate) + '~' + toShortDotDate_(latestDate);
  const uploadDot = latestUpload ? toDotDate_(formatDailyDate_(latestUpload, 'yyyy-MM-dd', 'Asia/Seoul')) : toDotDate_(latestDate);

  const curTotals = {};
  const prevTotals = {};
  for (let i = 1; i < doneVals.length; i++) {
    const d = formatDailyDate_(doneVals[i][0], 'yyyy-MM-dd');
    const name = String(doneVals[i][1] || '').trim();
    const cnt = Number(doneVals[i][2]) || 0;
    if (!d || !name) continue;
    if (d >= curStart && d <= latestDate) {
      curTotals[name] = (curTotals[name] || 0) + cnt;
    } else if (d >= prevStart && d <= prevEnd) {
      prevTotals[name] = (prevTotals[name] || 0) + cnt;
    }
  }

  const deductCounts = {};
  const deductSh = ss.getSheetByName(DAILY_SETTLEMENT_CFG.DEDUCT_SHEET);
  if (deductSh) {
    const dVals = deductSh.getDataRange().getValues();
    for (let i = 1; i < dVals.length; i++) {
      const baseD = formatDailyDate_(dVals[i][0], 'yyyy-MM-dd');
      const name = String(dVals[i][3] || '').trim();
      if (!name) continue;
      if (baseD >= curStart && baseD <= latestDate) {
        deductCounts[name] = (deductCounts[name] || 0) + 1;
      }
    }
  }

  const userSet = {};
  Object.keys(curTotals).forEach(function(k) { userSet[k] = true; });
  Object.keys(deductCounts).forEach(function(k) { userSet[k] = true; });

  const statsRows = Object.keys(userSet).sort().map(function(user) {
    const curCnt = curTotals[user] || 0;
    const prevCnt = prevTotals[user] || 0;
    let diffText = '전주 비교 대기';
    if (hasPrev) {
      const diff = curCnt - prevCnt;
      diffText = diff > 0 ? ('▲ +' + diff + '건') : (diff < 0 ? ('▼ ' + diff + '건') : '변동 없음');
    }
    const dc = deductCounts[user] || 0;
    const dText = dc > 0 ? ('차감 ' + dc + '건 확인 필요 · 소명이 필요하면 관리자에게 문의 부탁드립니다.') : '';
    return [user, periodLabel, curCnt, hasPrev ? prevCnt : '', diffText, uploadDot, dc, dText];
  });

  let statsSh = ss.getSheetByName('주간_실적');
  if (!statsSh) statsSh = ss.insertSheet('주간_실적');
  statsSh.clearContents();
  const statsHeaders = ['USER_ID', '기간표시', '이번주완료', '전주완료', '대비표시', '업로드일시', '차감건수', '차감표시'];
  statsSh.getRange(1, 1, 1, statsHeaders.length).setValues([statsHeaders]);
  if (statsRows.length > 0) {
    statsSh.getRange(2, 1, statsRows.length, statsHeaders.length).setValues(statsRows);
  }

  const ranked = Object.keys(curTotals)
    .map(function(k) { return curTotals[k]; })
    .sort(function(a, b) { return b - a; })
    .slice(0, 5);
  const rankRows = ranked.map(function(cnt, idx) {
    return [idx + 1, (idx + 1) + '위 · ' + cnt + '건', cnt, periodLabel, uploadDot];
  });

  let rankSh = ss.getSheetByName('주간_랭킹');
  if (!rankSh) rankSh = ss.insertSheet('주간_랭킹');
  rankSh.clearContents();
  const rankHeaders = ['순위', '순위표시', '완료건수', '기간표시', '업로드일시'];
  rankSh.getRange(1, 1, 1, rankHeaders.length).setValues([rankHeaders]);
  if (rankRows.length > 0) {
    rankSh.getRange(2, 1, rankRows.length, rankHeaders.length).setValues(rankRows);
  }
}

function parseYmd_(s) {
  const p = s.split('-');
  return new Date(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
}

function addDays_(dt, n) {
  const d = new Date(dt.getTime());
  d.setDate(d.getDate() + n);
  return d;
}

function formatYmd_(dt) {
  const y = dt.getFullYear();
  const m = ('0' + (dt.getMonth() + 1)).slice(-2);
  const d = ('0' + dt.getDate()).slice(-2);
  return y + '-' + m + '-' + d;
}

function toDotDate_(ymd) {
  const p = String(ymd || '').split('-');
  if (p.length !== 3) return String(ymd || '');
  return p[0] + '.' + p[1] + '.' + p[2] + '.';
}

function toShortDotDate_(ymd) {
  const p = String(ymd || '').split('-');
  if (p.length !== 3) return String(ymd || '');
  return p[1] + '.' + p[2] + '.';
}

/* ================================================================== */
/* 출퇴근_기록 자동 갱신 (2026-12-29 추가)                                  */
/*   일정산 xlsx '오더별 상세 내역서'에서 기사별 첫 배정시간·마지막 배달시간을 */
/*   뽑아 출퇴근_기록(USER_ID, 날짜, 첫배정, 마지막완료, 완료건수)에 반영한다.  */
/*   (관리자 대시보드 즐겨찾기 카드 '최근 출·퇴근' 이 최신 날짜로 유지된다)     */
/* ================================================================== */

function commuteParseDateTime_(v) {
  if (v === null || v === undefined || v === '') return null;
  if (Object.prototype.toString.call(v) === '[object Date]') return isNaN(v.getTime()) ? null : v;
  let s = String(v).trim().split('.').join('-').split('/').join('-').replace('T', ' ');
  const parts = s.split(' ');
  if (parts.length >= 2) {
    const d = parts[0].split('-');
    const t = parts[1].split(':');
    if (d.length === 3 && t.length >= 2) {
      const y = Number(d[0]), mo = Number(d[1]), da = Number(d[2]);
      const hh = Number(t[0]), mi = Number(t[1]), ss = Number(t[2] || 0);
      if (!isNaN(y) && !isNaN(mo) && !isNaN(da) && !isNaN(hh) && !isNaN(mi)) return new Date(y, mo - 1, da, hh, mi, ss || 0);
    }
  }
  const t2 = s.split(':');
  if (t2.length >= 2) {
    const hh = Number(t2[0]), mi = Number(t2[1]), ss = Number(t2[2] || 0);
    if (!isNaN(hh) && !isNaN(mi)) return new Date(1970, 0, 1, hh, mi, ss || 0);
  }
  return null;
}

function commuteFmtTime_(d, baseDate, tz) {
  if (!d) return '';
  const zone = tz || 'Asia/Seoul';
  const hm = Utilities.formatDate(d, zone, 'HH:mm');
  const vd = Utilities.formatDate(d, zone, 'yyyy-MM-dd');
  const vp = vd.split('-'), bp = String(baseDate || '').split('-');
  if (vp.length !== 3 || bp.length !== 3) return hm;
  const diff = Math.round((Date.UTC(+vp[0], +vp[1] - 1, +vp[2]) - Date.UTC(+bp[0], +bp[1] - 1, +bp[2])) / 86400000);
  if (diff === 0) return hm;
  if (diff === 1) return '익일 ' + hm;
  if (diff === -1) return '전일 ' + hm;
  return Utilities.formatDate(d, zone, 'MM-dd') + ' ' + hm;
}

function buildCommuteRowsFromDailySs_(srcSs, baseDate, srcTz) {
  const ordersSh = srcSs.getSheetByName('오더별 상세 내역서');
  if (!ordersSh) return [];
  const vals = ordersSh.getDataRange().getValues();
  let hi = -1;
  for (let r = 0; r < Math.min(vals.length, 30); r++) {
    const row = vals[r] || [];
    let hasName = false, hasAssign = false, hasDone = false;
    for (let c = 0; c < row.length; c++) {
      const h = String(row[c] == null ? '' : row[c]).trim();
      if (h === '성함') hasName = true;
      else if (h === '배정시간') hasAssign = true;
      else if (h === '배달시간') hasDone = true;
    }
    if (hasName && hasAssign && hasDone) { hi = r; break; }
  }
  if (hi < 0) return [];
  const headers = (vals[hi] || []).map(function (x) { return String(x == null ? '' : x).trim(); });
  const ci = {};
  headers.forEach(function (h, i) { if (h && ci[h] === undefined) ci[h] = i; });
  const cName = ci['성함'], cAssign = ci['배정시간'], cDone = ci['배달시간'];
  if (cName === undefined || cAssign === undefined || cDone === undefined) return [];
  const map = {};
  for (let i = hi + 1; i < vals.length; i++) {
    const rr = vals[i] || [];
    const nm = String(rr[cName] == null ? '' : rr[cName]).trim();
    if (!nm) continue;
    const tAssign = commuteParseDateTime_(rr[cAssign]);
    const tDone = commuteParseDateTime_(rr[cDone]);
    if (!map[nm]) map[nm] = { first: null, last: null, n: 0 };
    const d = map[nm];
    d.n += 1;
    if (tAssign && (!d.first || tAssign.getTime() < d.first.getTime())) d.first = tAssign;
    if (tDone && (!d.last || tDone.getTime() > d.last.getTime())) d.last = tDone;
  }
  const out = [];
  Object.keys(map).sort().forEach(function (nm) {
    const d = map[nm];
    out.push([nm, baseDate, commuteFmtTime_(d.first, baseDate, srcTz), commuteFmtTime_(d.last, baseDate, srcTz), d.n]);
  });
  return out;
}

function updateCommuteFromDailySs_(dstSs, srcSs, baseDate, srcTz) {
  const headers = DAILY_SETTLEMENT_CFG.COMMUTE_HEADERS;
  const newRows = buildCommuteRowsFromDailySs_(srcSs, baseDate, srcTz);
  let sh = dstSs.getSheetByName(DAILY_SETTLEMENT_CFG.COMMUTE_SHEET);
  if (!sh) sh = dstSs.insertSheet(DAILY_SETTLEMENT_CFG.COMMUTE_SHEET);
  const existing = sh.getDataRange().getValues();
  const kept = [];
  if (existing.length > 1) {
    for (let i = 1; i < existing.length; i++) {
      const d = formatDailyDate_(existing[i][1], 'yyyy-MM-dd');
      if (d && d !== baseDate) kept.push(existing[i].slice(0, headers.length));
    }
  }
  sh.clearContents();
  sh.getRange(1, 1, 1, headers.length).setValues([headers]);
  const allRows = kept.concat(newRows);
  if (allRows.length > 0) {
    sh.getRange(2, 2, allRows.length, 3).setNumberFormat('@');
    sh.getRange(2, 1, allRows.length, headers.length).setValues(allRows);
  }
  return newRows.length;
}

function syncAllMissingDailyFromFolder() {
  const dstSs = SpreadsheetApp.getActiveSpreadsheet();
  const folder = DriveApp.getFolderById(DAILY_SETTLEMENT_CFG.FOLDER_ID);
  const doneSh = dstSs.getSheetByName(DAILY_SETTLEMENT_CFG.DONE_SHEET);
  const existingDates = {};
  if (doneSh) {
    const vals = doneSh.getDataRange().getValues();
    for (let i = 1; i < vals.length; i++) {
      const d = formatDailyDate_(vals[i][0], 'yyyy-MM-dd');
      if (d) existingDates[d] = true;
    }
  }
  const files = folder.getFilesByType(MimeType.MICROSOFT_EXCEL);
  const targets = [];
  while (files.hasNext()) {
    const f = files.next();
    const match = String(f.getName() || '').match(/(20\d{2})(\d{2})(\d{2})/);
    const d = match ? (match[1] + '-' + match[2] + '-' + match[3]) : '';
    if (d && !existingDates[d]) targets.push({ file: f, date: d });
  }
  targets.sort(function(a, b) { return a.date < b.date ? -1 : 1; });
  const nowText = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd HH:mm:ss');
  const synced = [];
  targets.forEach(function(item) {
    const converted = Drive.Files.create(
      { name: '[임시변환_일정산] ' + item.file.getName(), mimeType: MimeType.GOOGLE_SHEETS },
      item.file.getBlob()
    );
    const tempSsId = converted.id;
    try {
      const srcSs = SpreadsheetApp.openById(tempSsId);
      const srcTz = srcSs.getSpreadsheetTimeZone() || 'Asia/Seoul';
      const summarySh = srcSs.getSheetByName('종합');
      if (!summarySh) return;
      const baseDate = extractDailyBaseDate_(item.file.getName(), summarySh.getRange('B4').getValue());
      const summaryValues = summarySh.getDataRange().getValues();
      const doneRows = [];
      let totalOrders = 0;
      for (let i = 13; i < summaryValues.length; i++) {
        const name = String(summaryValues[i][2] || '').trim();
        if (!name) continue;
        const orders = Number(summaryValues[i][5]) || 0;
        totalOrders += orders;
        doneRows.push([baseDate, name, orders, nowText]);
      }
      const deductSh = srcSs.getSheetByName('차감내역');
      const deductRows = [];
      if (deductSh) {
        const deductValues = deductSh.getDataRange().getValues();
        for (let i = 10; i < deductValues.length; i++) {
          const row = deductValues[i];
          const orderId = String(row[2] || '').trim();
          const name = String(row[3] || '').trim();
          if (!orderId && !name) continue;
          deductRows.push([
            baseDate,
            formatDailyDate_(row[1], 'yyyy-MM-dd', srcTz),
            orderId,
            name,
            String(row[4] || '').trim(),
            String(row[5] || '').trim(),
            formatDailyDate_(row[6], 'yyyy-MM-dd HH:mm:ss', srcTz),
            Number(row[7]) || 0,
            Number(row[8]) || 0,
            Number(row[9]) || 0,
            nowText
          ]);
        }
      }
      replaceRowsByBaseDate_(dstSs, DAILY_SETTLEMENT_CFG.DONE_SHEET, DAILY_SETTLEMENT_CFG.DONE_HEADERS, baseDate, doneRows);
      replaceRowsByBaseDate_(dstSs, DAILY_SETTLEMENT_CFG.DEDUCT_SHEET, DAILY_SETTLEMENT_CFG.DEDUCT_HEADERS, baseDate, deductRows);
      const commuteCount = updateCommuteFromDailySs_(dstSs, srcSs, baseDate, srcTz);
      synced.push(baseDate + ':' + doneRows.length + '/' + totalOrders + '/' + deductRows.length + ' c=' + commuteCount);
    } finally {
      DriveApp.getFileById(tempSsId).setTrashed(true);
    }
  });
  rebuildWeeklyStatsAndRanking_(dstSs);
  // 2027-01-02 v1.1: 일정산에 새로 나온 기사를 USERS(원본)+Supabase riders 에 자동 등록
  try { if (typeof sbxEnsureUsersFromLiveAndDaily_ === 'function') sbxEnsureUsersFromLiveAndDaily_(dstSs, {}); } catch (eAuto) {}
  Logger.log('SYNCED_MISSING=' + synced.join(', '));
}
