// Session Coordination (dept_sessions/session_guests/session_roles/session_attendance)
// and the Volunteer Room (volunteer_tasks) - both new features, built native on D1/Workers
// rather than Firestore since they didn't exist before and would need migrating later anyway.

function corsHeaders(origin, allowedOrigins) {
  const allowed = allowedOrigins.includes(origin) ? origin : allowedOrigins[0];
  return {
    'Access-Control-Allow-Origin': allowed,
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'Vary': 'Origin'
  };
}
function json(data, status, headers) {
  return new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}
function newId() { return crypto.randomUUID(); }

// ---- Firestore bridge: the existing feedback.html "which months can you volunteer"
// answers (sessionFeedback.volunteerMonths) are the real, already-in-use monthly
// volunteer list - not something to duplicate with a brand new D1 table. Queried
// live via Firestore's REST API rather than migrated, since feedback.html itself
// still writes there unchanged.
function pemToArrayBuffer(pem) {
  const b64 = pem.replace(/-----BEGIN PRIVATE KEY-----/, '').replace(/-----END PRIVATE KEY-----/, '').replace(/\s+/g, '');
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}
function base64UrlEncode(bytesOrString) {
  const bytes = typeof bytesOrString === 'string' ? new TextEncoder().encode(bytesOrString) : bytesOrString;
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

let cachedFirestoreToken = null;
let cachedFirestoreTokenExpiry = 0;

async function getFirestoreAccessToken(env) {
  if (cachedFirestoreToken && Date.now() < cachedFirestoreTokenExpiry - 60_000) return cachedFirestoreToken;
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = {
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600
  };
  const assertion = `${base64UrlEncode(JSON.stringify(header))}.${base64UrlEncode(JSON.stringify(payload))}`;
  const key = await crypto.subtle.importKey('pkcs8', pemToArrayBuffer(sa.private_key), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(assertion));
  const jwt = `${assertion}.${base64UrlEncode(new Uint8Array(signature))}`;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${encodeURIComponent(jwt)}`
  });
  const data = await res.json();
  if (!res.ok) throw new Error('Firestore token exchange failed: ' + JSON.stringify(data));
  cachedFirestoreToken = data.access_token;
  cachedFirestoreTokenExpiry = Date.now() + data.expires_in * 1000;
  return cachedFirestoreToken;
}

async function getFirestoreVolunteersForMonth(env, monthAbbrev) {
  const accessToken = await getFirestoreAccessToken(env);
  const res = await fetch(
    `https://firestore.googleapis.com/v1/projects/young-africans-network/databases/(default)/documents:runQuery`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + accessToken },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId: 'sessionFeedback' }],
          where: { fieldFilter: { field: { fieldPath: 'volunteerMonths' }, op: 'ARRAY_CONTAINS', value: { stringValue: monthAbbrev } } }
        }
      })
    }
  );
  if (!res.ok) throw new Error('Firestore query failed: ' + (await res.text()));
  const rows = await res.json();
  const seen = new Set();
  const people = [];
  for (const row of rows) {
    const fields = row.document?.fields;
    if (!fields) continue;
    const email = fields.email?.stringValue || '';
    if (!email || seen.has(email)) continue;
    seen.add(email);
    const skillValues = fields.volunteerSkills?.arrayValue?.values || [];
    people.push({
      name: fields.name?.stringValue || 'Anonymous',
      email, role: fields.role?.stringValue || '', country: fields.country?.stringValue || '',
      skills: skillValues.map(v => v.stringValue).filter(Boolean)
    });
  }
  return people;
}

// index.html's live hero/stats counters read config/publicStats, which used to only be
// updated by manually running seed_stats.js (firebase-admin, local serviceAccount.json) -
// nobody did that regularly, so the numbers went stale. Recomputed hourly instead via the
// same Firestore REST bridge used above, so no separate credential is needed.
async function runFirestoreQuery(env, accessToken, structuredQuery) {
  const res = await fetch(
    `https://firestore.googleapis.com/v1/projects/young-africans-network/databases/(default)/documents:runQuery`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + accessToken },
      body: JSON.stringify({ structuredQuery })
    }
  );
  if (!res.ok) throw new Error('Firestore query failed: ' + (await res.text()));
  return await res.json();
}

async function refreshPublicStats(env) {
  const accessToken = await getFirestoreAccessToken(env);

  const userRows = await runFirestoreQuery(env, accessToken, {
    from: [{ collectionId: 'users' }],
    select: { fields: [{ fieldPath: 'country' }] }
  });
  let members = 0;
  const countries = new Set();
  for (const row of userRows) {
    if (!row.document) continue;
    members++;
    const country = row.document.fields?.country?.stringValue;
    if (country) countries.add(country);
  }

  const certRows = await runFirestoreQuery(env, accessToken, {
    from: [{ collectionId: 'certificates' }],
    where: { fieldFilter: { field: { fieldPath: 'status' }, op: 'EQUAL', value: { stringValue: 'approved' } } },
    select: { fields: [{ fieldPath: 'status' }] }
  });
  const certs = certRows.filter(r => r.document).length;

  const patchRes = await fetch(
    `https://firestore.googleapis.com/v1/projects/young-africans-network/databases/(default)/documents/config/publicStats` +
    `?updateMask.fieldPaths=members&updateMask.fieldPaths=countries&updateMask.fieldPaths=certs&updateMask.fieldPaths=updatedAt`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + accessToken },
      body: JSON.stringify({
        fields: {
          members: { integerValue: String(members) },
          countries: { integerValue: String(countries.size) },
          certs: { integerValue: String(certs) },
          updatedAt: { timestampValue: new Date().toISOString() }
        }
      })
    }
  );
  if (!patchRes.ok) throw new Error('publicStats update failed: ' + (await patchRes.text()));
  return { members, countries: countries.size, certs };
}

// Returns whether the send actually succeeded - swallows the error either way (callers
// weren't checking a return value before, so this stays backward compatible with every
// existing call site) but callers that DO care about real success/failure (e.g. the
// newsletter sent/failed count) now have something real to check instead of everything
// silently counting as "sent" regardless of outcome.
async function sendEmail(env, { to, name, subject, message }) {
  try {
    // Two separate bugs stacked here: (1) yan-email-worker expects to_email/name/type,
    // not the {to,subject,message} shape used elsewhere in this file: (2) fetching its
    // public workers.dev URL directly from inside another Worker on the same account
    // hits Cloudflare's loop-prevention (error 1042) and never even reaches it - a
    // service binding routes in-account instead, same fix already used for AI_WORKER.
    const res = await env.EMAIL_WORKER.fetch('https://yan-email-worker.youngafricansn.workers.dev', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to_email: to, name: name || '', subject, message, type: 'general' })
    });
    if (!res.ok) { console.error('Email send failed:', res.status, await res.text()); return false; }
    const data = await res.json().catch(() => ({}));
    if (data.success === false) { console.error('Email send failed:', data.error); return false; }
    return true;
  } catch (e) { console.error('Email send failed:', e.message); return false; }
}

// SES enforces a real per-account send rate (currently 14/sec) - firing a whole
// recipient list at once via Promise.all can burst past that and get some sends
// silently throttled/rejected once a list is more than a handful of people. Sends in
// batches safely under the cap, pacing each batch to take at least 1 second (via
// padding, not by racing to fit exactly 12 requests within it) so sustained throughput
// stays under 14/sec regardless of how fast individual requests complete - about 12
// emails/sec in practice, so 1,000 recipients takes roughly 85 seconds, not the 1,000x
// single-request-latency it would take fully sequential.
const SEND_BATCH_SIZE = 12;
async function sendToEach(items, sendOne) {
  for (let i = 0; i < items.length; i += SEND_BATCH_SIZE) {
    const batch = items.slice(i, i + SEND_BATCH_SIZE);
    const started = Date.now();
    await Promise.all(batch.map(item => sendOne(item).catch(e => console.error('Bulk send item failed:', e.message))));
    const elapsed = Date.now() - started;
    if (elapsed < 1000 && i + SEND_BATCH_SIZE < items.length) {
      await new Promise(resolve => setTimeout(resolve, 1000 - elapsed));
    }
  }
}

