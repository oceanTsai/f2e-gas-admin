/**
 * 規格小幫手使用紀錄試算表（psbUsageSheet）
 *
 * 綁在「規格小幫手使用紀錄」試算表上的容器綁定指令碼。按「手動更新」或每月觸發器時：
 *   1. 對 augma 發 repository_dispatch（psb-usage-export），帶 request_id 與擷取區間
 *   2. 每分鐘查一次那個 run 跑完沒（靠 run-name 裡的 request_id 找到自己那一次）
 *   3. 跑完就下載 artifact（result.json），以「代碼」去重後附加到「事件」「題目」兩張表
 *   4. 更新「狀態」表、刪掉每分鐘的檢查觸發器
 *
 * ── 為什麼是 GAS 去拿，不是 Actions 推過來 ─────────────────────────────
 * 公司 GWS 的 GAS 不能部署成「任何人」可呼叫，GitHub Actions 沒有登入、POST 不進來。
 * 所以這支不開 doPost，所有連線都由它往外打（UrlFetchApp），不受那個限制。
 * 撈資料與解碼在 augma 的 .claude/skills/external/tools/psb_export.py——解碼程式只維護那一份。
 *
 * Script Properties
 *   PSB_GITHUB_TOKEN  fine-grained token，只限 104corp/104.vip.f2e.augma：
 *                     Contents 讀寫（repository_dispatch 的硬性要求）、Actions 唯讀（查 run、下載 artifact）
 *   psb_pending       （程式自己寫）進行中的那一次：{request_id, mode, since, until, startedAt}
 *   psb_last_until    （程式自己寫）上次成功擷取到哪個時間點；手動更新從這裡接著撈
 *
 * ⚠️ 每月觸發器以「建立它的人」的身分執行，那個帳號停用觸發器就停；建立者看 Apps Script 的「觸發條件」頁。
 */

const PSB_REPO = '104corp/104.vip.f2e.augma';
const PSB_EVENT = 'psb-usage-export';
const PSB_WORKFLOW = 'psb-usage-export.yml';
const PSB_FIRST_SINCE = '2026-12-01T00:00+08:00';  // 第一次手動更新從哪裡撈起（v1.0 上線日）
const PSB_TIMEOUT_MIN = 30;
const PSB_TZ = 'Asia/Taipei';
const PSB_SHEET = { events: '事件', items: '題目', status: '狀態' };
const PSB_STATUS_NOTE = '此表由程式自動寫入，手動修改不會生效';

// [欄位名, result.json 的 key]。改欄位只改這裡；既有表的表頭不會自動改名，要手動對齊。
const PSB_EVENT_COLS = [
  ['代碼', 'code'], ['日期', 'date'], ['時間', 'time'], ['動作', 'act'], ['檢查編號', 'sid'],
  ['來源類型', 'source_type'], ['來源', 'source'], ['標題', 'title'], ['操作的人', 'actor'], ['規格小幫手版本', 'skill'],
  ['開工前要確認', 'must'], ['補了會更順', 'soon'], ['小提醒', 'tip'],
  ['已補上', 'done'], ['留著跟工程討論', 'handoff'], ['不調整', 'ignored'],
  ['略過上次不調整', 'skip'], ['重新出現', 'reopen'], ['段落已修改', 'chg'], ['這次沒再出現', 'gone'],
  ['連結', 'url'], ['寫入時間', '_writtenAt']
];
const PSB_TEXT_KEYS = ['code', 'time', 'sid', 'source', '_writtenAt'];
const PSB_ITEM_COLS = [
  ['代碼', 'code'], ['題序', 'idx'], ['日期', 'date'], ['規則編號', 'rule'], ['等級', 'level'], ['方案', 'choice'],
  ['寫入時間', '_writtenAt']
];

// ── 進入點 ───────────────────────────────────────────────────────────

function onOpen() {
  SpreadsheetApp.getUi().createMenu('規格小幫手')
    .addItem('手動更新', 'startManualExport')
    .addItem('重算月報', 'refreshReport')
    .addToUi();
}

function startManualExport() {
  const msg = _psbStart_('manual', new Date());
  SpreadsheetApp.getActive().toast(msg, '規格小幫手', 8);
}

/** 每月觸發器的 handler。 */
function monthlyExport() {
  _psbStart_('monthly', new Date());
}

