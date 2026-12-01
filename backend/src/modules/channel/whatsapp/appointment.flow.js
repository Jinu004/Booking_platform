// WhatsApp appointment booking by clock time, for clinics with booking_mode 'appointment' AND the tenant_configs key
// ai_appointment_booking = 'true' (see utils/appointmentFlag.js). Every other clinic never reaches this code.
//
// The patient says a day and time ("Saturday 5 pm"); the flow reads it with utils/dayTimeParse.js, offers up to 3 nearest free times
// as reply buttons, and books the tapped one with createAppointmentBooking (doctor row lock + overlap check). All messages are plain
// text or interactive replies inside the patient's open 24-hour window; no template is sent here.
//
// Layout: pure helpers (exported for tests) -> createFlow(deps) (the state machine; deps injected) -> handleIncoming / startFromTool
// (the real wiring used by the webhook and the AI tool).
//
// Ids (distinct from every token-flow id): aptdoc|<doctorId>, aptday|<doctorId>|YYYY-MM-DD, apt|<doctorId>|YYYY-MM-DD|HHMM,
// aptpat|<patientId> and aptpat|new. State: session state 'apt' with step apt_doctor | apt_time | apt_pick | apt_patient | apt_name.

const { parseDayAndTime } = require('../../../utils/dayTimeParse');
const { isAppointmentBookingOn } = require('../../../utils/appointmentFlag');
const { validatePatientName } = require('../../../utils/patientName');

const MAX_DAYS_AHEAD = 14;
const MIN_LEAD_MINUTES = 30;
const APT_ID_RE = /^(aptdoc|aptday|apt|aptpat|aptmiss)\|/;
const GREETINGS = ['hi', 'hello', 'hey', 'hii', 'helo', 'hai', 'hiya', 'start', 'menu'];

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

const toMinutes = (hhmm) => { const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + m; };
const hhmm = (minutes) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
const compact = (minutes) => hhmm(minutes).replace(':', '');
const fromCompact = (text) => (/^\d{4}$/.test(text) ? toMinutes(`${text.slice(0, 2)}:${text.slice(2)}`) : null);

/** "5:00 PM" for minutes from midnight (0 gives "12:00 AM") */
function formatTimeLabel(minutes) {
  const h = Math.floor(minutes / 60);
  return `${h % 12 || 12}:${String(minutes % 60).padStart(2, '0')} ${h >= 12 ? 'PM' : 'AM'}`;
}

/** "Sat 25 Oct" for a YYYY-MM-DD date */
function formatDateLabel(dateStr) {
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return `${days[dt.getUTCDay()]} ${dt.getUTCDate()} ${months[dt.getUTCMonth()]}`;
}

/** "Dr " in front of the doctor's name unless it already starts with "Dr" (with or without a full stop): "Dr. Ajesh", "Dr Lena Thomas" */
function buildDoctorLabel(name) {
  const clean = String(name || '').trim();
  if (!clean) return '';
  return /^dr\b\.?/i.test(clean) ? clean : `Dr ${clean}`;
}

/** "Sat, 25 Oct 2026" for a YYYY-MM-DD date */
function formatConfirmDate(dateStr) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${days[dt.getUTCDay()]}, ${dt.getUTCDate()} ${months[dt.getUTCMonth()]} ${dt.getUTCFullYear()}`;
}

/** The text sent after a successful booking. The Patient line is left out when there is no patient name. */
function buildConfirmationText({ patientName, doctorName, dateText, timeText }) {
  const patient = String(patientName || '').trim();
  return [
    '✅ Appointment confirmed',
    '',
    ...(patient ? [`Patient: ${patient}`] : []),
    `Doctor: ${buildDoctorLabel(doctorName)}`,
    `Date: ${dateText}`,
    `Time: ${timeText}`,
    '',
    'Please arrive 10 minutes early. To cancel or change, reply CANCEL.'
  ].join('\n');
}

/** "Sat, 25 Oct" for a YYYY-MM-DD date */
function formatShortDate(dateStr) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  return `${days[dt.getUTCDay()]}, ${dt.getUTCDate()} ${months[dt.getUTCMonth()]}`;
}

/** The full weekday name ("Saturday") for a YYYY-MM-DD date */
function weekdayName(dateStr) {
  const [y, m, d] = String(dateStr).split('-').map(Number);
  const names = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  return names[new Date(Date.UTC(y, m - 1, d)).getUTCDay()] || '';
}

// The patient-facing wording of the flow, in one place. A missing value gives the plain sentence without it (never "null" or "undefined").
// Not here: the booking confirmation (buildConfirmationText), button titles and the clinic's own handoff and out-of-hours texts.
const MESSAGES = {
  greeting: (clinicName) => {
    const name = String(clinicName || '').trim();
    return name ? `Hello! 👋 Welcome to ${name}. How can we help you today?` : 'Hello! 👋 How can we help you today?';
  },
  whichDoctor: () => 'Sure, happy to help. Which doctor would you like to see?',
  askDayTime: () => 'Sure! When would be convenient for you? You can type something like “today evening” or “Saturday 5 pm”.',
  offerTimes: (doctorLabel, dateText) => (doctorLabel && dateText ? `Here are the nearest times for ${doctorLabel} on ${dateText}:` : 'Here are the nearest times:'),
  onlyDay: (weekday) => (weekday ? `Got it, ${weekday}. What time suits you? For example “5 pm”.` : 'What time suits you? For example “5 pm”.'),
  onlyTime: (timeText) => (timeText ? `${timeText} works. Which day would you like, today or tomorrow?` : 'Which day would you like, today or tomorrow?'),
  choosePatient: () => 'Who is the appointment for?',
  askName: () => 'May I have the patient\'s full name, please?',
  slotTaken: () => 'Sorry, that time was just taken. Here are the nearest times still free:',
  noFreeThatDay: (doctorLabel, weekday) => (doctorLabel && weekday
    ? `I'm sorry, ${doctorLabel} has no free times on ${weekday}. These days have openings:`
    : 'I\'m sorry, there are no free times on that day. These days have openings:'),
  didntCatch: () => 'Sorry, I didn\'t catch that. You can type something like “tomorrow 5 pm” or choose a day below.',
  alreadyBooked: (doctorLabel, weekday) => (doctorLabel && weekday
    ? `You already have an appointment with ${doctorLabel} on ${weekday}. To change it, reply CANCEL and I'll help you book a new time.`
    : 'You already have an appointment that day. To change it, reply CANCEL and I\'ll help you book a new time.'),
  handoff: () => 'No problem, I\'ll ask our team to help you. They\'ll reply shortly.',
  genericFailure: () => 'Sorry, something went wrong on our side. Please try again, or call the clinic and we\'ll sort it out.',
  // The miss ladder (a typed reply the current step cannot use): hint, then three buttons, then the staff handoff
  exited: () => 'No problem, I\'ve stopped this booking. Say Hi any time to book, or tap Check My Booking to change an existing appointment.',
  missTimeKnownDay: () => 'Sorry, I didn\'t catch a time. Please type a time like 5 pm, or reply Cancel to stop.',
  missTimeNoDay: () => `${MESSAGES.didntCatch()} Or reply Cancel to stop.`,
  missPick: () => 'Please tap one of the times above, or type a different time like 6 pm. Reply Cancel to stop.',
  missDoctor: () => 'Please choose a doctor from the list, or reply Cancel to stop.',
  missPatient: () => 'Please choose from the list above, or tap New patient. Reply Cancel to stop.',
  missName: () => 'Please type the patient\'s full name, for example Anu Mathew. Reply Cancel to stop.',
  missChoice: () => 'Would you like to try again, talk to our staff, or stop booking?'
};