async function patchFirestoreDoc(env, collectionId, docId, updates) {
  const accessToken = await getFirestoreAccessToken(env);
  const updateMask = Object.keys(updates).map(k => `updateMask.fieldPaths=${encodeURIComponent(k)}`).join('&');
  const res = await fetch(
    `https://firestore.googleapis.com/v1/projects/young-africans-network/databases/(default)/documents/${collectionId}/${docId}?${updateMask}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + accessToken },
      body: JSON.stringify({ fields: toFirestoreFields(updates) })
    }
  );
  if (!res.ok) console.error('Firestore patch failed:', res.status, await res.text());
}

// Newsletter sending was entirely client-side (admin's own browser looping over every
// recipient) - for a few dozen members that's fine, but for hundreds it's slow AND has
// the same "close the tab mid-send and it's silently abandoned" problem already found
// and fixed for uploads. Moving the actual send server-side with waitUntil means it
// keeps running (rate-limited, batched) even after the response returns to the admin,
// independent of what their browser does next.
async function sendNewsletterHandler(request, env, cors, ctx) {
  const { error } = await requireAdmin(request, env, cors);
  if (error) return error;
  const body = await request.json();
  const { subject, message, target, selectedUserIds, externalEmails, rsvpSessionId, newsletterDocId } = body;
  if (!subject || !message) return json({ error: 'Subject and message are required' }, 400, cors);

  let query = 'SELECT id, email, name, department FROM users WHERE email IS NOT NULL';
  const binds = [];
  if (target === 'specific') {
    if (!Array.isArray(selectedUserIds) || !selectedUserIds.length) return json({ error: 'No recipients selected' }, 400, cors);
    query += ` AND id IN (${selectedUserIds.map(() => '?').join(',')})`;
    binds.push(...selectedUserIds);
  } else if (target && target !== 'all') {
    query += ' AND department = ?';
    binds.push(target);
  }
  const { results } = await env.DB.prepare(query).bind(...binds).all();
  // External emails - join-form applicants, event contacts, etc. who aren't registered
  // members - additive to whichever member target was selected, not a replacement.
  const recipients = results.concat((externalEmails || []).map(email => ({ id: null, name: '', email })));
  if (!recipients.length) return json({ error: 'No recipients found' }, 400, cors);
  if (message.includes('{{RSVP_LINK}}')) {
    if (!rsvpSessionId) return json({ error: 'Select which session the confirmation link is for' }, 400, cors);
    if (recipients.some(r => !r.id)) return json({ error: 'The confirmation link only works for registered members - remove external emails or the {{RSVP_LINK}} tag' }, 400, cors);
  }

  const sendJob = (async () => {
    let sent = 0, failed = 0;
    await sendToEach(recipients, async r => {
      const personalMessage = rsvpSessionId
        ? message.replace(/\{\{RSVP_LINK\}\}/g, 'https://youngafricansnetwork.org/session-rsvp.html?session=' + encodeURIComponent(rsvpSessionId) + '&u=' + encodeURIComponent(r.id))
        : message;
      const ok = await sendEmail(env, { to: r.email, name: r.name, subject, message: personalMessage });
      if (ok) sent++; else failed++;
    });
    if (newsletterDocId) {
      await patchFirestoreDoc(env, 'newsletters', newsletterDocId, { sentTo: sent, failed, sending: false }).catch(() => {});
    }
  })();
  if (ctx?.waitUntil) ctx.waitUntil(sendJob); else await sendJob;

  return json({ ok: true, recipientCount: recipients.length }, 200, cors);
}

// "Pop-up": a notifications row with a distinct type the client (community.html)
// shows as a prominent in-app alert the moment it's seen, instead of just badge count -
// see the pollForPopups() polling loop client-side. Email is the second, independent
// channel so it also reaches someone not actively in the app right now.
async function notifyUser(env, userId, { title, message, emailSubject }) {
  await env.DB.prepare(
    `INSERT INTO notifications (id,user_id,title,message,type,posted_by,created_at) VALUES (?,?,?,?,?,?,?)`
  ).bind(newId(), userId, title, message, 'popup_task', 'YAN System', Date.now()).run();
  const user = await env.DB.prepare('SELECT email, name FROM users WHERE id = ?').bind(userId).first();
  if (user?.email) await sendEmail(env, { to: user.email, name: user.name, subject: emailSubject || title, message });
}

async function notifyAdmins(env, { title, message, emailSubject }) {
  const admins = await env.DB.prepare('SELECT id, email, name FROM users WHERE is_admin = 1').all();
  const now = Date.now();
  await Promise.all(admins.results.map(a => env.DB.prepare(
    `INSERT INTO notifications (id,user_id,title,message,type,posted_by,created_at) VALUES (?,?,?,?,?,?,?)`
  ).bind(newId(), a.id, title, message, 'popup_task', 'YAN System', now).run()));
  await sendToEach(admins.results.filter(a => a.email), a =>
    sendEmail(env, { to: a.email, name: a.name, subject: emailSubject || title, message })
  );
}

async function sha256Hex(input) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function getSessionUser(request, env) {
  const authHeader = request.headers.get('Authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const row = await env.DB.prepare(
    `SELECT s.expires_at as sess_expires, u.* FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?`
  ).bind(tokenHash).first();
  if (!row || row.sess_expires < Date.now()) return null;
  return row;
}
async function requireUser(request, env, cors) {
  const user = await getSessionUser(request, env);
  if (!user) return { error: json({ error: 'Not authenticated' }, 401, cors) };
  return { user };
}
async function requireAdminOrHead(request, env, cors) {
  const { error, user } = await requireUser(request, env, cors);
  if (error) return { error };
  if (!user.is_admin && !user.is_dept_head) return { error: json({ error: 'Admin or department head only' }, 403, cors) };
  return { user };
}

async function requireAdmin(request, env, cors) {
  const { error, user } = await requireUser(request, env, cors);
  if (error) return { error };
  if (!user.is_admin) return { error: json({ error: 'Admin only' }, 403, cors) };
  return { user };
}

// ---- sessions: shaping ----

async function hydrateSession(env, row) {
  const [guests, roles, attendanceCount, assistanceTask] = await Promise.all([
    env.DB.prepare('SELECT * FROM session_guests WHERE session_id = ?').bind(row.id).all(),
    env.DB.prepare(
      `SELECT sr.*, u.name as filled_by_name FROM session_roles sr
       LEFT JOIN users u ON u.id = sr.filled_by WHERE sr.session_id = ?`
    ).bind(row.id).all(),
    env.DB.prepare('SELECT COUNT(*) as c FROM session_attendance WHERE session_id = ?').bind(row.id).first(),
    // The task flagNeedsHelp() creates for this session - surfaced here so the head can
    // see/download the finished deliverable right on the session card instead of having
    // to go find it in the Volunteer Room.
    env.DB.prepare('SELECT * FROM volunteer_tasks WHERE related_session_id = ? ORDER BY created_at DESC LIMIT 1').bind(row.id).first()
  ]);
  return {
    id: row.id, sessionDate: row.session_date, department: row.department, topic: row.topic,
    meetLink: row.meet_link, briefing: row.briefing, assignedHeadId: row.assigned_head_id, assignedHeadName: row.head_name,
    status: row.status, prepComplete: !!row.prep_complete, needsAssistance: !!row.needs_assistance,
    assistanceNote: row.assistance_note, speakerPhotoUrl: row.speaker_photo_url, createdAt: row.created_at,
    guests: guests.results.map(g => ({ id: g.id, name: g.name, contact: g.contact, confirmed: !!g.confirmed })),
    roles: roles.results.map(r => ({ id: r.id, roleName: r.role_name, filledBy: r.filled_by, filledByName: r.filled_by_name, notes: r.notes })),
    attendanceCount: attendanceCount.c,
    assistanceTask: assistanceTask ? {
      id: assistanceTask.id, taskType: assistanceTask.task_type, status: assistanceTask.status,
      submittedFileUrl: assistanceTask.submitted_file_url
    } : null
  };
}

async function createSessionHandler(request, env, cors) {
  const { error, user } = await requireAdmin(request, env, cors);
  if (error) return error;
  const body = await request.json();
  const { sessionDate, department, topic, meetLink, briefing } = body;
  if (!sessionDate || !department || !topic) return json({ error: 'Date, department and topic are required' }, 400, cors);

  let assignedHeadId = body.assignedHeadId || null;
  if (!assignedHeadId) {
    const head = await env.DB.prepare('SELECT id FROM users WHERE department = ? AND is_dept_head = 1 LIMIT 1').bind(department).first();
    assignedHeadId = head?.id || null;
  }

  const id = newId();
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO dept_sessions (id,session_date,department,topic,meet_link,briefing,assigned_head_id,status,created_by,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?, 'awaiting_confirmation', ?,?,?)`
  ).bind(id, sessionDate, department, topic, meetLink || null, briefing || null, assignedHeadId, user.id, now, now).run();

  if (assignedHeadId) {
    await notifyUser(env, assignedHeadId, {
      title: 'Your department is leading a session',
      message: `Your department is hosting "${topic}" on ${sessionDate}. Please confirm and prepare: https://youngafricansnetwork.org/sessions.html`,
      emailSubject: 'YAN: your department is leading a session on ' + sessionDate
    });
  }

  return json({ id }, 201, cors);
}

// Lets admin keep a session's date/topic/briefing/meet link up to date as a plan
// evolves, rather than only ever creating it once - session-rsvp.html and sessions.html
// both look this up live by id, so an edit here is immediately reflected everywhere,
// including links already sent out.
async function updateSessionHandler(request, env, cors, id) {
  const { error } = await requireAdmin(request, env, cors);
  if (error) return error;
  const existing = await env.DB.prepare('SELECT id FROM dept_sessions WHERE id = ?').bind(id).first();
  if (!existing) return json({ error: 'Not found' }, 404, cors);
  const body = await request.json();
  const { sessionDate, department, topic, meetLink, briefing } = body;
  if (!sessionDate || !department || !topic) return json({ error: 'Date, department and topic are required' }, 400, cors);
  await env.DB.prepare(
    `UPDATE dept_sessions SET session_date = ?, department = ?, topic = ?, meet_link = ?, briefing = ?, updated_at = ? WHERE id = ?`
  ).bind(sessionDate, department, topic, meetLink || null, briefing || null, Date.now(), id).run();
  return json({ ok: true }, 200, cors);
}

// Admin explicitly marks a session done rather than it happening automatically once
// the date passes - the feedback form's session picker only lists non-completed
// sessions, so a session stays pickable until admin says it's actually over (covers
// admin being late to mark it, or a session running past its scheduled date).
async function markSessionComplete(request, env, cors, id) {
  const { error } = await requireAdmin(request, env, cors);
  if (error) return error;
  await env.DB.prepare(`UPDATE dept_sessions SET status = 'completed', updated_at = ? WHERE id = ?`)
    .bind(Date.now(), id).run();
  return json({ ok: true }, 200, cors);
}