/**
 * 不放在選單：每月更新設一次就好，放在選單容易被誤按或以為能選時間。
 * 要開啟時到 Apps Script 編輯器選這個函式按「執行」；之後改時間到「觸發條件」頁。
 */
function installMonthlyTrigger() {
  ScriptApp.getProjectTriggers()
    .filter(function (t) { return t.getHandlerFunction() === 'monthlyExport'; })
    .forEach(function (t) { ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('monthlyExport').timeBased().onMonthDay(1).atHour(9).inTimezone(PSB_TZ).create();
  // 不寫進「狀態」表：寫在那裡看起來像可以改的設定欄。要改時間請到 Apps Script 的「觸發條件」
  SpreadsheetApp.getActive().toast('已設定每月 1 號 09:00 自動更新（撈上個月整月）。要改時間請到 擴充功能 → Apps Script → 觸發條件', '規格小幫手', 10);
}

/** 每分鐘觸發器的 handler：查 run 狀態，跑完就寫表。 */
function pollExport() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) return;
  try {
    const props = PropertiesService.getScriptProperties();
    const pending = JSON.parse(props.getProperty('psb_pending') || 'null');
    if (!pending) { _psbStopPolling_(); return; }

    const run = _psbFindRun_(pending.request_id);
    const ageMin = (Date.now() - pending.startedAt) / 60000;
    if (!run || run.status !== 'completed') {
      if (ageMin > PSB_TIMEOUT_MIN) _psbFail_('超過 ' + PSB_TIMEOUT_MIN + ' 分鐘沒跑完' + (run ? '：' + run.html_url : '（找不到這次的 run）'));
      return;
    }
    if (run.conclusion !== 'success') { _psbFail_('Actions 執行失敗（' + run.conclusion + '）：' + run.html_url); return; }

    const result = _psbDownloadResult_(run.id, pending.request_id);
    const writtenAt = _psbShow_(new Date());
    const ne = _psbAppend_(PSB_SHEET.events, PSB_EVENT_COLS, result.events || [], ['code'], writtenAt);
    const ni = _psbAppend_(PSB_SHEET.items, PSB_ITEM_COLS, result.items || [], ['code', 'idx'], writtenAt);

    // 只往前推：每月那次的 until 是 1 號 00:00，可能早於當天稍早一次手動更新撈到的時間點
    const prevUntil = props.getProperty('psb_last_until');
    if (!prevUntil || Date.parse(pending.until) > Date.parse(prevUntil)) props.setProperty('psb_last_until', pending.until);
    props.deleteProperty('psb_pending');
    _psbRefreshReport_();  // 輔助欄整欄重算：新進來的留言會改變前面那次檢查的標記
    const s = result.summary || {};
    const skipped = (s.skipped || []).concat((s.invalid ? ['代碼無效 ' + s.invalid + ' 筆（見 Actions 的 result.json）'] : []));
    _psbStatus_({
      '目前狀態': '完成',
      '最後成功更新': writtenAt + '，新增 ' + ne + ' 筆事件、' + ni + ' 筆題目',
      '擷取區間': (s.since || pending.since) + ' ~ ' + (s.until || pending.until),
      '略過': skipped.join('；') || '無',
      '最後一次 run': run.html_url
    });
    _psbStopPolling_();
  } catch (err) {
    _psbFail_(String(err && err.message || err));
  } finally {
    lock.releaseLock();
  }
}

// ── 觸發 ─────────────────────────────────────────────────────────────

