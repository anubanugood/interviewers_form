const { CONFIG, loadMainItem, withRejection } = require('./_monday');

// Vercel serverless request bodies are capped at ~4.5 MB; base64 adds ~33%.
const MAX_TOTAL_FILE_BYTES = 3 * 1024 * 1024;
// Only documents may be uploaded as the meeting summary (same list as ALLOWED_EXTS in index.html).
const ALLOWED_EXTS = ['pdf', 'doc', 'docx', 'odt', 'rtf'];

// The existing summary is re-sent in full up to this size; above it only its (temporary) monday link is sent.
const MAX_EXISTING_FILE_BYTES = 3 * 1024 * 1024;
const MIME_TYPES = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  odt: 'application/vnd.oasis.opendocument.text',
  rtf: 'application/rtf',
};

function str(v, max = 5000) {
  return typeof v === 'string' ? v.slice(0, max) : '';
}

// Downloads the summary file(s) already on the item, in the same shape as an uploaded file.
async function existingFiles(assets) {
  return Promise.all(assets.map(async (a) => {
    const ext = String(a.extension || '').replace(/^\./, '').toLowerCase();
    const size = Number(a.size) || 0;
    let base64 = '';
    if (a.url && size <= MAX_EXISTING_FILE_BYTES) {
      const r = await fetch(a.url);
      if (!r.ok) throw new Error(`לא ניתן להוריד מ־monday את הקובץ הקיים "${a.name}" (HTTP ${r.status}).`);
      base64 = Buffer.from(await r.arrayBuffer()).toString('base64');
    }
    return {
      name: a.name,
      mimeType: MIME_TYPES[ext] || 'application/octet-stream',
      size,
      base64, // empty when the file is larger than MAX_EXISTING_FILE_BYTES; use url instead
      isNew: false,
      assetId: a.assetId,
      url: a.url, // monday's link, valid for a limited time
    };
  }));
}

module.exports = async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Use POST.' });
  }

  const webhookUrl = process.env.WEBHOOK_URL;
  if (!webhookUrl) return res.status(500).json({ error: 'כתובת ה־webhook לא הוגדרה (WEBHOOK_URL).' });

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { return res.status(400).json({ error: 'הבקשה אינה תקינה.' }); }
  }
  body = body || {};

  const itemId = String(body.itemId || '').trim();
  if (!/^\d+$/.test(itemId)) return res.status(400).json({ error: 'חסר מספר פריט.' });

  const c = CONFIG.columns;
  const status = str(body.status, 200);
  const garin = str(body.garin, 200);
  if (!status) return res.status(400).json({ error: 'יש לבחור סטטוס מסמך.' });
  for (const [value, col] of [[status, c.status], [garin, c.garin]]) {
    if (value && !col.options.includes(value)) {
      return res.status(400).json({ error: `"${value}" אינו ערך תקין עבור ${col.title}.` });
    }
  }

  const rejected = body.rejected === 'Yes' ? 'Yes' : 'No';
  const rejectionDetails = rejected === 'Yes' ? str(body.rejectionDetails, 5000).trim() : '';
  if (rejected === 'Yes' && !rejectionDetails) {
    return res.status(400).json({ error: 'נא לפרט.' });
  }

  const newFiles = Array.isArray(body.newFiles) ? body.newFiles : [];
  if (newFiles.length > 1) return res.status(400).json({ error: 'ניתן להעלות קובץ סיכום אחד בלבד.' });
  let total = 0;
  const cleanFiles = [];
  for (const f of newFiles) {
    if (!f || typeof f.data !== 'string' || !f.name) continue;
    const ext = (String(f.name).match(/\.([a-z0-9]+)$/i) || [, ''])[1].toLowerCase();
    if (!ALLOWED_EXTS.includes(ext)) {
      return res.status(400).json({ error: 'ניתן להעלות רק קובצי PDF או Word (PDF, DOC, DOCX, ODT, RTF).' });
    }
    const bytes = Math.floor((f.data.length * 3) / 4);
    total += bytes;
    cleanFiles.push({
      name: str(f.name, 255),
      mimeType: str(f.type, 200) || 'application/octet-stream',
      size: bytes,
      base64: f.data,
    });
  }
  if (status === c.status.requiresUpload && cleanFiles.length === 0) {
    return res.status(400).json({ error: 'סימנת שתיקנת את המסמך והעלית אותו, אך לא הועלה קובץ. יש להעלות את המסמך המתוקן, או לבחור באפשרות אחרת.' });
  }
  if (total > MAX_TOTAL_FILE_BYTES) {
    return res.status(413).json({ error: 'הקובץ גדול מדי. הגודל המרבי הוא 3 MB.' });
  }

  try {
    // Re-read the item so the webhook gets trustworthy previous values.
    const item = await loadMainItem(itemId);
    if (!item) return res.status(404).json({ error: 'הפריט לא נמצא בטבלת המתנדבים הראשית.' });
    const prev = item.fields;

    // The summary to use from now on: the file uploaded now, or else the one already on the item.
    const summaryFiles = cleanFiles.length
      ? cleanFiles.map((f) => ({ ...f, isNew: true }))
      : await existingFiles(prev.meetingSummaryFiles || []);

    const next = {
      // long text column, not capped at 2000 like text columns: interviewer name line, notes, then the problems
      interviewerNotes: withRejection(str(body.interviewerNotes, 20000), rejectionDetails, prev.interviewerName),
      status,
      garin,
    };

    const entry = (key, title, id) => ({
      columnId: id,
      title,
      value: next[key],
      previous: prev[key],
      changed: next[key] !== prev[key],
    });

    const columns = {
      [c.interviewerNotes.id]: entry('interviewerNotes', c.interviewerNotes.title, c.interviewerNotes.id),
      [c.status.id]: entry('status', c.status.title, c.status.id),
      [c.garin.id]: entry('garin', c.garin.title, c.garin.id),
      [c.meetingSummary.id]: {
        columnId: c.meetingSummary.id,
        title: c.meetingSummary.title,
        newFiles: cleanFiles,
        files: summaryFiles,
        changed: cleanFiles.length > 0,
      },
    };

    // Ready to drop into monday's change_multiple_column_values (files must be uploaded separately).
    const mondayColumnValues = JSON.stringify({
      [c.interviewerNotes.id]: { text: next.interviewerNotes },
      [c.status.id]: next.status ? { label: next.status } : null,
      [c.garin.id]: next.garin ? { label: next.garin } : null,
    });

    const payload = {
      event: 'interviewer_form_submitted',
      submittedAt: new Date().toISOString(),
      item: { id: item.id, name: item.name, boardId: item.boardId },
      values: {
        interviewerNotes: next.interviewerNotes,
        rejected: rejected === 'Yes' ? CONFIG.rejectedLabel : '',
        rejectionDetails,
        status: next.status,
        garin: next.garin,
        meetingSummaryNewFiles: cleanFiles, // 0 or 1 file: only the summary uploaded in this submission
        meetingSummaryFiles: summaryFiles, // always the current summary: the new upload, or else the existing file(s)
      },
      columns,
      mondayColumnValues,
    };

    const hook = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!hook.ok) {
      const text = await hook.text().catch(() => '');
      console.error('Webhook error', hook.status, text);
      return res.status(502).json({ error: `ה־webhook דחה את השליחה (HTTP ${hook.status}).` });
    }
    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'השליחה נכשלה: ' + err.message });
  }
};