async function listSessions(request, env, cors, url) {
  const department = url.searchParams.get('department');
  const headId = url.searchParams.get('headId');
  let query = `SELECT s.*, u.name as head_name FROM dept_sessions s LEFT JOIN users u ON u.id = s.assigned_head_id`;
  const conditions = [];
  const binds = [];
  if (department) { conditions.push('s.department = ?'); binds.push(department); }
  if (headId) { conditions.push('s.assigned_head_id = ?'); binds.push(headId); }
  if (conditions.length) query += ' WHERE ' + conditions.join(' AND ');
  query += ' ORDER BY s.session_date ASC';
  const { results } = await env.DB.prepare(query).bind(...binds).all();
  const sessions = await Promise.all(results.map(r => hydrateSession(env, r)));
  return json({ sessions }, 200, cors);
}

async function getSessionDetail(env, cors, id) {
  const row = await env.DB.prepare(
    `SELECT s.*, u.name as head_name FROM dept_sessions s LEFT JOIN users u ON u.id = s.assigned_head_id WHERE s.id = ?`
  ).bind(id).first();
  if (!row) return json({ error: 'Not found' }, 404, cors);
  return json({ session: await hydrateSession(env, row) }, 200, cors);
}

// Public (no login) - the RSVP link is personal to whoever it was emailed to (?u=userId
// in the URL), not something the recipient has to identify themselves for by typing
// anything. The link itself is the identity; the page just needs to greet them by name
// and show the session's *current* date/topic (live lookup, so an admin editing the
// date after the invite was already sent is reflected here, not baked into the email).
async function getRsvpInfo(env, cors, sessionId, userId) {
  const [session, user] = await Promise.all([
    env.DB.prepare('SELECT * FROM dept_sessions WHERE id = ?').bind(sessionId).first(),
    env.DB.prepare('SELECT id, name FROM users WHERE id = ?').bind(userId).first()
  ]);
  if (!session || !user) return json({ error: 'Invalid link' }, 404, cors);
  const existing = await env.DB.prepare('SELECT attending FROM session_rsvps WHERE session_id = ? AND user_id = ?').bind(sessionId, userId).first();
  return json({
    topic: session.topic, sessionDate: session.session_date, department: session.department,
    memberName: user.name, alreadyResponded: existing ? !!existing.attending : null
  }, 200, cors);
}

async function submitRsvp(request, env, cors, sessionId) {
  const { userId, attending } = await request.json();
  if (!userId || typeof attending !== 'boolean') return json({ error: 'userId and attending are required' }, 400, cors);
  const [session, user] = await Promise.all([
    env.DB.prepare('SELECT id FROM dept_sessions WHERE id = ?').bind(sessionId).first(),
    env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(userId).first()
  ]);
  if (!session || !user) return json({ error: 'Invalid link' }, 404, cors);
  await env.DB.prepare(
    `INSERT INTO session_rsvps (id,session_id,user_id,attending,responded_at) VALUES (?,?,?,?,?)
     ON CONFLICT(session_id,user_id) DO UPDATE SET attending = excluded.attending, responded_at = excluded.responded_at`
  ).bind(newId(), sessionId, userId, attending ? 1 : 0, Date.now()).run();
  return json({ ok: true }, 200, cors);
}

// Admin roster view: every member, cross-referenced with whether/how they responded to
// this specific session's RSVP - "rows and columns", not just a list of who said yes.
async function getRsvpRoster(request, env, cors, sessionId) {
  const { error } = await requireAdmin(request, env, cors);
  if (error) return error;
  const session = await env.DB.prepare('SELECT * FROM dept_sessions WHERE id = ?').bind(sessionId).first();
  if (!session) return json({ error: 'Not found' }, 404, cors);
  const { results } = await env.DB.prepare(
    `SELECT u.id as user_id, u.name, u.email, u.department, r.attending, r.responded_at
     FROM users u LEFT JOIN session_rsvps r ON r.user_id = u.id AND r.session_id = ?
     ORDER BY u.name ASC`
  ).bind(sessionId).all();
  return json({
    session: { id: session.id, topic: session.topic, sessionDate: session.session_date, department: session.department },
    roster: results.map(r => ({
      userId: r.user_id, name: r.name, email: r.email, department: r.department,
      attending: r.attending === null ? null : !!r.attending, respondedAt: r.responded_at
    }))
  }, 200, cors);
}

async function requireSessionAccess(request, env, cors, sessionId) {
  const { error, user } = await requireUser(request, env, cors);
  if (error) return { error };
  const session = await env.DB.prepare('SELECT * FROM dept_sessions WHERE id = ?').bind(sessionId).first();
  if (!session) return { error: json({ error: 'Not found' }, 404, cors) };
  const allowed = user.is_admin || session.assigned_head_id === user.id;
  if (!allowed) return { error: json({ error: 'Only the assigned head or an admin can do this' }, 403, cors) };
  return { user, session };
}

async function confirmSession(request, env, cors, id) {
  const { error, session, user } = await requireSessionAccess(request, env, cors, id);
  if (error) return error;
  const status = session.needs_assistance ? 'needs_help' : 'confirmed';
  await env.DB.prepare('UPDATE dept_sessions SET status = ?, updated_at = ? WHERE id = ?').bind(status, Date.now(), id).run();
  await notifyAdmins(env, {
    title: `${user.name} confirmed: ${session.topic}`,
    message: `${user.name} has confirmed they're running "${session.topic}" (${session.department}) on ${session.session_date}.`,
    emailSubject: 'YAN: session confirmed - ' + session.topic
  });
  return json({ ok: true }, 200, cors);
}

async function markPrepComplete(request, env, cors, id) {
  const { error } = await requireSessionAccess(request, env, cors, id);
  if (error) return error;
  await env.DB.prepare('UPDATE dept_sessions SET prep_complete = 1, updated_at = ? WHERE id = ?').bind(Date.now(), id).run();
  return json({ ok: true }, 200, cors);
}

async function flagNeedsHelp(request, env, cors, id) {
  const { error, user, session } = await requireSessionAccess(request, env, cors, id);
  if (error) return error;
  const body = await request.json();
  const note = (body.note || '').trim();
  const VALID_TASK_TYPES = ['video_recording','video_edit','session_moderation','assisting_speaker','slides','poster','whatsapp_coordination'];
  const taskType = VALID_TASK_TYPES.includes(body.taskType) ? body.taskType : 'poster';
  const now = Date.now();
  await env.DB.prepare(
    `UPDATE dept_sessions SET needs_assistance = 1, assistance_note = ?, status = 'needs_help', updated_at = ? WHERE id = ?`
  ).bind(note, now, id).run();

  // Bridge: a head flagging they need help automatically drops a task on the
  // Volunteer Room board instead of becoming another thing admin has to relay by hand.
  const taskId = newId();
  await env.DB.prepare(
    `INSERT INTO volunteer_tasks (id,task_type,title,brief,related_session_id,status,created_by,created_at,updated_at)
     VALUES (?,?,?,?,?, 'open', ?,?,?)`
  ).bind(taskId, taskType, `Help needed: ${session.topic}`, note, id, user.id, now, now).run();

  await notifyAdmins(env, {
    title: 'New volunteer help request',
    message: `${user.name} (${session.department}) needs help with "${session.topic}": ${note}`,
    emailSubject: 'New Volunteer Room task: ' + session.topic
  });

  const monthNow = MONTH_ABBREVS[new Date().getMonth()];
  const available = await getOrderedVolunteerAvailability(env, monthNow);
  const grabUrl = 'https://youngafricansnetwork.org/volunteer.html';
  const helpTaskMessage = `A new ${taskType.replace('_',' ')} task is open: "Help needed: ${session.topic}". Click here to grab and serve: ${grabUrl}`;
  await sendToEach(available, v => v.userId
    ? notifyUser(env, v.userId, {
        title: 'New Volunteer Room task: ' + session.topic,
        message: helpTaskMessage,
        emailSubject: 'YAN Volunteer Room: Help needed for ' + session.topic
      })
    : sendEmail(env, { to: v.email, name: v.name, subject: 'YAN Volunteer Room: Help needed for ' + session.topic, message: helpTaskMessage })
  );

  return json({ ok: true, volunteerTaskId: taskId }, 200, cors);
}

// Head/guest photo for the volunteer designing the poster to work from - downloadable
// by admin and by whoever picks up the related poster task in the Volunteer Room.
async function setSpeakerPhoto(request, env, cors, id) {
  const { error } = await requireSessionAccess(request, env, cors, id);
  if (error) return error;
  const { photoUrl } = await request.json();
  if (!photoUrl) return json({ error: 'photoUrl required' }, 400, cors);
  await env.DB.prepare('UPDATE dept_sessions SET speaker_photo_url = ?, updated_at = ? WHERE id = ?')
    .bind(photoUrl, Date.now(), id).run();
  return json({ ok: true }, 200, cors);
}

async function addGuest(request, env, cors, id) {
  const { error } = await requireSessionAccess(request, env, cors, id);
  if (error) return error;
  const body = await request.json();
  if (!body.name) return json({ error: 'Guest name required' }, 400, cors);
  const guestId = newId();
  await env.DB.prepare('INSERT INTO session_guests (id,session_id,name,contact,confirmed) VALUES (?,?,?,?,0)')
    .bind(guestId, id, body.name, body.contact || null).run();
  return json({ id: guestId }, 201, cors);
}

async function confirmGuest(request, env, cors, id, guestId) {
  const { error } = await requireSessionAccess(request, env, cors, id);
  if (error) return error;
  await env.DB.prepare('UPDATE session_guests SET confirmed = 1 WHERE id = ? AND session_id = ?').bind(guestId, id).run();
  // If every session was flagged as needing_help purely for lack of guests, catching
  // this here would be nice, but that's a judgment call for the head, not automatic.
  return json({ ok: true }, 200, cors);
}