function addDaysStr(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

/** Today's date (YYYY-MM-DD) and the minutes since midnight, in IST */
function istNowParts(now) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type).value;
  return { dateStr: `${get('year')}-${get('month')}-${get('day')}`, minutes: parseInt(get('hour'), 10) * 60 + parseInt(get('minute'), 10) };
}

/**
 * The free times (minutes) that may be offered: never in the past, at least 30 minutes from now on today, and within 14 days.
 * @param {number[]} slots minutes from midnight
 * @param {string} dateStr YYYY-MM-DD
 * @param {{ dateStr: string, minutes: number }} nowIst
 */
function bookableSlots(slots, dateStr, nowIst) {
  if (dateStr < nowIst.dateStr || dateStr > addDaysStr(nowIst.dateStr, MAX_DAYS_AHEAD)) return [];
  if (dateStr === nowIst.dateStr) return slots.filter((m) => m >= nowIst.minutes + MIN_LEAD_MINUTES);
  return slots.slice();
}

/**
 * Up to n free times closest to the target (an exact match first, then by distance; equal distance: the earlier time).
 * @param {Array<number|string>} slots minutes, or HH:MM text
 * @returns {number[]} minutes, closest first
 */
function pickNearestSlots(slots, target, n = 3) {
  const minutes = [...new Set((slots || []).map((s) => (typeof s === 'string' ? toMinutes(s) : s)))].filter(Number.isFinite);
  return minutes
    .map((m) => ({ m, dist: Math.abs(m - target) }))
    .sort((a, b) => a.dist - b.dist || a.m - b.m)
    .slice(0, n)
    .map((x) => x.m);
}

/**
 * Picks one target from the candidates a bare hour gives (05:00 and 17:00): the one inside the span of the doctor's free times;
 * when both or neither are inside, the one nearer to a free time (a tie goes to the later one).
 * @param {number[]} candidates minutes
 * @param {Array<number|string>} slots free times
 */
function resolveTarget(candidates, slots) {
  if (!candidates || candidates.length === 0) return null;
  if (candidates.length === 1) return candidates[0];
  const minutes = (slots || []).map((s) => (typeof s === 'string' ? toMinutes(s) : s)).filter(Number.isFinite);
  if (minutes.length === 0) return candidates[0];
  const lo = Math.min(...minutes);
  const hi = Math.max(...minutes);
  const inside = candidates.filter((c) => c >= lo && c <= hi);
  if (inside.length === 1) return inside[0];
  const nearest = (c) => Math.min(...minutes.map((s) => Math.abs(s - c)));
  return [...candidates].sort((a, b) => nearest(a) - nearest(b) || b - a)[0];
}

const clip = (text, max) => String(text).slice(0, max);

/** Reply buttons for times: the title is the time only (max 20 characters); the date goes in the message body */
function buildTimeButtons(doctorId, dateStr, minutesList) {
  return [...minutesList].sort((a, b) => a - b).slice(0, 3).map((m) => ({ id: `apt|${doctorId}|${dateStr}|${compact(m)}`, title: clip(formatTimeLabel(m), 20) }));
}

/** Reply buttons for days (up to 3) */
function buildDayButtons(doctorId, dates, nowIst) {
  return dates.slice(0, 3).map((d) => ({
    id: `aptday|${doctorId}|${d}`,
    title: clip(nowIst && d === nowIst.dateStr ? 'Today' : nowIst && d === addDaysStr(nowIst.dateStr, 1) ? 'Tomorrow' : formatDateLabel(d), 20)
  }));
}

function buildMenuButtons() {
  return [
    { id: 'menu_book', title: 'Book Appointment' },
    { id: 'menu_check', title: 'Check My Booking' },
    { id: 'menu_staff', title: 'Talk to Staff' }
  ];
}

/**
 * A usable patient name, or null. The same rules as the coded token flow (utils/patientName.js): no question marks, request words,
 * "yes/ok/hi", digits, emoji or line breaks, at most 4 words; letters of any script, apostrophes and dots are kept.
 * HTML tags are removed first, as before.
 */
function cleanPatientName(text) {
  const withoutTags = String(text || '').replace(/<[^>]*>/g, ' ');
  const checked = validatePatientName(withoutTags);
  if (!checked) return null;
  // "Later", "Nothing", "Stop" and the other exit words are replies, not names (this flow only; the shared validator is unchanged)
  const plain = normaliseExitText(withoutTags);
  if (EXIT_WHOLE.has(plain) || plain === 'stop') return null;
  return checked.cleaned;
}

// ---------------------------------------------------------------------------
// Exit words. Checked only after a step's normal reading found nothing, so "no, 5 pm please" or "dont want morning, 6 pm" still continue.
// Marketing opt-out words (stop, unsubscribe, ...) are answered by the webhook before the flow and are not exit words here.
// ---------------------------------------------------------------------------
const EXIT_WHOLE = new Set(['cancel', 'no', 'not now', 'later', 'nothing', 'never mind', 'nevermind']);
const EXIT_WHOLE_STRICT = new Set(['cancel', 'no']); // name and patient steps: a real name is never cut off
const EXIT_LEADING = ['i dont want', 'i do not want', 'dont want', 'do not want', 'not interested', 'no thanks', 'no thank you', 'forget it'];