function _psbStart_(mode, now) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return '有另一個更新正在開始，請稍後再試';
  try {
    const props = PropertiesService.getScriptProperties();
    const pending = JSON.parse(props.getProperty('psb_pending') || 'null');
    if (pending && (now.getTime() - pending.startedAt) / 60000 < PSB_TIMEOUT_MIN) {
      return '已經在更新中（' + _psbHm_(new Date(pending.startedAt)) + ' 送出），完成後會自動寫入';
    }
    const range = mode === 'monthly'
      ? _psbMonthRange_(now)
      : { since: props.getProperty('psb_last_until') || PSB_FIRST_SINCE, until: _psbIso_(now) };
    const requestId = mode + '-' + Utilities.getUuid().replace(/-/g, '').slice(0, 12);

    const r = _psbGitHub_('post', '/repos/' + PSB_REPO + '/dispatches', {
      event_type: PSB_EVENT,
      client_payload: { request_id: requestId, since: range.since, until: range.until }
    });
    if (r.code !== 204) {
      const why = (r.code === 401 || r.code === 403 || r.code === 404)
        ? 'PSB_GITHUB_TOKEN 無效或權限不足（HTTP ' + r.code + '）' : 'GitHub 回應 HTTP ' + r.code;
      _psbStatus_({ '目前狀態': '失敗：' + why });
      return '更新失敗：' + why;
    }
    props.setProperty('psb_pending', JSON.stringify({
      request_id: requestId, mode: mode, since: range.since, until: range.until, startedAt: now.getTime()
    }));
    _psbStatus_({ '目前狀態': '更新中…（' + _psbHm_(now) + ' 送出，約 1～3 分鐘）', '擷取區間': range.since + ' ~ ' + range.until });
    _psbStartPolling_();
    return '已送出，約 1～3 分鐘後自動寫入';
  } finally {
    lock.releaseLock();
  }
}

/** 上個月 1 號 00:00 到這個月 1 號 00:00（台灣時間）。 */
function _psbMonthRange_(now) {
  const y = Number(Utilities.formatDate(now, PSB_TZ, 'yyyy'));
  const m = Number(Utilities.formatDate(now, PSB_TZ, 'M'));
  const py = m === 1 ? y - 1 : y, pm = m === 1 ? 12 : m - 1;
  const pad = function (n) { return (n < 10 ? '0' : '') + n; };
  return { since: py + '-' + pad(pm) + '-01T00:00+08:00', until: y + '-' + pad(m) + '-01T00:00+08:00' };
}

// ── GitHub ───────────────────────────────────────────────────────────

function _psbGitHub_(method, path, body, raw) {
  const token = PropertiesService.getScriptProperties().getProperty('PSB_GITHUB_TOKEN');
  if (!token) throw new Error('尚未在 Script Properties 設定 PSB_GITHUB_TOKEN');
  const opt = {
    method: method, muteHttpExceptions: true, followRedirects: !raw,
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json', 'User-Agent': 'GAS-psbUsageSheet' }
  };
  if (body) { opt.contentType = 'application/json'; opt.payload = JSON.stringify(body); }
  const res = UrlFetchApp.fetch('https://api.github.com' + path, opt);
  return { code: res.getResponseCode(), res: res };
}

function _psbFindRun_(requestId) {
  const r = _psbGitHub_('get', '/repos/' + PSB_REPO + '/actions/workflows/' + PSB_WORKFLOW + '/runs?event=repository_dispatch&per_page=30');
  if (r.code !== 200) throw new Error('查 run 失敗（HTTP ' + r.code + '）');
  const runs = JSON.parse(r.res.getContentText()).workflow_runs || [];
  const title = PSB_EVENT + ' ' + requestId;
  return runs.filter(function (x) { return x.display_title === title || x.name === title; })[0] || null;
}

/**
 * artifact 的下載網址會 302 轉到一個已簽名的儲存網址。關掉自動轉址、自己去拿：
 * 轉址目標不需要（也不該收到）GitHub token。
 */
function _psbDownloadResult_(runId, requestId) {
  const r = _psbGitHub_('get', '/repos/' + PSB_REPO + '/actions/runs/' + runId + '/artifacts');
  if (r.code !== 200) throw new Error('查 artifact 失敗（HTTP ' + r.code + '）');
  const art = (JSON.parse(r.res.getContentText()).artifacts || [])
    .filter(function (a) { return a.name === 'psb-usage-' + requestId; })[0];
  if (!art) throw new Error('找不到這次的 artifact');
  const z = _psbGitHub_('get', '/repos/' + PSB_REPO + '/actions/artifacts/' + art.id + '/zip', null, true);
  let blob;
  if (z.code === 302) {
    const loc = z.res.getHeaders().Location || z.res.getHeaders().location;
    blob = UrlFetchApp.fetch(loc, { muteHttpExceptions: false }).getBlob();
  } else if (z.code === 200) {
    blob = z.res.getBlob();
  } else {
    throw new Error('下載 artifact 失敗（HTTP ' + z.code + '）');
  }
  const files = Utilities.unzip(blob.setContentType('application/zip'));
  const f = files.filter(function (x) { return x.getName() === 'result.json'; })[0];
  if (!f) throw new Error('artifact 裡沒有 result.json');
  return JSON.parse(f.getDataAsString('UTF-8'));
}

