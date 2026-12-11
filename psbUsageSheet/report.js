/**
 * 月報：給主管匯報用，一個月一列。
 *
 * 分工：跨列才算得出來的事（同一個檢查編號後來有沒有改規格、同一張單第一次與最後一次檢查）
 * 由這支程式算成「輔助欄」寫在原始資料表右側；月報上每一格都是看得懂的 COUNTIFS／SUMIFS，
 * 比例一律是「分子 ÷ 分母」的公式，點儲存格就知道怎麼算的。
 *
 * 輔助欄每次更新整欄重算（不是只算新的列）：後來才進來的「留言到 Jira」會改變前面那次檢查的標記。
 * 改了「排除標題含」那一格（月報 B2）會自動重算；也可以按選單「重算月報」。
 */

const PSB_REPORT = '月報';
const PSB_REPORT_ROWS = 36;  // 預留 36 個月的公式列
const PSB_DEFAULT_EXCLUDE = 'AI測試用,工程試驗';
// 事件表輔助欄（接在原始欄位右邊）
const PSB_EV_HELP = ['月份', '排除', '之後有改規格', '重檢：首次必答題', '重檢：減少題數'];
// 題目表輔助欄
const PSB_IT_HELP = ['月份', '排除'];

function refreshReport() {
  _psbRefreshReport_();
  SpreadsheetApp.getActive().toast('月報已重算', '規格小幫手', 5);
}

/** 簡單觸發器：改了排除關鍵字就重算。 */
function onEdit(e) {
  if (!e || !e.range) return;
  const sh = e.range.getSheet();
  if (sh.getName() === PSB_REPORT && e.range.getA1Notation() === 'B2') _psbRefreshReport_();
}

function _psbRefreshReport_() {
  const ss = SpreadsheetApp.getActive();
  const ev = ss.getSheetByName(PSB_SHEET.events);
  if (!ev || ev.getLastRow() < 2) return;
  const it = ss.getSheetByName(PSB_SHEET.items);
  const rp = ss.getSheetByName(PSB_REPORT) || _psbCreateReport_(ss);
  const keywords = String(rp.getRange('B2').getValue() || '').split(/[,，、]/)
    .map(function (s) { return s.trim(); }).filter(String);

  const nE = PSB_EVENT_COLS.length, nI = PSB_ITEM_COLS.length;
  const evRows = ev.getRange(2, 1, ev.getLastRow() - 1, nE).getValues();
  const itRows = it && it.getLastRow() > 1 ? it.getRange(2, 1, it.getLastRow() - 1, nI).getValues() : [];
  const h = _psbHelpers_(evRows, itRows, keywords);

  _psbWriteHelp_(ev, nE, PSB_EV_HELP, h.ev, [0]);
  if (it) _psbWriteHelp_(it, nI, PSB_IT_HELP, h.it, [0]);
  _psbWriteReportFormulas_(rp);
  rp.getRange('B3').setValue(_psbShow_(new Date()));
}

/**
 * 純函式：原始列 → 輔助欄的值。
 *   evRows / itRows：依 PSB_EVENT_COLS / PSB_ITEM_COLS 順序的二維陣列（日期可能已被試算表轉成 Date）
 */
function _psbHelpers_(evRows, itRows, keywords) {
  const idx = function (cols, key) { return cols.map(function (c) { return c[1]; }).indexOf(key); };
  const E = {};
  ['code', 'date', 'time', 'act', 'sid', 'source', 'title', 'must'].forEach(function (k) { E[k] = idx(PSB_EVENT_COLS, k); });
  const I = { code: idx(PSB_ITEM_COLS, 'code'), date: idx(PSB_ITEM_COLS, 'date') };
  const ymd = function (v) {
    // 不用 instanceof：跨執行環境（例如測試的 vm）建立的 Date 會判成 false
    return Object.prototype.toString.call(v) === '[object Date]'
      ? Utilities.formatDate(v, PSB_TZ, 'yyyy-MM-dd') : String(v || '').slice(0, 10);
  };
  const excluded = function (title) {
    return keywords.some(function (k) { return String(title || '').indexOf(k) >= 0; });
  };
  const CHECK = '檢查完';

  // 檢查編號後來有沒有「留言到 Jira」或「更新 Confluence」
  const acted = {};
  evRows.forEach(function (r) { if (r[E.act] !== CHECK && r[E.sid] !== '') acted[String(r[E.sid])] = true; });

  // 同一張單（來源）的檢查，依日期、時間、寫入順序排
  const bySource = {};
  evRows.forEach(function (r, i) {
    if (r[E.act] !== CHECK) return;
    (bySource[r[E.source]] = bySource[r[E.source]] || []).push(i);
  });
  const first = {}, drop = {};
  Object.keys(bySource).forEach(function (s) {
    const list = bySource[s].slice().sort(function (a, b) {
      const ka = ymd(evRows[a][E.date]) + ' ' + String(evRows[a][E.time] || ''), kb = ymd(evRows[b][E.date]) + ' ' + String(evRows[b][E.time] || '');
      return ka < kb ? -1 : ka > kb ? 1 : a - b;
    });
    if (list.length < 2) return;
    const f = Number(evRows[list[0]][E.must]) || 0, l = Number(evRows[list[list.length - 1]][E.must]) || 0;
    first[list[list.length - 1]] = f;          // 記在最後一次那一列：月份＝最後一次檢查的月份
    drop[list[list.length - 1]] = f - l;
  });

  const evOut = evRows.map(function (r, i) {
    const check = r[E.act] === CHECK;
    return [
      ymd(r[E.date]).slice(0, 7),
      excluded(r[E.title]),
      check ? !!acted[String(r[E.sid])] : '',
      i in first ? first[i] : '',
      i in drop ? drop[i] : ''
    ];
  });
  const titleByCode = {};
  evRows.forEach(function (r) { titleByCode[r[E.code]] = r[E.title]; });
  const itOut = itRows.map(function (r) { return [ymd(r[I.date]).slice(0, 7), excluded(titleByCode[r[I.code]])]; });
  return { ev: evOut, it: itOut };
}