async function addRole(request, env, cors, id) {
  const { error } = await requireSessionAccess(request, env, cors, id);
  if (error) return error;
  const body = await request.json();
  if (!body.roleName) return json({ error: 'Role name required' }, 400, cors);
  const roleId = newId();
  await env.DB.prepare('INSERT INTO session_roles (id,session_id,role_name) VALUES (?,?,?)')
    .bind(roleId, id, body.roleName).run();
  return json({ id: roleId }, 201, cors);
}

async function claimRole(request, env, cors, id, roleId) {
  const { error, user } = await requireUser(request, env, cors);
  if (error) return error;
  const role = await env.DB.prepare('SELECT * FROM session_roles WHERE id = ? AND session_id = ?').bind(roleId, id).first();
  if (!role) return json({ error: 'Not found' }, 404, cors);
  if (role.filled_by && role.filled_by !== user.id) return json({ error: 'Already claimed' }, 409, cors);
  const nowFilled = role.filled_by === user.id ? null : user.id; // clicking again releases it
  await env.DB.prepare('UPDATE session_roles SET filled_by = ? WHERE id = ?').bind(nowFilled, roleId).run();
  return json({ filledBy: nowFilled }, 200, cors);
}

// feedback.html has no login (anonymous form, free-text email) so this is intentionally
// public - it only ever flips an attendance flag for an email that both matches a real
// D1 member AND a session that actually happened on that date/department, so the blast
// radius of abuse is limited to attendance-count noise, not real data exposure.
// "Correct date and day" comes for free: attendance is tied to the matched session_id,
// and dept_sessions.session_date is that session's real date - not a separately typed one.
const FEEDBACK_DEPT_MAP = {
  'Programs': 'programs', 'Scholarships': 'scholarships', 'Career': 'career',
  'Community': 'community', 'Mental Health': 'mental', 'Communications': 'communications',
  'Partnerships': 'partnerships', 'Finance': 'finance'
};
async function markAttendanceFromFeedback(request, env, cors) {
  const body = await request.json();
  const email = (body.email || '').trim().toLowerCase();
  const sessionDate = body.sessionDate;
  if (!email || !sessionDate) return json({ error: 'email and sessionDate are required' }, 400, cors);
  const department = FEEDBACK_DEPT_MAP[body.sessionDepartment] || null;

  const user = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first();
  if (!user) return json({ ok: true, matched: false }, 200, cors);

  let sessionQuery = 'SELECT id FROM dept_sessions WHERE session_date = ?';
  const binds = [sessionDate];
  if (department) { sessionQuery += ' AND department = ?'; binds.push(department); }
  sessionQuery += ' ORDER BY created_at DESC'; // most-recently-scheduled wins if more than one matches
  const session = await env.DB.prepare(sessionQuery).bind(...binds).first();
  if (!session) return json({ ok: true, matched: false }, 200, cors);

  await env.DB.prepare(
    `INSERT INTO session_attendance (session_id,user_id,checked_in_at,marked_by) VALUES (?,?,?,'feedback')
     ON CONFLICT(session_id,user_id) DO NOTHING`
  ).bind(session.id, user.id, Date.now()).run();
  return json({ ok: true, matched: true }, 200, cors);
}

async function checkIn(request, env, cors, id) {
  const { error, user } = await requireUser(request, env, cors);
  if (error) return error;
  await env.DB.prepare(
    `INSERT INTO session_attendance (session_id,user_id,checked_in_at,marked_by) VALUES (?,?,?,'self')
     ON CONFLICT(session_id,user_id) DO NOTHING`
  ).bind(id, user.id, Date.now()).run();
  return json({ ok: true }, 200, cors);
}

async function getAttendance(request, env, cors, id) {
  const { error } = await requireSessionAccess(request, env, cors, id);
  if (error) return error;
  const { results } = await env.DB.prepare(
    `SELECT a.checked_in_at, a.marked_by, u.id as user_id, u.name FROM session_attendance a
     JOIN users u ON u.id = a.user_id WHERE a.session_id = ? ORDER BY a.checked_in_at ASC`
  ).bind(id).all();
  return json({ attendance: results.map(r => ({ userId: r.user_id, name: r.name, checkedInAt: r.checked_in_at, markedBy: r.marked_by })) }, 200, cors);
}

// Lets an admin/head add someone to the register who attended (e.g. in person, or
// joined the Meet under a name that didn't self-check-in) without needing that
// member to have used the self-check-in button themselves.
async function markAttendance(request, env, cors, id) {
  const { error, user } = await requireAdminOrHead(request, env, cors);
  if (error) return error;
  const body = await request.json();
  if (!body.userId) return json({ error: 'userId is required' }, 400, cors);
  await env.DB.prepare(
    `INSERT INTO session_attendance (session_id,user_id,checked_in_at,marked_by) VALUES (?,?,?,?)
     ON CONFLICT(session_id,user_id) DO NOTHING`
  ).bind(id, body.userId, Date.now(), user.id).run();
  return json({ ok: true }, 200, cors);
}

async function unmarkAttendance(request, env, cors, id, userId) {
  const { error } = await requireAdminOrHead(request, env, cors);
  if (error) return error;
  await env.DB.prepare('DELETE FROM session_attendance WHERE session_id = ? AND user_id = ?').bind(id, userId).run();
  return json({ ok: true }, 200, cors);
}

// The register: every session in range as a column, every member as a row, so
// admins/heads can see who's actually showing up (and who isn't) across the Wed/Sat
// cadence - not just per-session counts, which is all the session detail view gives.
async function getAttendanceRegister(request, env, cors, url) {
  const { error } = await requireAdminOrHead(request, env, cors);
  if (error) return error;
  const department = url.searchParams.get('department') || null;
  const from = url.searchParams.get('from') || null;
  const to = url.searchParams.get('to') || null;

  let sessionSql = 'SELECT id, session_date, department, topic FROM dept_sessions WHERE 1=1';
  const sessionBinds = [];
  if (department) { sessionSql += ' AND department = ?'; sessionBinds.push(department); }
  if (from) { sessionSql += ' AND session_date >= ?'; sessionBinds.push(from); }
  if (to) { sessionSql += ' AND session_date <= ?'; sessionBinds.push(to); }
  sessionSql += ' ORDER BY session_date ASC';
  const { results: sessions } = await env.DB.prepare(sessionSql).bind(...sessionBinds).all();

  let memberSql = 'SELECT id, name, email, department FROM users WHERE is_admin = 0';
  const memberBinds = [];
  if (department) { memberSql += ' AND department = ?'; memberBinds.push(department); }
  memberSql += ' ORDER BY name ASC';
  const { results: members } = await env.DB.prepare(memberSql).bind(...memberBinds).all();

  let attendance = [];
  if (sessions.length) {
    const placeholders = sessions.map(() => '?').join(',');
    const { results } = await env.DB.prepare(
      `SELECT session_id, user_id, checked_in_at FROM session_attendance WHERE session_id IN (${placeholders})`
    ).bind(...sessions.map(s => s.id)).all();
    attendance = results;
  }
  const attendedSet = new Set(attendance.map(a => a.session_id + '|' + a.user_id));
  const lastAttendedByUser = {};
  for (const a of attendance) {
    if (!lastAttendedByUser[a.user_id] || a.checked_in_at > lastAttendedByUser[a.user_id]) lastAttendedByUser[a.user_id] = a.checked_in_at;
  }

  const memberRows = members.map(m => {
    const attended = sessions.map(s => attendedSet.has(s.id + '|' + m.id));
    const attendedCount = attended.filter(Boolean).length;
    return {
      userId: m.id, name: m.name, email: m.email, department: m.department,
      attended, attendedCount, totalSessions: sessions.length,
      rate: sessions.length ? Math.round((attendedCount / sessions.length) * 100) : 0,
      lastAttendedAt: lastAttendedByUser[m.id] || null
    };
  });

  return json({
    sessions: sessions.map(s => ({ id: s.id, date: s.session_date, department: s.department, topic: s.topic })),
    members: memberRows
  }, 200, cors);
}

async function deleteSession(request, env, cors, id) {
  const { error, user } = await requireUser(request, env, cors);
  if (error) return error;
  if (!user.is_admin) return json({ error: 'Admin only' }, 403, cors);
  // Volunteer tasks created from a "needs help" flag reference this session but aren't
  // owned by it (the task and any points/submissions on it should survive) - unlink
  // rather than cascade-delete, otherwise the FK blocks deletion entirely.
  await env.DB.prepare('UPDATE volunteer_tasks SET related_session_id = NULL WHERE related_session_id = ?').bind(id).run();
  await env.DB.prepare('DELETE FROM dept_sessions WHERE id = ?').bind(id).run();
  return json({ ok: true }, 200, cors);
}

// ---- volunteer room ----

function taskRow(row) {
  return {
    id: row.id, taskType: row.task_type, title: row.title, brief: row.brief,
    relatedSessionId: row.related_session_id, rawFileUrl: row.raw_file_url,
    status: row.status, claimedBy: row.claimed_by, claimedByName: row.claimed_by_name,
    submittedFileUrl: row.submitted_file_url, reviewNote: row.review_note,
    dueDate: row.due_date, pointsAwarded: row.points_awarded, createdAt: row.created_at,
    youtubeUrl: row.youtube_url, speakerPhotoUrl: row.speaker_photo_url
  };
}