/** Lower case, curly apostrophes and apostrophes removed (don't -> dont), punctuation and emoji removed, spaces collapsed */
function normaliseExitText(text) {
  return String(text == null ? '' : text)
    .toLowerCase()
    .replace(/[’‘`´]/g, '')
    .replace(/'/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** True when the typed text asks to stop the booking. strict: only the whole words cancel and no (name and patient steps). */
function isExitText(text, strict = false) {
  const t = normaliseExitText(text);
  if (!t) return false;
  if ((strict ? EXIT_WHOLE_STRICT : EXIT_WHOLE).has(t)) return true;
  if (strict) return false;
  return EXIT_LEADING.some((p) => t === p || t.startsWith(`${p} `));
}

/**
 * The doctor a typed text names, or null. When several are named, a doctor named after a refusal ("i dont want Dr. X, Dr. Y please")
 * is skipped, so Dr. Y is chosen.
 */
function pickDoctorFromText(doctors, typed) {
  const lower = String(typed || '').toLowerCase().replace(/[’‘]/g, '\'');
  const hits = (doctors || [])
    .map((d) => ({ d, key: String(d.name || '').toLowerCase().replace(/^dr\.?\s*/, '') }))
    .filter((x) => x.key && lower.includes(x.key))
    .map((x) => ({ ...x, at: lower.indexOf(x.key) }))
    .sort((a, b) => a.at - b.at);
  const refused = (at) => {
    const segment = lower.slice(0, at).split(/[,;]|\bbut\b|\binstead\b|\band\b/).pop();
    return /\b(dont|don't|do not|not|no|never)\b/.test(segment);
  };
  const chosen = hits.find((h) => !refused(h.at));
  return chosen ? chosen.d : null;
}

// ---------------------------------------------------------------------------
// Doctor names written by the patient, and the doctor name the AI passes to start_appointment_booking.
// Both sides are normalized the same way: lower case, a leading "dr" dropped, dots and punctuation turned into spaces, spaces collapsed.
// Matching is by whole words (so "raj" never matches "rajesh") and needs at least 3 letters.
// ---------------------------------------------------------------------------

const MIN_NAME_LETTERS = 3;
const letterCount = (s) => (String(s).match(/[\p{L}\p{N}]/gu) || []).length;

// A doctor name as a plain key: "Dr. Hari Krishnan" -> "hari krishnan". Apostrophes stay ("d'souza").
function doctorKey(name) {
  return String(name || '')
    .toLowerCase().replace(/[’‘]/g, '\'')
    .replace(/^\s*dr(?:\.\s*|\s+|$)/, '')
    .replace(/[^\p{L}\p{N}\s']/gu, ' ')
    .replace(/\s+/g, ' ').trim();
}

// A patient text for matching: like doctorKey but commas and semicolons are kept, so the refusal logic can still split on them
function softText(text) {
  return String(text || '')
    .toLowerCase().replace(/[’‘]/g, '\'')
    .replace(/[^\p{L}\p{N}\s',;]/gu, ' ')
    .replace(/\s+/g, ' ').trim();
}

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// True when the soft text contains the key as whole words at least once without a refusal ("not Dr X", "no X", "dont want X") before it
function mentionsKey(soft, key) {
  const re = new RegExp(`(^|[\\s,;])(${key.split(' ').map(escapeRegex).join('\\s+')})(?=$|[\\s,;])`, 'g');
  let m;
  while ((m = re.exec(soft)) !== null) {
    const at = m.index + m[1].length;
    const segment = soft.slice(0, at).split(/[,;]|\bbut\b|\binstead\b|\band\b/).pop();
    if (!/\b(dont|don't|do not|not|no|never)\b/.test(segment)) return true;
  }
  return false;
}

/**
 * ALL doctors whose name the patient wrote in any of the texts (whole words, at least 3 letters, a refused doctor does not count).
 * Not resolved to one doctor here: the caller decides what several hits mean.
 */
function doctorsNamedIn(doctors, texts) {
  const softs = (texts || []).map(softText).filter(Boolean);
  if (!softs.length) return [];
  return (doctors || []).filter((d) => {
    const key = doctorKey(d.name);
    return key && letterCount(key) >= MIN_NAME_LETTERS && softs.some((soft) => mentionsKey(soft, key));
  });
}

// When one named doctor's name sits inside another named doctor's name ("Ajesh" inside "Ajesh Kumar"), the longer name is the one written
function mostSpecific(named) {
  return named.filter((a) => {
    const ka = doctorKey(a.name);
    return !named.some((b) => b !== a && ` ${doctorKey(b.name)} `.includes(` ${ka} `) && doctorKey(b.name) !== ka);
  });
}

/**
 * The doctor a name from the AI points at: { doctor, reason }. reason is 'ok', 'no_match' (nothing, or fewer than 3 letters) or 'ambiguous'.
 * An exact normalized match wins; otherwise every word of the given name must be a whole word of the doctor's name, and exactly ONE doctor
 * may qualify. A missing "Dr" or a missing dot does not matter.
 */
function resolveDoctorName(doctors, suppliedName) {
  const wanted = doctorKey(suppliedName);
  if (!wanted || letterCount(wanted) < MIN_NAME_LETTERS) return { doctor: null, reason: 'no_match' };
  const exact = (doctors || []).filter((d) => doctorKey(d.name) === wanted);
  if (exact.length === 1) return { doctor: exact[0], reason: 'ok' };
  if (exact.length > 1) return { doctor: null, reason: 'ambiguous' };
  const words = wanted.split(' ');
  const partial = (doctors || []).filter((d) => {
    const have = ` ${doctorKey(d.name)} `;
    return words.every((w) => have.includes(` ${w} `));
  });
  if (partial.length === 1) return { doctor: partial[0], reason: 'ok' };
  return { doctor: null, reason: partial.length > 1 ? 'ambiguous' : 'no_match' };
}

// ---------------------------------------------------------------------------
// The state machine. deps are injected so the whole flow can be tested without a database or WhatsApp.
//   deps.now() -> Date
//   deps.state.get/set/clear(tenantId, phone)            (conversation.flow.js shapes)
//   deps.clinic.listDoctors(tenantId) -> [{ id, name, specialization, avg_consultation_minutes }]
//   deps.clinic.getSlots(tenantId, doctor, dateStr) -> ['HH:MM', ...] (free times, appointment mode)
//   deps.clinic.visitMinutes(doctor) -> number
//   deps.clinic.createAppointment(tenantId, doctorId, input) -> booking row with .confirmation
//   deps.db.listPatients(tenantId, customerId) -> [{ id, name }]
//   deps.db.hasSameDayBooking(tenantId, doctorId, dateStr, patientId) -> boolean
//   deps.db.recentPatientTexts(conversationId) -> [string, ...] (the patient's own messages of the last 30 minutes, newest first)
//   deps.log.info / deps.log.warn
// Step functions return "specs" ({ type: 'text' | 'buttons' | 'list', ... }) that deliver() sends; startFromTool turns them into
// the tool answer instead.
// ---------------------------------------------------------------------------

function createFlow(deps) {
  const nowIst = () => istNowParts(deps.now());
  const text = (body, extra = {}) => ({ type: 'text', body, ...extra });
  const buttons = (body, btns) => ({ type: 'buttons', body, buttons: btns });

  const save = (ctx, step, d = {}) => deps.state.set(ctx.tenant.id, ctx.phone, {
    state: 'apt', step, kind: 'apt',
    doctorId: d.doctorId || null, doctorName: d.doctorName || null, date: d.date || null,
    sessionStart: d.pending || null, attempts: d.attempts || 0, pendingName: d.pendingName || null
  });

  const findDoctor = async (ctx, doctorId) => (await deps.clinic.listDoctors(ctx.tenant.id)).find((d) => d.id === doctorId) || null;

  // The doctor list (up to 10) as one list message
  const doctorListSpec = (doctors) => ({
    type: 'list',
    body: MESSAGES.whichDoctor(),
    buttonText: 'Select Doctor',
    items: doctors.slice(0, 10).map((d) => ({ id: `aptdoc|${d.id}`, title: clip(d.name, 24), description: clip(d.specialization || 'Doctor', 72) }))
  });

  // ---- The miss ladder. A "miss" is a typed reply the current step cannot use. Miss 1: a hint. Miss 2: three buttons. Miss 3: staff.
  // The count is kept in the stored flow's `attempts` field (a missing value reads as 0). Every save that does not pass it starts again
  // at 0, which is what moving to another step, or making progress (a day, a time, a doctor, a patient, a name), does.
  const missButtons = () => [
    { id: 'aptmiss|retry', title: 'Try again' },
    { id: 'aptmiss|staff', title: 'Talk to staff' },
    { id: 'aptmiss|cancel', title: 'Cancel' }
  ];
  const exitFlow = async (ctx) => {
    await deps.state.clear(ctx.tenant.id, ctx.phone);
    return [text(MESSAGES.exited())];
  };
  // hintSpecs: what miss 1 sends. saveAgain(misses): stores the same step again with the new count.
  const handleMiss = async (ctx, d, hintSpecs, saveAgain) => {
    const misses = (Number(d && d.attempts) || 0) + 1;
    if (misses >= 3) {
      await deps.state.clear(ctx.tenant.id, ctx.phone);
      return [{ type: 'escalate' }];
    }
    await saveAgain(misses);
    if (misses === 1) return hintSpecs;
    return [buttons(MESSAGES.missChoice(), missButtons())];
  };

  // Free, bookable times of a doctor on a date, as minutes
  const freeMinutes = async (ctx, doctor, dateStr) => {
    const slots = await deps.clinic.getSlots(ctx.tenant.id, doctor, dateStr);
    return bookableSlots(slots.map(toMinutes).filter(Number.isFinite), dateStr, nowIst());
  };

  const askDayTime = () => text(MESSAGES.askDayTime());

  // The patient told us a day only, or a time only, or nothing usable
  const askForDay = async (ctx, doctor, pendingMinutes) => {
    const now = nowIst();
    await save(ctx, 'apt_time', { doctorId: doctor.id, doctorName: doctor.name, pending: pendingMinutes.map(hhmm).join(',') });
    // One candidate time ("5 pm") is named in the question; two candidates (a bare "5") are not
    const timeText = pendingMinutes.length === 1 ? formatTimeLabel(pendingMinutes[0]) : '';
    return [buttons(MESSAGES.onlyTime(timeText), buildDayButtons(doctor.id, [now.dateStr, addDaysStr(now.dateStr, 1)], now))];
  };

  // Up to 3 days (next 14) with free times, nearest to the wanted date
  const nearbyDays = async (ctx, doctor, wantedDate) => {
    const now = nowIst();
    const found = [];
    for (let i = 0; i <= MAX_DAYS_AHEAD; i++) {
      const day = addDaysStr(now.dateStr, i);
      if (day === wantedDate) continue;
      if ((await freeMinutes(ctx, doctor, day)).length > 0) found.push(day);
    }
    const diff = (day) => Math.abs((Date.parse(day) - Date.parse(wantedDate)) / 86400000);
    return found.sort((a, b) => diff(a) - diff(b) || (a < b ? -1 : 1)).slice(0, 3);
  };

  const noTimeThatDay = async (ctx, doctor, dateStr) => {
    const days = await nearbyDays(ctx, doctor, dateStr);
    if (days.length === 0) {
      await deps.state.clear(ctx.tenant.id, ctx.phone);
      return [text(`Sorry, ${doctor.name} has no free times in the next two weeks. Please call the clinic and our team will help you.`)];
    }
    await save(ctx, 'apt_time', { doctorId: doctor.id, doctorName: doctor.name });
    return [buttons(MESSAGES.noFreeThatDay(buildDoctorLabel(doctor.name), weekdayName(dateStr)), buildDayButtons(doctor.id, days, nowIst()))];
  };

  // Offers the 3 free times nearest to the candidates on a date
  const showNearest = async (ctx, doctor, dateStr, candidates, taken = false) => {
    const free = await freeMinutes(ctx, doctor, dateStr);
    if (free.length === 0) return noTimeThatDay(ctx, doctor, dateStr);
    const target = resolveTarget(candidates, free);
    const picks = pickNearestSlots(free, target, 3);
    await save(ctx, 'apt_pick', { doctorId: doctor.id, doctorName: doctor.name, date: dateStr });
    const body = taken ? MESSAGES.slotTaken() : MESSAGES.offerTimes(buildDoctorLabel(doctor.name), formatShortDate(dateStr));
    return [buttons(body, buildTimeButtons(doctor.id, dateStr, picks))];
  };

  const askName = async (ctx, doctor, dateStr, timeMinutes, attempts = 0) => {
    await save(ctx, 'apt_name', { doctorId: doctor.id, doctorName: doctor.name, date: dateStr, pending: hhmm(timeMinutes), attempts });
    return [text(MESSAGES.askName())];
  };

  // Time text while the flow waits for a day and time
  const onTimeText = async (ctx, flow, input) => {
    const d = flow.data;
    const doctor = await findDoctor(ctx, d.doctorId);
    if (!doctor) return startBooking(ctx, {});
    const parsed = parseDayAndTime(input, deps.now());
    const pending = (d.sessionStart || '').split(',').filter(Boolean).map(toMinutes);
    const date = parsed.date || d.date || null;
    const times = parsed.times.length ? parsed.times : pending;

    // Nothing new in this text (no day and no time): an exit word stops the booking, anything else is a miss, whatever was stored before
    if (!parsed.date && parsed.times.length === 0) {
      if (isExitText(input)) return exitFlow(ctx);
      const base = { doctorId: doctor.id, doctorName: doctor.name, date: d.date || null, pending: d.sessionStart || null };
      if (flow.step === 'apt_pick') {
        return handleMiss(ctx, d, [text(MESSAGES.missPick())], (attempts) => save(ctx, 'apt_pick', { ...base, pending: null, attempts }));
      }
      const now = nowIst();
      const hint = d.date
        ? [text(MESSAGES.missTimeKnownDay())]
        : [buttons(MESSAGES.missTimeNoDay(), buildDayButtons(doctor.id, [now.dateStr, addDaysStr(now.dateStr, 1)], now))];
      return handleMiss(ctx, d, hint, (attempts) => save(ctx, 'apt_time', { ...base, attempts }));
    }
    if (!date) return askForDay(ctx, doctor, times);
    if (date > addDaysStr(nowIst().dateStr, MAX_DAYS_AHEAD)) {
      return [text(`I can book up to ${MAX_DAYS_AHEAD} days ahead. Which day within the next two weeks would suit you?`)];
    }
    if (times.length === 0) {
      await save(ctx, 'apt_time', { doctorId: doctor.id, doctorName: doctor.name, date });
      return [text(MESSAGES.onlyDay(weekdayName(date)))];
    }
    return showNearest(ctx, doctor, date, times);
  };

  // One log line per decision about the doctor name the AI passed (doctor id only: no names, no patient text, no phone numbers)
  const logDoctorDecision = (ctx, supplied, doctor, result) => {
    try {
      if (deps.log && deps.log.info) {
        deps.log.info(`APT_FLOW doctor_arg supplied=${supplied ? 'yes' : 'no'} resolved=${doctor ? doctor.id : 'none'} result=${result} tenant=${ctx.tenant.id}`);
      }
    } catch (_) { /* a logging problem never matters here */ }
  };

  // The doctor the AI's doctor_name stands for, or null (then the patient is asked). With several doctors the name is used ONLY when the
  // patient wrote that doctor's name themselves in the last 30 minutes (their own messages, never the bot's or staff's) or in this
  // message, and exactly one doctor is named and it is the doctor the AI's name resolves to.
  const acceptedAiDoctor = async (ctx, doctors, suppliedName, conversationId, latestMessage) => {
    const supplied = !!(suppliedName && String(suppliedName).trim());
    if (!supplied) { logDoctorDecision(ctx, false, null, 'not_supplied'); return null; }
    const resolved = resolveDoctorName(doctors, suppliedName);
    if (!resolved.doctor) { logDoctorDecision(ctx, true, null, resolved.reason); return null; }
    let texts = [];
    try {
      if (conversationId) {
        const rows = await deps.db.recentPatientTexts(conversationId);
        texts = Array.isArray(rows) ? rows : [];
      }
    } catch (_) {
      logDoctorDecision(ctx, true, resolved.doctor, 'db_error');
      return null;
    }
    const named = mostSpecific(doctorsNamedIn(doctors, [...texts, latestMessage]));
    if (named.length > 1) { logDoctorDecision(ctx, true, resolved.doctor, 'ambiguous'); return null; }
    if (named.length === 0 || named[0].id !== resolved.doctor.id) { logDoctorDecision(ctx, true, resolved.doctor, 'not_named_recently'); return null; }
    logDoctorDecision(ctx, true, resolved.doctor, 'accepted');
    return resolved.doctor;
  };

  // fromAi: the call comes from the start_appointment_booking tool (so a missing doctor_name is also logged)
  const startBooking = async (ctx, { doctorName, preferredText, conversationId, latestMessage, fromAi = false } = {}) => {
    const doctors = await deps.clinic.listDoctors(ctx.tenant.id);
    if (doctors.length === 0) return [text('Sorry, no doctors are available for booking right now. Please call the clinic.')];
    let doctor = null;
    if (doctors.length === 1) doctor = doctors[0];
    else if (doctorName || fromAi) doctor = await acceptedAiDoctor(ctx, doctors, doctorName, conversationId, latestMessage);
    if (!doctor) {
      await save(ctx, 'apt_doctor');
      return [doctorListSpec(doctors)];
    }
    return onDoctor(ctx, doctor, preferredText);
  };

  const onDoctor = async (ctx, doctor, preferredText) => {
    await save(ctx, 'apt_time', { doctorId: doctor.id, doctorName: doctor.name });
    if (preferredText && String(preferredText).trim()) {
      return onTimeText(ctx, { data: { doctorId: doctor.id, doctorName: doctor.name, attempts: 0 } }, preferredText);
    }
    return [askDayTime(doctor)];
  };

  const bookNow = async (ctx, doctor, dateStr, timeMinutes, who) => {
    const free = await freeMinutes(ctx, doctor, dateStr);
    if (!free.includes(timeMinutes)) {
      return showNearest(ctx, doctor, dateStr, [timeMinutes], true);
    }
    if (who.patientId && await deps.db.hasSameDayBooking(ctx.tenant.id, doctor.id, dateStr, who.patientId)) {
      await deps.state.clear(ctx.tenant.id, ctx.phone);
      return [text(MESSAGES.alreadyBooked(buildDoctorLabel(doctor.name), weekdayName(dateStr)))];
    }
    try {
      const booking = await deps.clinic.createAppointment(ctx.tenant.id, doctor.id, {
        patientName: who.patientName || ctx.customer?.name || 'Patient',
        patientId: who.patientId || undefined,
        phone: ctx.customer?.phone || ctx.phone,
        date: dateStr,
        startTime: hhmm(timeMinutes),
        source: 'whatsapp'
      });
      const c = booking.confirmation;
      await deps.state.clear(ctx.tenant.id, ctx.phone);
      return [text(buildConfirmationText({
        patientName: who.patientName,
        doctorName: c.doctor_name,
        dateText: formatConfirmDate(c.date),
        timeText: formatTimeLabel(toMinutes(c.start_time))
      }), { afterBooking: true })];
    } catch (err) {
      if (err && err.statusCode === 409) {
        return showNearest(ctx, doctor, dateStr, [timeMinutes], true);
      }
      deps.log.warn(`APT_FLOW booking_failed class=${(err && (err.name || err.code)) || 'Error'} tenant=${ctx.tenant.id}`);
      await deps.state.clear(ctx.tenant.id, ctx.phone);
      return [text(MESSAGES.genericFailure())];
    }
  };

  // A tapped time: choose or ask for the patient, then book
  const onTime = async (ctx, doctor, dateStr, timeMinutes) => {
    const free = await freeMinutes(ctx, doctor, dateStr);
    if (!free.includes(timeMinutes)) return showNearest(ctx, doctor, dateStr, [timeMinutes], true);
    const patients = ctx.customer?.id ? await deps.db.listPatients(ctx.tenant.id, ctx.customer.id) : [];
    if (patients.length === 0) return askName(ctx, doctor, dateStr, timeMinutes);
    if (patients.length === 1) return bookNow(ctx, doctor, dateStr, timeMinutes, { patientId: patients[0].id, patientName: patients[0].name });
    await save(ctx, 'apt_patient', { doctorId: doctor.id, doctorName: doctor.name, date: dateStr, pending: hhmm(timeMinutes) });
    return [{
      type: 'list',
      body: MESSAGES.choosePatient(),
      buttonText: 'Select Patient',
      items: [
        ...patients.slice(0, 9).map((p) => ({ id: `aptpat|${p.id}`, title: clip(p.name, 24), description: 'Existing profile' })),
        { id: 'aptpat|new', title: 'New patient', description: 'Add a new patient' }
      ]
    }];
  };

  // "Try again": the normal prompt of the step the patient is on, with the chosen doctor and day kept and the miss count back at 0
  const retryStep = async (ctx, live) => {
    const d = live.data;
    if (live.step === 'apt_doctor') return startBooking(ctx, {});
    const doctor = await findDoctor(ctx, d.doctorId);
    if (!doctor) return startBooking(ctx, {});
    if (live.step === 'apt_time') {
      if (d.date) {
        await save(ctx, 'apt_time', { doctorId: doctor.id, doctorName: doctor.name, date: d.date, pending: d.sessionStart });
        return [text(MESSAGES.onlyDay(weekdayName(d.date)))];
      }
      const pending = (d.sessionStart || '').split(',').filter(Boolean).map(toMinutes);
      if (pending.length > 0) return askForDay(ctx, doctor, pending);
      await save(ctx, 'apt_time', { doctorId: doctor.id, doctorName: doctor.name });
      return [askDayTime(doctor)];
    }
    if (live.step === 'apt_pick' && d.date) return showNearest(ctx, doctor, d.date, []);
    if (live.step === 'apt_patient' && d.date && d.sessionStart) return onTime(ctx, doctor, d.date, toMinutes(d.sessionStart));
    if (live.step === 'apt_name' && d.date && d.sessionStart) return askName(ctx, doctor, d.date, toMinutes(d.sessionStart));
    return startBooking(ctx, {});
  };

  const dispatchTap = async (ctx, id) => {
    const parts = id.split('|');
    const kind = parts[0];
    const flow = await deps.state.get(ctx.tenant.id, ctx.phone);
    const live = flow && flow.state === 'apt' && !flow.expired ? flow : null;

    if (kind === 'aptdoc') {
      const doctor = await findDoctor(ctx, parts[1]);
      if (!doctor) return [text('Sorry, that doctor is not available. Please send Hi to start again.')];
      return onDoctor(ctx, doctor);
    }
    if (kind === 'aptday') {
      const doctor = await findDoctor(ctx, parts[1]);
      const dateStr = parts[2];
      if (!doctor || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr || '')) return [text('Sorry, that option has expired. Please send Hi to start again.')];
      const pending = live && live.data.sessionStart && live.data.doctorId === doctor.id ? live.data.sessionStart.split(',').filter(Boolean).map(toMinutes) : [];
      if (pending.length > 0) return showNearest(ctx, doctor, dateStr, pending);
      await save(ctx, 'apt_time', { doctorId: doctor.id, doctorName: doctor.name, date: dateStr });
      return [text(MESSAGES.onlyDay(weekdayName(dateStr)))];
    }
    if (kind === 'apt') {
      const doctor = await findDoctor(ctx, parts[1]);
      const dateStr = parts[2];
      const minutes = fromCompact(parts[3] || '');
      if (!doctor || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr || '') || minutes === null) return [text('Sorry, that option has expired. Please send Hi to start again.')];
      return onTime(ctx, doctor, dateStr, minutes);
    }
    if (kind === 'aptmiss') {
      // The three buttons of the miss ladder; they only work while the flow is live (an expired one gets the usual expired answer)
      if (!live) return [text('Sorry, that option has expired. Please send Hi to start again.')];
      if (parts[1] === 'retry') return retryStep(ctx, live);
      if (parts[1] === 'cancel') return exitFlow(ctx);
      if (parts[1] === 'staff') {
        await deps.state.clear(ctx.tenant.id, ctx.phone);
        return [{ type: 'escalate' }];
      }
      return [text('Sorry, that option has expired. Please send Hi to start again.')];
    }
    if (kind === 'aptpat') {
      if (!live || !live.data.doctorId || !live.data.date || !live.data.sessionStart) return [text('Sorry, that option has expired. Please send Hi to start again.')];
      const doctor = await findDoctor(ctx, live.data.doctorId);
      if (!doctor) return [text('Sorry, that doctor is not available. Please send Hi to start again.')];
      const minutes = toMinutes(live.data.sessionStart);
      if (parts[1] === 'new') return askName(ctx, doctor, live.data.date, minutes);
      const patients = ctx.customer?.id ? await deps.db.listPatients(ctx.tenant.id, ctx.customer.id) : [];
      const patient = patients.find((p) => p.id === parts[1]);
      if (!patient) return [text('Sorry, I could not find that patient. Please send Hi to start again.')];
      return bookNow(ctx, doctor, live.data.date, minutes, { patientId: patient.id, patientName: patient.name });
    }
    return [text('Sorry, that option has expired. Please send Hi to start again.')];
  };

  const onNameText = async (ctx, flow, input) => {
    const d = flow.data;
    const doctor = await findDoctor(ctx, d.doctorId);
    if (!doctor || !d.date || !d.sessionStart) {
      await deps.state.clear(ctx.tenant.id, ctx.phone);
      return [text('Sorry, that took too long. Please send Hi to start again.')];
    }
    const name = cleanPatientName(input);
    if (!name) {
      // Only the whole words cancel and no stop the booking here, so a real name is never cut off
      if (isExitText(input, true)) return exitFlow(ctx);
      return handleMiss(ctx, d, [text(MESSAGES.missName())],
        (attempts) => save(ctx, 'apt_name', { doctorId: doctor.id, doctorName: doctor.name, date: d.date, pending: d.sessionStart, attempts }));
    }
    return bookNow(ctx, doctor, d.date, toMinutes(d.sessionStart), { patientName: name });
  };

  const greeting = async (ctx) => {
    await deps.state.clear(ctx.tenant.id, ctx.phone);
    return [buttons(MESSAGES.greeting(ctx.tenant.name), buildMenuButtons())];
  };

  /**
   * Handles one incoming message. Returns { handled: boolean, specs: [] }.
   * flagged: the clinic has both switches on.
   */
  const handle = async (ctx, message, flagged) => {
    const id = message.interactiveId ? String(message.interactiveId) : '';
    const isAptId = APT_ID_RE.test(id);
    if (!flagged) {
      if (isAptId) return { handled: true, specs: [text('This booking option is no longer available. Please send Hi to start again.')] };
      return { handled: false, specs: [] };
    }
    const typed = String(message.message || '').trim();
    if (isAptId) return { handled: true, specs: await dispatchTap(ctx, id) };

    if (typed === 'Book Appointment' || typed === 'Book Another Day' || typed === 'Reschedule') {
      return { handled: true, specs: await startBooking(ctx, {}) };
    }
    if (!id && GREETINGS.includes(typed.toLowerCase())) return { handled: true, specs: await greeting(ctx) };

    const flow = await deps.state.get(ctx.tenant.id, ctx.phone);
    if (!flow || flow.state !== 'apt') return { handled: false, specs: [] };
    // These buttons belong to other handlers: drop our state and let them answer
    // A typed "cancel" while a typed step is live is an exit (handled below); for an expired flow it falls through as before
    const typedStepLive = !flow.expired && ['apt_doctor', 'apt_time', 'apt_pick', 'apt_patient', 'apt_name'].includes(flow.step);
    if (typed === 'Check My Booking' || typed === 'Talk to Staff' || (!id && /^cancel$/i.test(typed) && !typedStepLive)) {
      await deps.state.clear(ctx.tenant.id, ctx.phone);
      return { handled: false, specs: [] };
    }
    if (id) return { handled: false, specs: [] };
    if (flow.expired) {
      await deps.state.clear(ctx.tenant.id, ctx.phone);
      return { handled: false, specs: [] };
    }
    if (message.type !== 'text') return { handled: false, specs: [] };

    if (flow.step === 'apt_doctor') {
      const doctors = await deps.clinic.listDoctors(ctx.tenant.id);
      const doctor = pickDoctorFromText(doctors, typed);
      if (doctor) return { handled: true, specs: await onDoctor(ctx, doctor) };
      if (isExitText(typed)) return { handled: true, specs: await exitFlow(ctx) };
      return {
        handled: true,
        specs: await handleMiss(ctx, flow.data, [text(MESSAGES.missDoctor()), doctorListSpec(doctors)], (attempts) => save(ctx, 'apt_doctor', { attempts }))
      };
    }
    if (flow.step === 'apt_time' || flow.step === 'apt_pick') return { handled: true, specs: await onTimeText(ctx, flow, typed) };
    if (flow.step === 'apt_patient') {
      // A typed name instead of a tap: the same as "New patient"
      const doctor = await findDoctor(ctx, flow.data.doctorId);
      if (!doctor || !flow.data.date || !flow.data.sessionStart) return { handled: false, specs: [] };
      const name = cleanPatientName(typed);
      if (!name) {
        if (isExitText(typed, true)) return { handled: true, specs: await exitFlow(ctx) };
        const d = flow.data;
        return {
          handled: true,
          specs: await handleMiss(ctx, d, [text(MESSAGES.missPatient())],
            (attempts) => save(ctx, 'apt_patient', { doctorId: doctor.id, doctorName: doctor.name, date: d.date, pending: d.sessionStart, attempts }))
        };
      }
      return { handled: true, specs: await bookNow(ctx, doctor, flow.data.date, toMinutes(flow.data.sessionStart), { patientName: name }) };
    }
    if (flow.step === 'apt_name') return { handled: true, specs: await onNameText(ctx, flow, typed) };
    return { handled: false, specs: [] };
  };

  return { handle, startBooking };
}

// ---------------------------------------------------------------------------
// Real wiring (used by the webhook and by the AI tool)
// ---------------------------------------------------------------------------

function realDeps() {
  const pool = require('../../../config/database');
  const logger = require('../../../utils/logger');
  const flow = require('../../conversation/conversation.flow');
  const ClinicModel = require('../../industries/clinic/clinic.model');
  return {
    now: () => new Date(),
    state: { get: flow.getFlow, set: flow.setFlow, clear: flow.clearFlow },
    clinic: {
      listDoctors: async (tenantId) => (await ClinicModel.getDoctors(pool, tenantId)) || [],
      getSlots: async (tenantId, doctor, dateStr) => ClinicModel.getAvailableSlots(pool, tenantId, doctor.id, dateStr, ClinicModel.getVisitLengthMinutes(doctor.avg_consultation_minutes), true),
      visitMinutes: (doctor) => ClinicModel.getVisitLengthMinutes(doctor.avg_consultation_minutes),
      createAppointment: (tenantId, doctorId, input) => ClinicModel.createAppointmentBooking(pool, tenantId, doctorId, input)
    },
    db: {
      listPatients: async (tenantId, customerId) => (await pool.query(
        'SELECT id, name FROM patients WHERE tenant_id = $1 AND customer_id = $2 ORDER BY name ASC LIMIT 9', [tenantId, customerId]
      )).rows,
      hasSameDayBooking: async (tenantId, doctorId, dateStr, patientId) => (await pool.query(
        `SELECT 1 FROM bookings WHERE tenant_id = $1 AND doctor_id = $2 AND booking_date = $3 AND patient_id = $4
         AND status NOT IN ('cancelled', 'noshow', 'completed') LIMIT 1`, [tenantId, doctorId, dateStr, patientId]
      )).rows.length > 0,
      // The patient's OWN messages of the last 30 minutes (role 'user' only, never the bot's or staff's), newest first, as plain texts.
      // A tapped doctor is stored as its title, so a tap counts too.
      recentPatientTexts: async (conversationId) => (await pool.query(
        `SELECT created_at, type, content FROM messages WHERE conversation_id = $1 AND role = 'user' AND created_at >= now() - interval '30 minutes' ORDER BY created_at DESC LIMIT 20`,
        [conversationId]
      )).rows.map((row) => String(row.content || ''))
    },
    log: logger
  };
}

let sharedFlow = null;
const getFlow = () => (sharedFlow || (sharedFlow = createFlow(realDeps())));

// Sends the specs of one reply and records them in the conversation like the other webhook replies
async function deliver(ctx, specs, io) {
  for (const spec of specs) {
    if (spec.type === 'escalate') {
      await io.escalate(ctx);
      continue;
    }
    if (spec.type === 'text') await io.sendMessage(ctx.phone, spec.body);
    else if (spec.type === 'buttons') await io.sendButtons(ctx.phone, spec.body, spec.buttons);
    else if (spec.type === 'list') await io.sendDoctorList(ctx.phone, spec.body, spec.items, spec.buttonText);
    await io.recordOutbound(ctx, spec.body);
    if (spec.afterBooking) await io.afterBooking(ctx);
  }
}

/**
 * The webhook entry. Returns true when the message was handled here (the webhook then stops); false for every other message.
 * Never throws. Clinics without both switches get false (or the short "start again" text for an expired apt| button).
 */
async function handleIncoming({ tenant, context, message, source }) {
  const logger = require('../../../utils/logger');
  let flagged = false;
  try {
    const TenantService = require('../../tenant/tenant.service');
    flagged = isAppointmentBookingOn(await TenantService.getAllConfigs(tenant.id));
  } catch (err) {
    flagged = false;
  }
  const isAptId = !!message.interactiveId && APT_ID_RE.test(String(message.interactiveId));
  if (!flagged && !isAptId) return false;

  const ConversationService = require('../../conversation/conversation.service');
  const HITLService = require('../../hitl/hitl.service');
  const HITLModel = require('../../hitl/hitl.model');
  const adapter = require('./whatsapp.adapter');
  const ctx = { tenant, conversation: context.conversation, customer: context.customer, phone: message.from, source };
  const io = {
    sendMessage: adapter.sendMessage,
    sendButtons: adapter.sendButtons,
    sendDoctorList: adapter.sendDoctorList,
    recordOutbound: async (c, body) => {
      await ConversationService.saveOutboundMessage(c.conversation.id, body, 'assistant');
      HITLService.broadcastToTenant(c.tenant.id, 'new_message', {
        conversationId: c.conversation.id,
        message: { role: 'assistant', content: body, created_at: new Date().toISOString() }
      });
    },
    // The existing human handoff inside working hours; outside them only the clinic's own plain out-of-hours text (no template here)
    escalate: async (c) => {
      const settings = await HITLModel.getTenantSettings(c.tenant.id);
      if (settings && HITLService.isWithinWorkingHours(settings.working_hours)) {
        // One plain sentence first (inside working hours only); a failure here never stops the handoff
        try {
          await adapter.sendMessage(c.phone, MESSAGES.handoff());
          await ConversationService.saveOutboundMessage(c.conversation.id, MESSAGES.handoff(), 'assistant');
        } catch (sentenceErr) {
          logger.warn(`APT_FLOW handoff_sentence_failed class=${(sentenceErr && (sentenceErr.name || sentenceErr.code)) || 'Error'}`);
        }
        await HITLService.handleAIHandoffRequest(c.tenant, { ...c.conversation, customer_phone: c.customer?.phone || c.phone }, null);
      } else {
        const body = (settings && settings.out_of_hours_message) || 'Our clinic is closed right now. Our team will get back to you during working hours.';
        await adapter.sendMessage(c.phone, body);
        await ConversationService.saveOutboundMessage(c.conversation.id, body, 'assistant');
      }
    },
    // The clinic contact card (once per conversation) and the first-booking consent question, as after an AI token booking
    afterBooking: async (c) => {
      if (c.source !== 'meta') return;
      try {
        const pool = require('../../../config/database');
        if (c.tenant.whatsapp_number) {
          const sent = await pool.query('SELECT contact_card_sent FROM conversations WHERE id = $1', [c.conversation.id]);
          if (sent.rows[0]?.contact_card_sent !== true) {
            await require('./whatsapp.meta').sendContact(c.phone, c.tenant.name, c.tenant.whatsapp_number);
            await pool.query('UPDATE conversations SET contact_card_sent = true WHERE id = $1', [c.conversation.id]);
          }
        }
      } catch (err) {
        logger.warn(`APT_FLOW contact_card_failed class=${(err && err.name) || 'Error'}`);
      }
      require('../../consent/consent.service').askConsentOnce(c.tenant, c.customer?.id, c.phone, c.tenant.name, c.conversation.id).catch(() => {});
    }
  };

  try {
    const result = await getFlow().handle(ctx, message, flagged);
    if (!result.handled) return false;
    await ConversationService.saveInboundMessage(ctx.conversation.id, message.message, message.type || 'text');
    HITLService.broadcastToTenant(tenant.id, 'new_message', {
      conversationId: ctx.conversation.id,
      message: { role: 'user', content: message.message, created_at: new Date().toISOString() }
    });
    await deliver(ctx, result.specs, io);
    return true;
  } catch (err) {
    logger.error(`APT_FLOW error class=${(err && (err.name || err.code)) || 'Error'} tenant=${tenant.id}`);
    try {
      await require('../../conversation/conversation.flow').clearFlow(tenant.id, message.from);
      await adapter.sendMessage(message.from, MESSAGES.genericFailure());
    } catch (sendErr) { /* nothing more to do */ }
    return true;
  }
}

/**
 * The Gemini tool start_appointment_booking(doctor_name?, preferred_text?). Returns the tool answer string the executor gives back:
 * 'DIRECT:<text>' for a plain reply, or 'DIRECT:__INTERACTIVE_SENT__::<text>' when buttons or a list were sent here.
 */
async function startFromTool(ctx, args = {}) {
  const adapter = require('./whatsapp.adapter');
  const logger = require('../../../utils/logger');
  try {
    const phone = ctx.customer?.phone;
    if (!phone) return 'DIRECT:Sorry, I could not start the booking. Please try again.';
    const flowCtx = { tenant: ctx.tenant, conversation: ctx.conversation, customer: ctx.customer, phone, source: 'meta' };
    // conversation id and the latest patient text go down so the AI's doctor_name can be checked against what the patient wrote recently
    const specs = await getFlow().startBooking(flowCtx, {
      doctorName: args.doctor_name,
      preferredText: args.preferred_text,
      conversationId: ctx.conversation && ctx.conversation.id,
      latestMessage: ctx.latestMessage,
      fromAi: true
    });
    const spec = specs[0] || { type: 'text', body: 'Sorry, I could not start the booking. Please try again.' };
    if (spec.type === 'buttons') {
      await adapter.sendButtons(phone, spec.body, spec.buttons);
      return `DIRECT:__INTERACTIVE_SENT__::${spec.body}`;
    }
    if (spec.type === 'list') {
      await adapter.sendDoctorList(phone, spec.body, spec.items, spec.buttonText);
      return `DIRECT:__INTERACTIVE_SENT__::${spec.body}`;
    }
    if (spec.type === 'escalate') return 'ESCALATE:appointment booking not understood';
    return `DIRECT:${spec.body}`;
  } catch (err) {
    logger.error(`APT_FLOW tool_error class=${(err && (err.name || err.code)) || 'Error'}`);
    return `DIRECT:${MESSAGES.genericFailure()}`;
  }
}

module.exports = {
  // pure helpers
  buildConfirmationText, buildDoctorLabel, formatConfirmDate, formatShortDate, weekdayName, MESSAGES,
  pickNearestSlots, resolveTarget, formatTimeLabel, formatDateLabel, bookableSlots, buildTimeButtons, buildDayButtons, buildMenuButtons,
  cleanPatientName, istNowParts, addDaysStr, toMinutes, isExitText, normaliseExitText, pickDoctorFromText, APT_ID_RE,
  doctorKey, doctorsNamedIn, mostSpecific, resolveDoctorName,
  // the state machine (injectable) and the real wiring
  createFlow, handleIncoming, startFromTool
};