function _psbWriteHelp_(sh, nRaw, header, values, textCols) {
  sh.getRange(1, nRaw + 1, 1, header.length).setValues([header]);
  if (!values.length) return;
  const range = sh.getRange(2, nRaw + 1, values.length, header.length);
  textCols.forEach(function (c) { sh.getRange(2, nRaw + 1 + c, values.length, 1).setNumberFormat('@'); });
  range.setValues(values);
}

function _psbCreateReport_(ss) {
  const rp = ss.insertSheet(PSB_REPORT, 0);
  rp.getRange('A1').setValue('規格小幫手使用月報');
  rp.getRange('A2:B2').setValues([['排除標題含（逗號分隔）', PSB_DEFAULT_EXCLUDE]]);
  rp.getRange('A3').setValue('資料更新');
  return rp;
}

/** 欄號（1 起算）→ 欄位字母。 */
function _psbCol_(n) {
  let s = '';
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

const PSB_REPORT_HEADER = ['月份', '使用人數', '檢查次數', '檢查單數',
  '檢查後有改規格（次）', '有改規格比例',
  '重檢單數', '重檢：首次必答題', '重檢：減少題數', '必答題減少比例',
  '直接改進規格題數'];

const PSB_REPORT_NOTES = [
  '指標說明',
  '使用人數：當月有做「檢查完」的不同人數',
  '檢查次數／檢查單數：當月「檢查完」的次數／不同單（頁）數',
  '有改規格比例 ＝ 檢查後有改規格（次）÷ 檢查次數；「有改規格」＝ 同一個檢查編號之後有留言到 Jira 或更新 Confluence',
  '必答題減少比例 ＝ 重檢：減少題數 ÷ 重檢：首次必答題；只算檢查過 2 次以上的單，記在最後一次檢查的月份；負數代表變多',
  '直接改進規格題數：當月 PO 採用建議寫回 Jira／Confluence 的題數',
  '排除：標題含 B2 任一關鍵字的紀錄不計入；改 B2 會自動重算'
];

function _psbWriteReportFormulas_(rp) {
  const nE = PSB_EVENT_COLS.length, nI = PSB_ITEM_COLS.length;
  const ecol = function (key) { return _psbCol_(PSB_EVENT_COLS.map(function (c) { return c[1]; }).indexOf(key) + 1); };
  const E = function (letter) { return "'" + PSB_SHEET.events + "'!$" + letter + ':$' + letter; };
  const T = function (letter) { return "'" + PSB_SHEET.items + "'!$" + letter + ':$' + letter; };
  const MON = E(_psbCol_(nE + 1)), EXC = E(_psbCol_(nE + 2)), ACT2 = E(_psbCol_(nE + 3)),
    FIRST = E(_psbCol_(nE + 4)), DROP = E(_psbCol_(nE + 5));
  const ACT = E(ecol('act')), WHO = E(ecol('actor')), SRC = E(ecol('source'));
  const IMON = T(_psbCol_(nI + 1)), IEXC = T(_psbCol_(nI + 2));
  const base = MON + ',$A{r},' + EXC + ',FALSE';
  const chk = base + ',' + ACT + ',"檢查完"';

  rp.getRange(5, 1, 1, PSB_REPORT_HEADER.length).setValues([PSB_REPORT_HEADER]);
  const monCol = MON.replace('$' + _psbCol_(nE + 1) + ':', '$' + _psbCol_(nE + 1) + '2:');
  const excCol = EXC.replace('$' + _psbCol_(nE + 2) + ':', '$' + _psbCol_(nE + 2) + '2:');
  rp.getRange('A6').setFormula('=IFERROR(SORT(UNIQUE(FILTER(' + monCol + ',' + monCol + '<>"",' + excCol + '=FALSE))),"")');

  const rows = [];
  for (let r = 6; r < 6 + PSB_REPORT_ROWS; r++) {
    const f = function (body) { return ('=IF($A{r}="","",' + body + ')').replace(/\{r\}/g, r); };
    rows.push([
      f('COUNTUNIQUEIFS(' + WHO + ',' + chk + ')'),
      f('COUNTIFS(' + chk + ')'),
      f('COUNTUNIQUEIFS(' + SRC + ',' + chk + ')'),
      f('COUNTIFS(' + chk + ',' + ACT2 + ',TRUE)'),
      f('IF(C{r}=0,"",E{r}/C{r})'),
      f('COUNTIFS(' + base + ',' + FIRST + ',">=0")'),
      f('SUMIFS(' + FIRST + ',' + base + ')'),
      f('SUMIFS(' + DROP + ',' + base + ')'),
      f('IF(H{r}=0,"",I{r}/H{r})'),
      f('COUNTIFS(' + IMON + ',$A{r},' + IEXC + ',FALSE)')
    ]);
  }
  rp.getRange(6, 2, PSB_REPORT_ROWS, rows[0].length).setFormulas(rows);
  rp.getRange(6, 6, PSB_REPORT_ROWS, 1).setNumberFormat('0%');
  rp.getRange(6, 10, PSB_REPORT_ROWS, 1).setNumberFormat('0%');
  rp.getRange(5, 13, PSB_REPORT_NOTES.length, 1).setValues(PSB_REPORT_NOTES.map(function (s) { return [s]; }));
  rp.setFrozenRows(5);
}