// Notify everyone who signed up to volunteer this month, not just the front of the
// rotation queue - the queue order only decides fairness once people are competing
// for the same task, it shouldn't decide who even finds out a task exists.
async function notifyVolunteersOfNewTask(env, { taskType, title }) {
  const monthNow = MONTH_ABBREVS[new Date().getMonth()];
  const available = await getOrderedVolunteerAvailability(env, monthNow);
  const grabUrl = 'https://youngafricansnetwork.org/volunteer.html';
  const taskMessage = `There's a new ${taskType.replace('_',' ')} task open: "${title}". Click here to grab and serve: ${grabUrl}`;
  await sendToEach(available, v => v.userId
    ? notifyUser(env, v.userId, {
        title: 'New Volunteer Room task: ' + title,
        message: taskMessage,
        emailSubject: 'YAN Volunteer Room: ' + title
      })
    : sendEmail(env, { to: v.email, name: v.name, subject: 'YAN Volunteer Room: ' + title, message: taskMessage })
  );
}

async function createTask(request, env, cors) {
  const { error, user } = await requireAdmin(request, env, cors);
  if (error) return error;
  const body = await request.json();
  if (!body.title || !body.taskType) return json({ error: 'Title and type are required' }, 400, cors);
  const id = newId();
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO volunteer_tasks (id,task_type,title,brief,related_session_id,raw_file_url,due_date,status,created_by,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?, 'open', ?,?,?)`
  ).bind(id, body.taskType, body.title, body.brief || null, body.relatedSessionId || null,
    body.rawFileUrl || null, body.dueDate || null, user.id, now, now).run();

  // If a raw file is on its way (uploading in the background, attached later via
  // attachRawFile), hold off telling volunteers - notifying now would send people to
  // claim a task whose materials aren't there yet. attachRawFile() sends this instead
  // once the file actually lands. Only fire immediately for tasks that never had one.
  if (!body.hasRawFile) {
    await notifyVolunteersOfNewTask(env, { taskType: body.taskType, title: body.title });
  }

  return json({ id }, 201, cors);
}

async function listTasks(request, env, cors, url) {
  const status = url.searchParams.get('status');
  const mine = url.searchParams.get('mine');
  let user = null;
  if (mine) {
    const r = await requireUser(request, env, cors);
    if (r.error) return r.error;
    user = r.user;
  }
  let query = `SELECT t.*, u.name as claimed_by_name, s.speaker_photo_url FROM volunteer_tasks t
    LEFT JOIN users u ON u.id = t.claimed_by LEFT JOIN dept_sessions s ON s.id = t.related_session_id`;
  const conditions = [];
  const binds = [];
  if (status) { conditions.push('t.status = ?'); binds.push(status); }
  if (mine && user) { conditions.push('t.claimed_by = ?'); binds.push(user.id); }
  if (conditions.length) query += ' WHERE ' + conditions.join(' AND ');
  query += ' ORDER BY t.created_at DESC';
  const { results } = await env.DB.prepare(query).bind(...binds).all();
  return json({ tasks: results.map(taskRow) }, 200, cors);
}

async function claimTask(request, env, cors, id) {
  const { error, user } = await requireUser(request, env, cors);
  if (error) return error;
  const task = await env.DB.prepare('SELECT * FROM volunteer_tasks WHERE id = ?').bind(id).first();
  if (!task) return json({ error: 'Not found' }, 404, cors);
  if (task.status !== 'open') return json({ error: 'Already claimed' }, 409, cors);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(`UPDATE volunteer_tasks SET status = 'claimed', claimed_by = ?, updated_at = ? WHERE id = ?`)
      .bind(user.id, now, id),
    // Fair rotation: claiming moves you to the back of the line for next time.
    env.DB.prepare(`INSERT INTO volunteer_queue (user_id, last_claimed_at) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET last_claimed_at = ?`)
      .bind(user.id, now, now)
  ]);
  if (task.created_by) {
    await notifyUser(env, task.created_by, {
      title: `${user.name} accepted "${task.title}"`,
      message: `${user.name} has accepted to work on "${task.title}". You'll be notified again once it's submitted.`,
      emailSubject: 'YAN Volunteer Room: task claimed'
    });
  }
  return json({ ok: true }, 200, cors);
}

// Whoever has gone longest without claiming anything (or has never claimed) is first
// in line. Not everyone is in this queue - only members who've claimed a task before,
// so this is a rotation among people who've actually shown up before, not a broadcast
// to all 160+ members. New members who claim their first task join the queue then.
async function getVolunteerQueue(env) {
  const { results } = await env.DB.prepare(
    `SELECT u.id, u.name, u.photo_url, q.last_claimed_at FROM volunteer_queue q
     JOIN users u ON u.id = q.user_id ORDER BY q.last_claimed_at ASC`
  ).all();
  return results.map(r => ({ userId: r.id, name: r.name, photoUrl: r.photo_url, lastClaimedAt: r.last_claimed_at }));
}

// Kept as the client-facing "queue" endpoint for compatibility, but now backed by the
// real feedback.html monthly availability list (see getOrderedVolunteerAvailability),
// not the old D1-only claim history - that was the actual bug: a brand new queue that
// ignored the volunteer list you already had.
async function getVolunteerQueueHandler(request, env, cors, url) {
  // Admin-only: this now surfaces the curated roster (names + emails), not a public list.
  const { error } = await requireAdmin(request, env, cors);
  if (error) return error;
  const month = url.searchParams.get('month') || MONTH_ABBREVS[new Date().getMonth()];
  return json({ month, queue: await getOrderedVolunteerAvailability(env, month) }, 200, cors);
}

async function emailVolunteerQueue(request, env, cors) {
  const { error } = await requireAdmin(request, env, cors);
  if (error) return error;
  const body = await request.json();
  if (!body.subject || !body.message) return json({ error: 'Subject and message required' }, 400, cors);
  const month = body.month || MONTH_ABBREVS[new Date().getMonth()];
  const people = await getOrderedVolunteerAvailability(env, month);
  await sendToEach(people, p => sendEmail(env, { to: p.email, name: p.name, subject: body.subject, message: body.message }));
  return json({ ok: true, sentTo: people.length }, 200, cors);
}

// Compose-in-place messaging to a single person (volunteer or head) - no mailto:, sent
// server-side the same way the newsletter feature already works, not handed off to
// whatever mail client happens to be configured locally.
async function messageOnePerson(request, env, cors) {
  const { error } = await requireAdmin(request, env, cors);
  if (error) return error;
  const body = await request.json();
  if (!body.email || !body.subject || !body.message) return json({ error: 'email, subject and message are required' }, 400, cors);
  await sendEmail(env, { to: body.email, subject: body.subject, message: body.message });
  return json({ ok: true }, 200, cors);
}

// Raw-body upload straight to R2 (not the Cloudinary preset used elsewhere in the site,
// which has a hard 10MB cap - real Google Meet recordings and edited videos routinely
// exceed that). The client sends the file as the request body directly (not
// multipart/form-data), so this streams straight through to R2 without ever buffering
// the whole file in the Worker's memory - the only ceiling is Cloudflare's own request
// body size limit, not anything this code imposes.
// Forces a real download instead of the browser trying to play/render the file inline -
// necessary because the <a download> attribute is ignored by browsers for cross-origin
// links (this R2 URL is a different origin than the site), and fetching a multi-GB file
// into memory first just to trigger a blob download isn't viable. Setting this at upload
// time makes R2 itself send the header, so it works at any file size, streamed straight
// from R2 to disk.
function contentDispositionFor(filename) {
  const safe = filename.replace(/[\r\n"]/g, '_');
  return `attachment; filename="${safe}"`;
}

async function uploadMedia(request, env, cors, url) {
  const { error, user } = await requireUser(request, env, cors);
  if (error) return error;
  const filename = decodeURIComponent(url.searchParams.get('filename') || 'file');
  const contentType = request.headers.get('Content-Type') || 'application/octet-stream';
  const key = `${user.id}/${Date.now()}-${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
  await env.MEDIA.put(key, request.body, { httpMetadata: { contentType, contentDisposition: contentDispositionFor(filename) } });
  return json({ url: env.MEDIA_PUBLIC_BASE + '/' + key }, 201, cors);
}

function mediaKey(userId, filename) {
  return `${userId}/${Date.now()}-${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
}

// Large video uploads (Google Meet recordings, edited hour-long videos - routinely
// multiple GB) can't go through uploadMedia() above: a single request streamed straight
// to a Worker still has to fit under Cloudflare's platform request-size ceiling, which
// is nowhere near "several GB". Splitting the file into small chunks client-side means
// every individual HTTP request stays tiny regardless of total file size - only R2's
// own multipart limits apply (5GiB/part, 10,000 parts => tens of TB in practice).
async function initMultipartUpload(request, env, cors, url) {
  const { error, user } = await requireUser(request, env, cors);
  if (error) return error;
  const filename = decodeURIComponent(url.searchParams.get('filename') || 'file');
  const contentType = url.searchParams.get('contentType') || 'application/octet-stream';
  const key = mediaKey(user.id, filename);
  const upload = await env.MEDIA.createMultipartUpload(key, { httpMetadata: { contentType, contentDisposition: contentDispositionFor(filename) } });
  return json({ key: upload.key, uploadId: upload.uploadId }, 201, cors);
}

async function uploadMultipartPart(request, env, cors, url) {
  const { error } = await requireUser(request, env, cors);
  if (error) return error;
  const key = url.searchParams.get('key');
  const uploadId = url.searchParams.get('uploadId');
  const partNumber = parseInt(url.searchParams.get('partNumber'), 10);
  if (!key || !uploadId || !partNumber) return json({ error: 'key, uploadId and partNumber are required' }, 400, cors);
  const upload = env.MEDIA.resumeMultipartUpload(key, uploadId);
  const part = await upload.uploadPart(partNumber, request.body);
  return json({ partNumber, etag: part.etag }, 200, cors);
}

async function completeMultipartUpload(request, env, cors) {
  const { error } = await requireUser(request, env, cors);
  if (error) return error;
  const body = await request.json();
  const { key, uploadId, parts } = body;
  if (!key || !uploadId || !Array.isArray(parts) || !parts.length) return json({ error: 'key, uploadId and parts are required' }, 400, cors);
  const upload = env.MEDIA.resumeMultipartUpload(key, uploadId);
  await upload.complete(parts);
  return json({ url: env.MEDIA_PUBLIC_BASE + '/' + key }, 201, cors);
}

async function abortMultipartUpload(request, env, cors) {
  const { error } = await requireUser(request, env, cors);
  if (error) return error;
  const { key, uploadId } = await request.json();
  if (!key || !uploadId) return json({ error: 'key and uploadId are required' }, 400, cors);
  const upload = env.MEDIA.resumeMultipartUpload(key, uploadId);
  await upload.abort().catch(() => {});
  return json({ ok: true }, 200, cors);
}

async function getHeadsHandler(request, env, cors) {
  const { error } = await requireUser(request, env, cors);
  if (error) return error;
  const { results } = await env.DB.prepare(
    `SELECT id, name, email, department FROM users WHERE is_dept_head = 1 ORDER BY department ASC`
  ).all();
  return json({ heads: results.map(h => ({ userId: h.id, name: h.name, email: h.email, department: h.department })) }, 200, cors);
}

async function assignHead(request, env, cors) {
  const { error } = await requireAdmin(request, env, cors);
  if (error) return error;
  const { userId, department } = await request.json();
  if (!userId || !department) return json({ error: 'userId and department required' }, 400, cors);
  const user = await env.DB.prepare('SELECT id FROM users WHERE id = ?').bind(userId).first();
  if (!user) return json({ error: 'User not found' }, 404, cors);
  await env.DB.prepare('UPDATE users SET is_dept_head = 1, department = ?, updated_at = ? WHERE id = ?')
    .bind(department, Date.now(), userId).run();
  return json({ ok: true }, 200, cors);
}

async function removeHead(request, env, cors, userId) {
  const { error } = await requireAdmin(request, env, cors);
  if (error) return error;
  await env.DB.prepare('UPDATE users SET is_dept_head = 0, updated_at = ? WHERE id = ?').bind(Date.now(), userId).run();
  return json({ ok: true }, 200, cors);
}

async function searchUsers(request, env, cors, url) {
  const { error } = await requireAdmin(request, env, cors);
  if (error) return error;
  const q = (url.searchParams.get('q') || '').trim();
  if (q.length < 2) return json({ users: [] }, 200, cors);
  const like = '%' + q + '%';
  const { results } = await env.DB.prepare(
    `SELECT id, name, email, department FROM users WHERE name LIKE ? OR email LIKE ? LIMIT 15`
  ).bind(like, like).all();
  return json({ users: results.map(u => ({ userId: u.id, name: u.name, email: u.email, department: u.department })) }, 200, cors);
}

// Lets admin cross-reference an external list (e.g. Firestore join-request submissions,
// which don't automatically become D1 accounts) against who's actually registered, so
// "hasn't joined yet" can be computed live instead of tracked as separate state -
// someone registering just makes them stop showing up here on the next check.
function toFirestoreFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === null || v === undefined) continue;
    if (v instanceof Date) fields[k] = { timestampValue: v.toISOString() };
    else if (typeof v === 'number') fields[k] = { doubleValue: v };
    else if (typeof v === 'boolean') fields[k] = { booleanValue: v };
    else fields[k] = { stringValue: String(v) };
  }
  return fields;
}

// content-worker writes join-request submissions to D1 (join_requests) as the system
// of record, but admin.html's existing approval queue reads Firestore's joinRequests
// collection directly and wasn't rebuilt for D1 - mirroring here (best-effort, called
// via service binding right after the D1 insert) keeps new submissions visible in the
// admin UI that already exists, instead of requiring that UI to be rebuilt right now.
async function mirrorJoinRequestToFirestore(request, env, cors) {
  const body = await request.json();
  try {
    const accessToken = await getFirestoreAccessToken(env);
    const res = await fetch(
      `https://firestore.googleapis.com/v1/projects/young-africans-network/databases/(default)/documents/joinRequests`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + accessToken },
        body: JSON.stringify({ fields: toFirestoreFields({ ...body, status: 'pending', submittedAt: new Date() }) })
      }
    );
    if (!res.ok) console.error('Firestore mirror failed:', await res.text());
  } catch (e) { console.error('Firestore mirror failed:', e.message); }
  return json({ ok: true }, 200, cors);
}

