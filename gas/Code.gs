/**
 * gas/Code.gs
 * Minimal Google Apps Script backend for Zero-Server Adaptive Quiz System:
 * - doPost: Channel 2 ONLY — upload compressed handwritten/photo JPEG to Google Drive, return drive_file_id.
 *   (High-frequency quiz submissions MUST go via Google Form formResponse, NOT doPost.)
 * - doGet:  Channel 3 ONLY — low-frequency read of DONE subjective grades & passkey verification.
 */

const CONFIG_SHEET_NAME = 'Form_Responses';
const CONFIG_DRIVE_FOLDER_ID = '1rfQ5Wib8lciLYFTGUkSRDWqKpOuPiY6J';

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

/**
 * Channel 2: Low-frequency Drive Photo Uploader (action = 'upload_photo')
 */
function doPost(e) {
  try {
    const raw = e && e.postData && e.postData.contents ? e.postData.contents : '{}';
    const body = JSON.parse(raw);

    if (body.action !== 'upload_photo' || !body.imageBase64) {
      return jsonResponse({ ok: false, error: 'Unsupported action or missing imageBase64' });
    }

    const folderId = body.folderId || CONFIG_DRIVE_FOLDER_ID;
    const folder = DriveApp.getFolderById(folderId);

    const b64 = String(body.imageBase64).replace(/^data:image\/\w+;base64,/, '');
    const bytes = Utilities.base64Decode(b64);
    const sid = String(body.studentId || 'USER01').replace(/[^A-Za-z0-9_\u4e00-\u9fa5-]/g, '_');
    const qid = String(body.qid || 'Q').replace(/[^A-Za-z0-9_-]/g, '_');
    const fileName = sid + '_' + qid + '_' + Date.now() + '.jpg';

    const blob = Utilities.newBlob(bytes, 'image/jpeg', fileName);
    const file = folder.createFile(blob);

    return jsonResponse({
      ok: true,
      status: 'success',
      drive_file_id: file.getId(),
      fileId: file.getId(),
      fileName: fileName,
      url: file.getUrl(),
    });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err) });
  }
}

/**
 * Channel 3: Low-frequency Sheet Reader
 * - action=get_scores&student_id=... -> returns rows with status == DONE
 * - action=verify_key&system=...&student_id=...&key=... -> checks Form_Responses passkey record
 */
function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    const action = params.action || 'get_scores';
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const sheet = ss.getSheetByName(CONFIG_SHEET_NAME);
    if (!sheet) {
      return jsonResponse({ ok: false, error: 'Sheet not found: ' + CONFIG_SHEET_NAME, rows: [] });
    }

    const values = sheet.getDataRange().getValues();
    if (values.length <= 1) {
      return jsonResponse({ ok: true, rows: [], verified: false });
    }

    const headers = values[0].map(function (h) { return String(h).trim(); });
    const rows = [];
    for (let i = 1; i < values.length; i++) {
      const obj = {};
      for (let c = 0; c < headers.length; c++) {
        obj[headers[c]] = values[i][c];
      }
      rows.push(obj);
    }

    if (action === 'verify_key') {
      const targetSys = String(params.system || '小学刷题系统').trim();
      const targetStu = String(params.student_id || 'USER01').trim().toUpperCase();
      const targetKey = String(params.key || '').trim().toUpperCase();
      const matched = rows.some(function (r) {
        const cls = String(r.classID || r['班级/系统'] || '').trim();
        const stu = String(r.studentID || r['学号'] || '').trim().toUpperCase();
        const scoreCol = String(r.score || r.key || r['键值/口令'] || '').trim().toUpperCase();
        return (cls.indexOf(targetSys) >= 0 || stu === targetStu) && scoreCol.indexOf(targetKey) >= 0;
      });
      return jsonResponse({ ok: true, verified: matched });
    }

    // Default: get_scores -> filter status == DONE for student_id
    const studentId = String(params.student_id || '').trim();
    const doneRows = rows.filter(function (r) {
      const st = String(r.status || '').trim().toUpperCase();
      if (st !== 'DONE') return false;
      if (!studentId) return true;
      const rSid = String(r.sid || r.student_id || r.studentID || '').trim();
      return rSid === studentId || rSid.indexOf(studentId) >= 0;
    });

    return jsonResponse({
      ok: true,
      count: doneRows.length,
      rows: doneRows,
    });
  } catch (err) {
    return jsonResponse({ ok: false, error: String(err), rows: [] });
  }
}