// ── 試算表 ───────────────────────────────────────────────────────────

/** 附加新列，以 keys 欄去重。回傳新增筆數。表不存在就建、表頭空的就寫。 */
function _psbAppend_(name, cols, rows, keys, writtenAt) {
  const ss = SpreadsheetApp.getActive();
  const sh = ss.getSheetByName(name) || ss.insertSheet(name);
  const header = cols.map(function (c) { return c[0]; });
  if (sh.getLastRow() === 0) { sh.appendRow(header); sh.setFrozenRows(1); }
  const keyIdx = keys.map(function (k) { return cols.map(function (c) { return c[1]; }).indexOf(k); });
  const have = {};
  if (sh.getLastRow() > 1) {
    sh.getRange(2, 1, sh.getLastRow() - 1, header.length).getValues().forEach(function (r) {
      have[keyIdx.map(function (i) { return String(r[i]); }).join('\u0001')] = true;
    });
  }
  const out = [];
  rows.forEach(function (row) {
    const k = keys.map(function (key) { return String(row[key]); }).join('\u0001');
    if (have[k]) return;
    have[k] = true;
    out.push(cols.map(function (c) {
      const v = c[1] === '_writtenAt' ? writtenAt : row[c[1]];
      return v === undefined || v === null ? '' : v;
    }));
  });
  if (out.length) {
    const r0 = sh.getLastRow() + 1;
    // 這幾欄存成文字，不讓試算表自動轉型：檢查編號像「0e12」會被當成科學記號、
    // 時間字串會被改格式。題數維持數字（樞紐分析要加總），日期讓它轉成真的日期（才能按月分組）。
    cols.forEach(function (c, i) {
      if (PSB_TEXT_KEYS.indexOf(c[1]) >= 0) sh.getRange(r0, i + 1, out.length, 1).setNumberFormat('@');
    });
    sh.getRange(r0, 1, out.length, header.length).setValues(out);
  }
  return out.length;
}

/** 狀態表是「欄位｜值」兩欄；只更新傳入的欄位，其他保留。 */
function _psbStatus_(kv) {
  const ss = SpreadsheetApp.getActive();
  const sh = ss.getSheetByName(PSB_SHEET.status) || ss.insertSheet(PSB_SHEET.status);
  // 第一列固定是唯讀說明：這張表長得像設定表，但每一格都是程式寫的紀錄，改了不會生效
  if (sh.getLastRow() === 0) sh.appendRow([PSB_STATUS_NOTE, '']);
  const last = sh.getLastRow();
  const vals = last ? sh.getRange(1, 1, last, 2).getValues() : [];
  Object.keys(kv).forEach(function (k) {
    const i = vals.map(function (r) { return r[0]; }).indexOf(k);
    if (i >= 0) sh.getRange(i + 1, 2).setValue(kv[k]);
    else { sh.appendRow([k, kv[k]]); vals.push([k, kv[k]]); }
  });
}

function _psbFail_(why) {
  PropertiesService.getScriptProperties().deleteProperty('psb_pending');
  _psbStatus_({ '目前狀態': '失敗：' + why });
  _psbStopPolling_();
}

function _psbStartPolling_() {
  const has = ScriptApp.getProjectTriggers().some(function (t) { return t.getHandlerFunction() === 'pollExport'; });
  if (!has) ScriptApp.newTrigger('pollExport').timeBased().everyMinutes(1).create();
}

function _psbStopPolling_() {
  ScriptApp.getProjectTriggers()
    .filter(function (t) { return t.getHandlerFunction() === 'pollExport'; })
    .forEach(function (t) { ScriptApp.deleteTrigger(t); });
}

function _psbIso_(d) { return Utilities.formatDate(d, PSB_TZ, "yyyy-MM-dd'T'HH:mmXXX"); }
// 給人看的時間，跟 result.json 的「時間」欄同一種寫法（_psbIso_ 是送給 workflow 的 ISO 格式）
function _psbShow_(d) { return Utilities.formatDate(d, PSB_TZ, 'yyyy-MM-dd HH:mm') + ' +08:00'; }
function _psbHm_(d) { return Utilities.formatDate(d, PSB_TZ, 'HH:mm'); }