// Same mirror pattern as mirrorJoinRequestToFirestore, for leadership-application.html's
// 2026 recruitment form - plus an admin email/popup notify, since a leadership applicant
// is higher-stakes than a routine join request and shouldn't sit unseen until someone
// happens to open that admin tab.
async function mirrorLeadershipApplicationToFirestore(request, env, cors) {
  const body = await request.json();
  try {
    const accessToken = await getFirestoreAccessToken(env);
    const res = await fetch(
      `https://firestore.googleapis.com/v1/projects/young-africans-network/databases/(default)/documents/leadershipApplications`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + accessToken },
        body: JSON.stringify({ fields: toFirestoreFields({ ...body, status: 'pending', submittedAt: new Date() }) })
      }
    );
    if (!res.ok) console.error('Firestore mirror failed:', await res.text());
  } catch (e) { console.error('Firestore mirror failed:', e.message); }

  await notifyAdmins(env, {
    title: 'New Leadership Application: ' + (body.fullName || body.name || 'Someone') + (body.position ? ' — ' + body.position : ''),
    message: (body.fullName || body.name || 'Someone') + ' applied for ' + (body.position || 'a leadership/management position') + '. Review it in Admin > Leadership Applications.',
    emailSubject: 'New YAN Leadership Application'
  }).catch(() => {});

  return json({ ok: true }, 200, cors);
}

// Real admin CRUD for the public partners.html list (content-worker serves the public
// read side of the same `partners` table) - previously there was no way to add a
// partner at all, so the page was hardcoded to one.
async function listPartnersAdmin(request, env, cors) {
  const { error } = await requireAdmin(request, env, cors);
  if (error) return error;
  const { results } = await env.DB.prepare('SELECT * FROM partners ORDER BY display_order ASC, created_at ASC').all();
  return json({ partners: results.map(p => ({
    id: p.id, name: p.name, logoUrl: p.logo_url, tagline: p.tagline, description: p.description,
    offerings: p.offerings ? JSON.parse(p.offerings) : [], websiteUrl: p.website_url,
    displayOrder: p.display_order, active: !!p.active
  })) }, 200, cors);
}

async function createPartner(request, env, cors) {
  const { error } = await requireAdmin(request, env, cors);
  if (error) return error;
  const body = await request.json();
  if (!body.name) return json({ error: 'Name is required' }, 400, cors);
  const id = newId();
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO partners (id,name,logo_url,tagline,description,offerings,website_url,display_order,active,created_at,updated_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(id, body.name, body.logoUrl || null, body.tagline || null, body.description || null,
    JSON.stringify(body.offerings || []), body.websiteUrl || null, body.displayOrder || 0,
    body.active === false ? 0 : 1, now, now).run();
  return json({ id }, 201, cors);
}

async function updatePartner(request, env, cors, id) {
  const { error } = await requireAdmin(request, env, cors);
  if (error) return error;
  const existing = await env.DB.prepare('SELECT id FROM partners WHERE id = ?').bind(id).first();
  if (!existing) return json({ error: 'Not found' }, 404, cors);
  const body = await request.json();
  if (!body.name) return json({ error: 'Name is required' }, 400, cors);
  await env.DB.prepare(
    `UPDATE partners SET name=?, logo_url=?, tagline=?, description=?, offerings=?, website_url=?, display_order=?, active=?, updated_at=? WHERE id=?`
  ).bind(body.name, body.logoUrl || null, body.tagline || null, body.description || null,
    JSON.stringify(body.offerings || []), body.websiteUrl || null, body.displayOrder || 0,
    body.active === false ? 0 : 1, Date.now(), id).run();
  return json({ ok: true }, 200, cors);
}

async function deletePartner(request, env, cors, id) {
  const { error } = await requireAdmin(request, env, cors);
  if (error) return error;
  await env.DB.prepare('DELETE FROM partners WHERE id = ?').bind(id).run();
  return json({ ok: true }, 200, cors);
}

async function checkRegisteredEmails(request, env, cors) {
  const { error } = await requireAdmin(request, env, cors);
  if (error) return error;
  const { emails } = await request.json();
  if (!Array.isArray(emails) || !emails.length) return json({ registered: [] }, 200, cors);
  const lower = [...new Set(emails.map(e => (e || '').toLowerCase().trim()).filter(Boolean))];
  const registered = [];
  const BATCH = 100; // stay well under D1/SQLite's bound-parameter ceiling
  for (let i = 0; i < lower.length; i += BATCH) {
    const batch = lower.slice(i, i + BATCH);
    const placeholders = batch.map(() => '?').join(',');
    const { results } = await env.DB.prepare(`SELECT email FROM users WHERE email IN (${placeholders})`).bind(...batch).all();
    registered.push(...results.map(r => r.email.toLowerCase()));
  }
  return json({ registered }, 200, cors);
}

const MONTH_ABBREVS = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];

// The volunteer pool for a month = admin's curated volunteer_roster, not the raw
// feedback.html signup data directly - admin explicitly adds people from that signup
// list onto the roster (and can remove them), so this only ever reflects who admin
// actually confirmed for that month. The rotation order on top of that pool = D1's
// last_claimed_at (never-claimed, or longest since claiming, first).
async function getOrderedVolunteerAvailability(env, month) {
  const { results: roster } = await env.DB.prepare('SELECT * FROM volunteer_roster WHERE month = ?').bind(month).all();
  if (!roster.length) return [];
  const userIds = roster.filter(r => r.user_id).map(r => r.user_id);
  let lastClaimedByUser = {};
  if (userIds.length) {
    const qp = userIds.map(() => '?').join(',');
    const q = await env.DB.prepare(`SELECT user_id, last_claimed_at FROM volunteer_queue WHERE user_id IN (${qp})`).bind(...userIds).all();
    lastClaimedByUser = Object.fromEntries(q.results.map(r => [r.user_id, r.last_claimed_at]));
  }
  const merged = roster.map(r => ({
    id: r.id, name: r.name, email: r.email, userId: r.user_id || null,
    skills: r.skills ? JSON.parse(r.skills) : [],
    lastClaimedAt: r.user_id ? (lastClaimedByUser[r.user_id] || 0) : 0
  }));
  merged.sort((a, b) => a.lastClaimedAt - b.lastClaimedAt);
  return merged;
}

// Candidates to add to the roster = feedback.html's "which months can you volunteer"
// signups (Firestore) for that month, minus whoever's already on the roster.
async function getVolunteerCandidates(request, env, cors, url) {
  const { error } = await requireAdmin(request, env, cors);
  if (error) return error;
  const month = url.searchParams.get('month') || MONTH_ABBREVS[new Date().getMonth()];
  const [people, roster] = await Promise.all([
    getFirestoreVolunteersForMonth(env, month),
    env.DB.prepare('SELECT email FROM volunteer_roster WHERE month = ?').bind(month).all()
  ]);
  const onRoster = new Set(roster.results.map(r => r.email.toLowerCase()));
  return json({ month, candidates: people.filter(p => !onRoster.has(p.email.toLowerCase())) }, 200, cors);
}

async function addToVolunteerRoster(request, env, cors) {
  const { error, user } = await requireAdmin(request, env, cors);
  if (error) return error;
  const body = await request.json();
  const { month, email, name, skills } = body;
  if (!month || !email || !name) return json({ error: 'month, email and name are required' }, 400, cors);
  const matched = await env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email.toLowerCase()).first();
  await env.DB.prepare(
    `INSERT INTO volunteer_roster (id,month,user_id,email,name,added_by,added_at,skills) VALUES (?,?,?,?,?,?,?,?)
     ON CONFLICT(month,email) DO NOTHING`
  ).bind(newId(), month, matched?.id || null, email.toLowerCase(), name, user.id, Date.now(),
    Array.isArray(skills) && skills.length ? JSON.stringify(skills) : null).run();
  return json({ ok: true }, 201, cors);
}

async function removeFromVolunteerRoster(request, env, cors, id) {
  const { error } = await requireAdmin(request, env, cors);
  if (error) return error;
  await env.DB.prepare('DELETE FROM volunteer_roster WHERE id = ?').bind(id).run();
  return json({ ok: true }, 200, cors);
}


// Two-phase so the "Submit" button never blocks on a large file finishing its upload:
// phase 1 (no submittedFileUrl) fires the instant the user clicks Submit, marking the
// task as submitted-but-uploading so it's visibly claimed and can't be double-submitted,
// without anything for a head to review yet. Phase 2 (submittedFileUrl present) is
// called once the background upload actually finishes, finalizes the real status, and
// is the only point that notifies the head - there's nothing to review before then.
async function submitTask(request, env, cors, id) {
  const { error, user } = await requireUser(request, env, cors);
  if (error) return error;
  const task = await env.DB.prepare('SELECT * FROM volunteer_tasks WHERE id = ?').bind(id).first();
  if (!task) return json({ error: 'Not found' }, 404, cors);
  if (task.claimed_by !== user.id) return json({ error: 'Only the person who claimed this can submit it' }, 403, cors);
  const body = await request.json().catch(() => ({}));
  const now = Date.now();

  if (!body.submittedFileUrl) {
    await env.DB.prepare(`UPDATE volunteer_tasks SET status = 'submitted_uploading', updated_at = ? WHERE id = ?`)
      .bind(now, id).run();
    return json({ ok: true, uploading: true }, 200, cors);
  }

  const alreadyNotified = task.status === 'submitted' && !!task.submitted_file_url;
  await env.DB.prepare(`UPDATE volunteer_tasks SET status = 'submitted', submitted_file_url = ?, updated_at = ? WHERE id = ?`)
    .bind(body.submittedFileUrl, now, id).run();
  if (task.created_by && !alreadyNotified) {
    await notifyUser(env, task.created_by, {
      title: `Submission ready for review: ${task.title}`,
      message: `${user.name} submitted the deliverable for "${task.title}". Open the Volunteer Room to review it: https://youngafricansnetwork.org/volunteer.html`,
      emailSubject: 'YAN Volunteer Room: submission ready for review'
    });
  }
  return json({ ok: true }, 200, cors);
}

// Lets a raw file be attached to a task after the task already exists - so admin can hit
// "Post Task" immediately and the (possibly large) raw file finishes uploading in the
// background rather than blocking the post.
async function attachRawFile(request, env, cors, id) {
  const { error, user } = await requireUser(request, env, cors);
  if (error) return error;
  const task = await env.DB.prepare('SELECT created_by, task_type, title, raw_file_url FROM volunteer_tasks WHERE id = ?').bind(id).first();
  if (!task) return json({ error: 'Not found' }, 404, cors);
  if (task.created_by !== user.id && !user.is_admin) return json({ error: 'Not allowed' }, 403, cors);
  const { rawFileUrl } = await request.json();
  if (!rawFileUrl) return json({ error: 'rawFileUrl required' }, 400, cors);
  await env.DB.prepare('UPDATE volunteer_tasks SET raw_file_url = ?, updated_at = ? WHERE id = ?').bind(rawFileUrl, Date.now(), id).run();
  // The task's creation notification was deliberately held back for exactly this
  // moment (see createTask) - the material is only actually ready to work on now.
  if (!task.raw_file_url) {
    await notifyVolunteersOfNewTask(env, { taskType: task.task_type, title: task.title });
  }
  return json({ ok: true }, 200, cors);
}

async function reviewTask(request, env, cors, id) {
  const { error } = await requireAdminOrHead(request, env, cors);
  if (error) return error;
  const task = await env.DB.prepare('SELECT * FROM volunteer_tasks WHERE id = ?').bind(id).first();
  if (!task) return json({ error: 'Not found' }, 404, cors);
  const body = await request.json();
  const now = Date.now();
  if (body.approved) {
    const points = 15;
    await env.DB.batch([
      env.DB.prepare(`UPDATE volunteer_tasks SET status = 'approved', review_note = ?, points_awarded = ?, updated_at = ? WHERE id = ?`)
        .bind(body.note || '', points, now, id),
      env.DB.prepare(`INSERT INTO points_history (id,user_id,action,description,points,created_at) VALUES (?,?,?,?,?,?)`)
        .bind(newId(), task.claimed_by, 'volunteer_task_approved', 'Completed: ' + task.title, points, now),
      env.DB.prepare(`INSERT INTO member_points (user_id, points) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET points = points + ?`)
        .bind(task.claimed_by, points, points)
    ]);
    if (task.claimed_by) {
      await notifyUser(env, task.claimed_by, {
        title: `Approved: ${task.title}`,
        message: `Your submission for "${task.title}" was approved - +15 points awarded!${body.note ? ' Feedback: ' + body.note : ''}`,
        emailSubject: 'YAN Volunteer Room: your submission was approved'
      });
    }
  } else {
    await env.DB.prepare(`UPDATE volunteer_tasks SET status = 'changes_requested', review_note = ?, updated_at = ? WHERE id = ?`)
      .bind(body.note || '', now, id).run();
    if (task.claimed_by) {
      await notifyUser(env, task.claimed_by, {
        title: `Changes requested: ${task.title}`,
        message: `Changes were requested on your submission for "${task.title}".${body.note ? ' Feedback: ' + body.note : ''} Open the Volunteer Room to resubmit: https://youngafricansnetwork.org/volunteer.html`,
        emailSubject: 'YAN Volunteer Room: changes requested'
      });
    }
  }
  return json({ ok: true }, 200, cors);
}

async function deleteTask(request, env, cors, id) {
  const { error } = await requireAdmin(request, env, cors);
  if (error) return error;
  await env.DB.prepare('DELETE FROM volunteer_tasks WHERE id = ?').bind(id).run();
  return json({ ok: true }, 200, cors);
}

async function recordYoutubePublish(request, env, cors, id) {
  const { error } = await requireAdmin(request, env, cors);
  if (error) return error;
  const { youtubeUrl } = await request.json();
  if (!youtubeUrl) return json({ error: 'youtubeUrl required' }, 400, cors);
  await env.DB.prepare('UPDATE volunteer_tasks SET youtube_url = ?, updated_at = ? WHERE id = ?')
    .bind(youtubeUrl, Date.now(), id).run();
  return json({ ok: true }, 200, cors);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const allowedOrigins = (env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
    const cors = corsHeaders(origin, allowedOrigins);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });

    try {
      const path = url.pathname;

      if (path === '/api/newsletter/send' && request.method === 'POST') return await sendNewsletterHandler(request, env, cors, ctx);
      if (path === '/api/sessions' && request.method === 'POST') return await createSessionHandler(request, env, cors);
      if (path === '/api/sessions' && request.method === 'GET') return await listSessions(request, env, cors, url);

      const sessionMatch = path.match(/^\/api\/sessions\/([^/]+)(\/(.+))?$/);
      if (sessionMatch) {
        const [, id, , sub] = sessionMatch;
        if (!sub && request.method === 'GET') return await getSessionDetail(env, cors, id);
        if (!sub && request.method === 'DELETE') return await deleteSession(request, env, cors, id);
        if (!sub && request.method === 'PUT') return await updateSessionHandler(request, env, cors, id);
        if (sub === 'confirm' && request.method === 'POST') return await confirmSession(request, env, cors, id);
        if (sub === 'complete' && request.method === 'POST') return await markSessionComplete(request, env, cors, id);
        if (sub === 'prep-complete' && request.method === 'POST') return await markPrepComplete(request, env, cors, id);
        if (sub === 'needs-help' && request.method === 'POST') return await flagNeedsHelp(request, env, cors, id);
        if (sub === 'guests' && request.method === 'POST') return await addGuest(request, env, cors, id);
        if (sub === 'speaker-photo' && request.method === 'POST') return await setSpeakerPhoto(request, env, cors, id);
        if (sub === 'checkin' && request.method === 'POST') return await checkIn(request, env, cors, id);
        if (sub === 'attendance' && request.method === 'GET') return await getAttendance(request, env, cors, id);
        if (sub === 'attendance/mark' && request.method === 'POST') return await markAttendance(request, env, cors, id);
        if (sub === 'roles' && request.method === 'POST') return await addRole(request, env, cors, id);
        if (sub === 'rsvp' && request.method === 'GET') return await getRsvpInfo(env, cors, id, url.searchParams.get('u'));
        if (sub === 'rsvp' && request.method === 'POST') return await submitRsvp(request, env, cors, id);
        if (sub === 'rsvp-roster' && request.method === 'GET') return await getRsvpRoster(request, env, cors, id);

        const guestConfirmMatch = sub && sub.match(/^guests\/([^/]+)\/confirm$/);
        if (guestConfirmMatch && request.method === 'POST') return await confirmGuest(request, env, cors, id, guestConfirmMatch[1]);

        const roleClaimMatch = sub && sub.match(/^roles\/([^/]+)\/claim$/);
        if (roleClaimMatch && request.method === 'POST') return await claimRole(request, env, cors, id, roleClaimMatch[1]);

        const attendanceUnmarkMatch = sub && sub.match(/^attendance\/([^/]+)$/);
        if (attendanceUnmarkMatch && attendanceUnmarkMatch[1] !== 'mark' && request.method === 'DELETE') return await unmarkAttendance(request, env, cors, id, attendanceUnmarkMatch[1]);
      }

      if (path === '/api/attendance-register' && request.method === 'GET') return await getAttendanceRegister(request, env, cors, url);
      if (path === '/api/attendance-from-feedback' && request.method === 'POST') return await markAttendanceFromFeedback(request, env, cors);

      if (path === '/api/volunteer-tasks' && request.method === 'POST') return await createTask(request, env, cors);
      if (path === '/api/volunteer-tasks' && request.method === 'GET') return await listTasks(request, env, cors, url);

      const taskMatch = path.match(/^\/api\/volunteer-tasks\/([^/]+)(\/(claim|submit|review|youtube|raw-file))?$/);
      if (taskMatch) {
        const [, id, , sub] = taskMatch;
        if (!sub && request.method === 'DELETE') return await deleteTask(request, env, cors, id);
        if (sub === 'claim' && request.method === 'POST') return await claimTask(request, env, cors, id);
        if (sub === 'submit' && request.method === 'POST') return await submitTask(request, env, cors, id);
        if (sub === 'review' && request.method === 'POST') return await reviewTask(request, env, cors, id);
        if (sub === 'youtube' && request.method === 'POST') return await recordYoutubePublish(request, env, cors, id);
        if (sub === 'raw-file' && request.method === 'POST') return await attachRawFile(request, env, cors, id);
      }

      if (path === '/api/volunteer-queue' && request.method === 'GET') return await getVolunteerQueueHandler(request, env, cors, url);
      if (path === '/api/volunteer-candidates' && request.method === 'GET') return await getVolunteerCandidates(request, env, cors, url);
      if (path === '/api/volunteer-roster' && request.method === 'POST') return await addToVolunteerRoster(request, env, cors);
      const rosterMatch = path.match(/^\/api\/volunteer-roster\/([^/]+)$/);
      if (rosterMatch && request.method === 'DELETE') return await removeFromVolunteerRoster(request, env, cors, rosterMatch[1]);
      if (path === '/api/volunteer-queue/email' && request.method === 'POST') return await emailVolunteerQueue(request, env, cors);
      if (path === '/api/message' && request.method === 'POST') return await messageOnePerson(request, env, cors);
      if (path === '/api/upload' && request.method === 'POST') return await uploadMedia(request, env, cors, url);
      if (path === '/api/upload/init' && request.method === 'POST') return await initMultipartUpload(request, env, cors, url);
      if (path === '/api/upload/part' && request.method === 'PUT') return await uploadMultipartPart(request, env, cors, url);
      if (path === '/api/upload/complete' && request.method === 'POST') return await completeMultipartUpload(request, env, cors);
      if (path === '/api/upload/abort' && request.method === 'POST') return await abortMultipartUpload(request, env, cors);
      if (path === '/api/heads' && request.method === 'GET') return await getHeadsHandler(request, env, cors);
      if (path === '/api/heads' && request.method === 'POST') return await assignHead(request, env, cors);
      const headRemoveMatch = path.match(/^\/api\/heads\/([^/]+)$/);
      if (headRemoveMatch && request.method === 'DELETE') return await removeHead(request, env, cors, headRemoveMatch[1]);
      if (path === '/api/users/search' && request.method === 'GET') return await searchUsers(request, env, cors, url);
      if (path === '/api/users/check-emails' && request.method === 'POST') return await checkRegisteredEmails(request, env, cors);
      if (path === '/api/partners' && request.method === 'GET') return await listPartnersAdmin(request, env, cors);
      if (path === '/api/partners' && request.method === 'POST') return await createPartner(request, env, cors);
      const partnerMatch = path.match(/^\/api\/partners\/([^/]+)$/);
      if (partnerMatch && request.method === 'PUT') return await updatePartner(request, env, cors, partnerMatch[1]);
      if (partnerMatch && request.method === 'DELETE') return await deletePartner(request, env, cors, partnerMatch[1]);
      if (path === '/api/internal/mirror-join-request' && request.method === 'POST') return await mirrorJoinRequestToFirestore(request, env, cors);
      if (path === '/api/internal/mirror-leadership-application' && request.method === 'POST') return await mirrorLeadershipApplicationToFirestore(request, env, cors);

      return json({ error: 'Not found' }, 404, cors);
    } catch (e) {
      console.error(e);
      return json({ error: e.message || 'Internal error' }, 500, cors);
    }
  },

  // Daily cron: reminds an assigned head at 5/3/1 days before their session if they
  // still haven't confirmed, without spamming - each tier only fires once.
  async scheduled(event, env, ctx) {
    if (event.cron === '0 * * * *') {
      await refreshPublicStats(env);
      return;
    }

    // 6-hours-before-7pm-CAT head alert: sessions always run 7pm CAT (UTC+2) = 17:00 UTC,
    // so this fires at 11:00 UTC same day - a separate cron tier from the 5/3/1-day
    // confirmation reminders below, checked first so it doesn't fall through to those.
    if (event.cron === '0 11 * * *') {
      const today = new Date().toISOString().slice(0, 10);
      const { results } = await env.DB.prepare(
        `SELECT * FROM dept_sessions WHERE session_date = ? AND assigned_head_id IS NOT NULL AND attendance_alert_sent = 0 AND status != 'cancelled'`
      ).bind(today).all();
      for (const s of results) {
        const count = await env.DB.prepare('SELECT COUNT(*) as c FROM session_rsvps WHERE session_id = ? AND attending = 1').bind(s.id).first();
        await notifyUser(env, s.assigned_head_id, {
          title: `${count.c} member${count.c === 1 ? '' : 's'} attending tonight's session`,
          message: `${count.c} member${count.c === 1 ? '' : 's'} are attending the session you are hosting: "${s.topic}" at 7pm CAT tonight. Young Africans Network wishes you the very best.`,
          emailSubject: `YAN: ${count.c} member${count.c === 1 ? '' : 's'} attending your session tonight`
        });
        await env.DB.prepare('UPDATE dept_sessions SET attendance_alert_sent = 1 WHERE id = ?').bind(s.id).run();
      }
      return;
    }

    const now = Date.now();
    const { results } = await env.DB.prepare(
      `SELECT * FROM dept_sessions WHERE status = 'awaiting_confirmation' AND assigned_head_id IS NOT NULL`
    ).all();
    for (const s of results) {
      const daysUntil = Math.round((new Date(s.session_date + 'T00:00:00').getTime() - now) / 86400000);
      let tier = null;
      if (daysUntil === 5 && !s.reminder_5_sent) tier = 5;
      else if (daysUntil === 3 && !s.reminder_3_sent) tier = 3;
      else if (daysUntil === 1 && !s.reminder_1_sent) tier = 1;
      if (!tier) continue;
      await notifyUser(env, s.assigned_head_id, {
        title: `Reminder: ${s.topic} is in ${tier} day${tier === 1 ? '' : 's'}`,
        message: `Your department is leading "${s.topic}" on ${s.session_date} and it isn't confirmed yet. Please confirm and prepare.`,
        emailSubject: `YAN reminder: confirm your session (${tier} day${tier === 1 ? '' : 's'} left)`
      });
      await env.DB.prepare(`UPDATE dept_sessions SET reminder_${tier}_sent = 1 WHERE id = ?`).bind(s.id).run();
    }
  }
};
