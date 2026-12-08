const ClinicModel = require('./clinic.model');
const pool = require('../../../config/database');
const { successResponse, errorResponse } = require('../../../utils/response');
const { sendTemplateMessage } = require('../../channel/whatsapp/whatsapp.adapter');
const { runAsTenant } = require('../../channel/whatsapp/senderContext');
const { validatePhoneInput } = require('../../../utils/phone');
const logger = require('../../../utils/logger');
const { logAction } = require('../../../utils/audit');
const { doctorLinkOk, ownDoctorId } = require('../../../utils/doctorScope');
const { doctorLimitFor } = require('../../../config/plans');
const StaffModel = require('../../staff/staff.model');
const DoctorLogin = require('../../staff/doctorLogin');
const { sendWelcomeEmail } = require('../../../utils/email');
const { reserveStaffTemplateSend } = require('../../../utils/delay');

// Sentinel value used to soft-delete doctors from token queues
// clinic.model.js getDoctors filters out records where leave_days equals this value
const DOCTOR_DELETED_SENTINEL = 999;

// UUID v4 format validation helper
const isUUID = (str) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(str);

// ISO 8601 date (YYYY-MM-DD) validation helper
const isISODate = (str) => /^\d{4}-\d{2}-\d{2}$/.test(str) && !isNaN(Date.parse(str));

// The date ("13 Jul 2026") and time ("9:00 AM") texts of the procedure_scheduled template
function templateDateText(date) {
  // The date arrives as YYYY-MM-DD (read as UTC midnight), so it is also written in UTC: the same text on a server in any time zone
  return new Date(date).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}
function templateTimeText(startTime) {
  const [h, m] = startTime.split(':');
  const hr = parseInt(h);
  return `${hr > 12 ? hr - 12 : hr || 12}:${m} ${hr >= 12 ? 'PM' : 'AM'}`;
}

// True only when the doctor exists in this clinic (an id from another clinic is treated as unknown)
async function doctorInTenant(tenantId, doctorId) {
  return !!(await ClinicModel.getDoctorById(pool, tenantId, doctorId));
}

/**
 * GET /clinic/doctors
 * Lists all doctors
 * Query param: available=true to filter
 */
async function getDoctors(req, res, next) {
  try {
    const tenantId = req.tenant.id;
    let { available } = req.query;
    if (available === 'true') available = true;
    else if (available === 'false') available = false;
    else available = undefined;

    const doctors = await ClinicModel.getDoctors(pool, tenantId, available);
    // The login email is shown to admin and manager (and super admin) only; has_login and login_active go to every role
    if (!['admin', 'manager', 'super_admin'].includes(req.staff?.role)) {
      for (const doctor of doctors) delete doctor.login_email;
    }
    return successResponse(res, doctors);
  } catch (error) {
    next(error);
  }
}

/**
 * GET /clinic/doctors/:id
 */
async function getDoctorById(req, res, next) {
  try {
    const tenantId = req.tenant.id;
    const { id } = req.params;
    if (!isUUID(id)) return errorResponse(res, 'Invalid doctor ID', 400);
    const doctor = await ClinicModel.getDoctorById(pool, tenantId, id);
    if (!doctor) {
      return errorResponse(res, 'Doctor not found', 404);
    }
    return successResponse(res, doctor);
  } catch (error) {
    next(error);
  }
}

// POST /clinic/doctors with an email: the doctor profile and the doctor's staff login are created in ONE transaction
// (doctor limit, email check, doctor insert, staff insert); the audit entry and the welcome email follow the commit.
async function createDoctorWithLogin(req, res, email) {
  const tenantId = req.tenant.id;
  const temp = await DoctorLogin.makeTempPassword(); // hashing is slow: done before the transaction opens
  const client = await pool.connect();
  let doctor;
  let staff;
  try {
    await client.query('BEGIN');
    await DoctorLogin.lockEmail(client, email);

    const doctorLimit = doctorLimitFor(req.tenant?.plan);
    const activeDoctors = await client.query('SELECT COUNT(*)::int AS n FROM clinic_doctors WHERE tenant_id = $1 AND is_active = true', [tenantId]);
    if (activeDoctors.rows[0].n >= doctorLimit) {
      await client.query('ROLLBACK');
      return errorResponse(res, `Your plan allows up to ${doctorLimit} doctor(s). Upgrade your plan to add more.`, 403);
    }
    if (await StaffModel.isEmailInUse(client, email)) {
      await client.query('ROLLBACK');
      return errorResponse(res, DoctorLogin.EMAIL_TAKEN_MESSAGE, 409);
    }

    doctor = await ClinicModel.createDoctor(client, tenantId, { ...req.body, email });
    staff = await DoctorLogin.insertDoctorLogin(client, tenantId, doctor, email, temp.hash);
    await client.query('COMMIT');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* the connection is released below */ }
    throw err;
  } finally {
    client.release();
  }

  await logAction({ tenantId, staffId: req.staff?.id, action: 'staff.created', entityType: 'staff', entityId: staff?.id, ipAddress: req.ip });
  const emailSent = await sendWelcomeEmail({
    to: email,
    name: doctor.name,
    clinicName: req.tenant.name || 'Your Clinic',
    tempPassword: temp.password
  });
  return successResponse(res, { ...doctor, login: { created: true, emailSent: emailSent === true } }, 201);
}

// The doctor's consultation time (avgConsultationMinutes): when it is given (not undefined, null or an empty string) it must be a whole
// number from 5 to 120. A number or a plain digit string ("20") is accepted. Returns the 400 message, or null when the value is fine.
const CONSULTATION_MINUTES_MESSAGE = 'avgConsultationMinutes must be a whole number between 5 and 120';
function consultationMinutesError(value) {
  if (value === undefined || value === null || value === '') return null;
  let minutes = null;
  if (typeof value === 'number') minutes = value;
  else if (typeof value === 'string' && /^\s*\d+\s*$/.test(value)) minutes = parseInt(value, 10);
  if (!Number.isInteger(minutes) || minutes < 5 || minutes > 120) return CONSULTATION_MINUTES_MESSAGE;
  return null;
}

/**
 * POST /clinic/doctors
 * Creates new doctor — validates required fields, types, and lengths
 */
async function createDoctor(req, res, next) {
  try {
    const tenantId = req.tenant.id;
    const { name, specialization, phone, qualification, maxTokensDaily, consultationFee } = req.body;

    if (!name || typeof name !== 'string' || name.trim().length === 0) {
      return errorResponse(res, 'Doctor name is required', 400);
    }
    if (name.length > 255) {
      return errorResponse(res, 'Doctor name must be 255 characters or fewer', 400);
    }
    if (specialization && specialization.length > 255) {
      return errorResponse(res, 'Specialization must be 255 characters or fewer', 400);
    }
    if (maxTokensDaily !== undefined) {
      const parsed = parseInt(maxTokensDaily);
      if (isNaN(parsed) || parsed < 1 || parsed > 500) {
        return errorResponse(res, 'maxTokensDaily must be a number between 1 and 500', 400);
      }
    }
    if (consultationFee !== undefined && isNaN(Number(consultationFee))) {
      return errorResponse(res, 'consultationFee must be a number', 400);
    }
    const minutesError = consultationMinutesError(req.body.avgConsultationMinutes);
    if (minutesError) return errorResponse(res, minutesError, 400);
    // An optional email creates the doctor's login together with the profile (a separate path with its own transaction)
    const emailInput = DoctorLogin.readEmail(req.body.email);
    if (emailInput.given) {
      if (!DoctorLogin.isValidEmail(emailInput.email)) return errorResponse(res, DoctorLogin.EMAIL_INVALID_MESSAGE, 400);
      return await createDoctorWithLogin(req, res, emailInput.email);
    }

    // The plan limits how many active doctors a clinic can have (a removed doctor is soft-deleted with is_active = false and is not counted)
    const doctorLimit = doctorLimitFor(req.tenant?.plan);
    const activeDoctors = await pool.query('SELECT COUNT(*)::int AS n FROM clinic_doctors WHERE tenant_id = $1 AND is_active = true', [tenantId]);
    if (activeDoctors.rows[0].n >= doctorLimit) {
      return errorResponse(res, `Your plan allows up to ${doctorLimit} doctor(s). Upgrade your plan to add more.`, 403);
    }

    const doctor = await ClinicModel.createDoctor(pool, tenantId, req.body);
    return successResponse(res, doctor, 201);
  } catch (error) {
    next(error);
  }
}

/**
 * PATCH /clinic/doctors/:id/availability
 * Updates doctor availability
 * Body: { available: boolean, leaveDays: number }
 */
async function updateAvailability(req, res, next) {
  try {
    const tenantId = req.tenant.id;
    const { id } = req.params;
    if (!isUUID(id)) return errorResponse(res, 'Invalid doctor ID', 400);
    const { available, leaveDays } = req.body;
    // Staff input: 0 to 60 whole days (a missing value still means 0, as before). 999 is the internal "removed doctor" marker,
    // written only by deleteDoctor below, never through this route.
    if (leaveDays !== undefined && leaveDays !== null) {
      const days = Number(leaveDays);
      if (!Number.isInteger(days) || days < 0 || days > 60) {
        return errorResponse(res, 'Leave days must be a whole number from 0 to 60', 400);
      }
    }

    const doctor = await ClinicModel.updateDoctorAvailability(pool, tenantId, id, available, leaveDays);
    if (!doctor) {
      return errorResponse(res, 'Doctor not found', 404);
    }
    return successResponse(res, doctor);
  } catch (error) {
    next(error);
  }
}

/**
 * POST /clinic/doctors/:id/leave
 * Adds a leave date for doctor
 * Body: { leaveDate: string, reason: string }
 */
async function addLeave(req, res, next) {
  try {
    const tenantId = req.tenant.id;
    const { id } = req.params;
    if (!isUUID(id)) return errorResponse(res, 'Invalid doctor ID', 400);
    const { leaveDate, reason } = req.body;

    if (!leaveDate) return errorResponse(res, 'leaveDate is required', 400);
    if (!isISODate(leaveDate)) {
      return errorResponse(res, 'leaveDate must be a valid date in YYYY-MM-DD format', 400);
    }

    if (!(await doctorInTenant(tenantId, id))) return errorResponse(res, 'Not found', 404);

    const leave = await ClinicModel.addDoctorLeave(pool, tenantId, id, leaveDate, reason);
    return successResponse(res, leave, 201);
  } catch (error) {
    next(error);
  }
}

/**
 * GET /clinic/tokens
 * Gets token queue for today
 * Shows all tokens with status
 */
async function getTokenQueue(req, res, next) {
  try {
    const tenantId = req.tenant.id;
    // A doctor receives only their own rows (a doctor with no doctor link is refused); other roles see every doctor
    if (!doctorLinkOk(req, res)) return;
    const tokens = await ClinicModel.getTokenQueue(pool, tenantId, { doctorId: ownDoctorId(req) });
    return successResponse(res, tokens);
  } catch (error) {
    next(error);
  }
}

/**
 * GET /clinic/queue
 * Today's live queue for tokens and appointments (one row per booking, see ClinicModel.getQueue).
 * A doctor receives only their own rows; other roles see every doctor, optionally filtered by ?doctor_id.
 */
async function getQueue(req, res, next) {
  try {
    const tenantId = req.tenant.id;
    let doctorId = null;
    if (req.staff?.role === 'doctor') {
      if (!req.staff.doctor_id) return errorResponse(res, 'Your account is not linked to a doctor. Ask your admin.', 403);
      doctorId = req.staff.doctor_id;
    } else if (req.query.doctor_id) {
      if (!isUUID(String(req.query.doctor_id))) return errorResponse(res, 'Invalid doctor ID', 400);
      doctorId = String(req.query.doctor_id);
    }
    const rows = await ClinicModel.getQueue(pool, tenantId, { doctorId });
    return successResponse(res, rows);
  } catch (error) {
    next(error);
  }
}

/**
 * PATCH /clinic/tokens/:id/status
 * Updates token status
 * Body: { status: waiting|arrived|in_progress|completed }
 */
async function updateTokenStatus(req, res, next) {
  try {
    const tenantId = req.tenant.id;
    const { id } = req.params;
    if (!isUUID(id)) return errorResponse(res, 'Invalid token ID', 400);
    // A doctor changes tokens of their own schedule only (an unknown token still answers 404 below, as before)
    if (req.staff?.role === 'doctor') {
      if (!req.staff.doctor_id) return errorResponse(res, 'You can only change your own schedule.', 403);
      const owner = await pool.query('SELECT doctor_id FROM clinic_tokens WHERE id = $1 AND tenant_id = $2', [id, tenantId]);
      if (owner.rows.length && owner.rows[0].doctor_id !== req.staff.doctor_id) {
        return errorResponse(res, 'You can only change your own schedule.', 403);
      }
    }
    const { status } = req.body;
    // The values the dashboard sends today (arrived, in_progress, completed) plus waiting and arrived for stepping back
    if (!['waiting', 'arrived', 'in_progress', 'completed'].includes(status)) {
      return errorResponse(res, 'Invalid status', 400);
    }

    const token = await ClinicModel.updateTokenStatus(pool, tenantId, id, status);
    if (!token) {
      return errorResponse(res, 'Token not found', 404);
    }
    return successResponse(res, token);
  } catch (error) {
    if (error.code === 'DOCTOR_BUSY') {
      return errorResponse(res, error.message, 409);
    }
    if (error.code === 'TOKEN_CLOSED') {
      return errorResponse(res, error.message, 400);
    }
    next(error);
  }
}

// The doctor UPDATE shared by the plain update and the update with an email. db is the pool or a transaction client.
// email (already validated and lower-cased) is written only when given; null keeps the stored email, as before.
function updateDoctorRow(db, req, id, tenantId, email = null) {
  return db.query(
    `UPDATE clinic_doctors
     SET name                     = COALESCE($1, name),
         specialization           = COALESCE($2, specialization),
         phone                    = COALESCE($3, phone),
         qualification            = COALESCE($4, qualification),
         max_tokens_daily         = COALESCE($5, max_tokens_daily),
         consultation_fee         = COALESCE($6, consultation_fee),
         profile_description      = COALESCE($9, profile_description),
         avg_consultation_minutes = COALESCE($10, avg_consultation_minutes),
         email                    = COALESCE($11, email)
     WHERE id = $7 AND tenant_id = $8
     RETURNING *`,
    [
      req.body.name,
      req.body.specialization,
      req.body.phone,
      req.body.qualification,
      req.body.maxTokensDaily,
      req.body.consultationFee,
      id,
      tenantId,
      req.body.profileDescription !== undefined ? req.body.profileDescription : null,
      req.body.avgConsultationMinutes !== undefined ? parseInt(req.body.avgConsultationMinutes) : null,
      email
    ]
  );
}

// PATCH /clinic/doctors/:id with an email, in ONE transaction: the doctor update, then either the doctor's login is created (no login
// is linked yet) or the linked login's email is changed (admin only). The audit entry and the welcome email follow the commit.
async function updateDoctorWithEmail(req, res, email) {
  const { id } = req.params;
  const tenantId = req.tenant.id;
  const temp = await DoctorLogin.makeTempPassword(); // hashing is slow: done before the transaction opens
  const client = await pool.connect();
  let doctor;
  let createdStaff = null;
  let changedStaffId = null;
  try {
    await client.query('BEGIN');
    await DoctorLogin.lockEmail(client, email);

    const updated = await updateDoctorRow(client, req, id, tenantId, email);
    if (!updated.rows[0]) {
      await client.query('ROLLBACK');
      return errorResponse(res, 'Doctor not found', 404);
    }
    doctor = updated.rows[0];

    // The login linked to this doctor profile in this clinic (active or not)
    const linkedRes = await client.query(
      'SELECT id, email FROM staff WHERE doctor_id = $1 AND tenant_id = $2 ORDER BY created_at ASC LIMIT 1',
      [id, tenantId]
    );
    const linked = linkedRes.rows[0] || null;
    const emailDiffers = !linked || String(linked.email || '').trim().toLowerCase() !== email;

    if (linked && emailDiffers && req.staff?.role !== 'admin') {
      await client.query('ROLLBACK');
      return errorResponse(res, 'Only an admin can change a login email', 403);
    }
    if (emailDiffers && await StaffModel.isEmailInUse(client, email, linked ? linked.id : null)) {
      await client.query('ROLLBACK');
      return errorResponse(res, DoctorLogin.EMAIL_TAKEN_MESSAGE, 409);
    }

    if (!linked) {
      createdStaff = await DoctorLogin.insertDoctorLogin(client, tenantId, doctor, email, temp.hash);
    } else if (emailDiffers) {
      await StaffModel.updateStaff(client, tenantId, linked.id, { email });
      changedStaffId = linked.id;
    }
    await client.query('COMMIT');
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* the connection is released below */ }
    throw err;
  } finally {
    client.release();
  }

  if (req.body.consultationFee !== undefined) {
    await require('../../tenant/tenant.service').touchAiInfo(tenantId);
  }
  if (changedStaffId) {
    await logAction({ tenantId, staffId: req.staff?.id, action: 'staff.email_changed', entityType: 'staff', entityId: changedStaffId, ipAddress: req.ip });
  }
  if (createdStaff) {
    await logAction({ tenantId, staffId: req.staff?.id, action: 'staff.created', entityType: 'staff', entityId: createdStaff.id, ipAddress: req.ip });
    const emailSent = await sendWelcomeEmail({
      to: email,
      name: doctor.name,
      clinicName: req.tenant.name || 'Your Clinic',
      tempPassword: temp.password
    });
    return successResponse(res, { ...doctor, login: { created: true, emailSent: emailSent === true } });
  }
  return successResponse(res, doctor);
}

/**
 * PATCH /clinic/doctors/:id
 * Updates doctor details
 */
async function updateDoctor(req, res, next) {
  try {
    const { id } = req.params;
    if (!isUUID(id)) return errorResponse(res, 'Invalid doctor ID', 400);
    const tenantId = req.tenant.id;

    // Length limits (the columns: phone varchar(20), qualification varchar(255), profile_description text)
    const textLimits = [['profileDescription', 1000, 'Profile description'], ['phone', 20, 'Phone'], ['qualification', 200, 'Qualification']];
    for (const [field, max, label] of textLimits) {
      const value = req.body[field];
      if (value === undefined || value === null) continue;
      if (typeof value !== 'string') return errorResponse(res, `${label} must be text`, 400);
      if (value.length > max) return errorResponse(res, `${label} is too long (maximum ${max} characters)`, 400);
    }
    const minutesError = consultationMinutesError(req.body.avgConsultationMinutes);
    if (minutesError) return errorResponse(res, minutesError, 400);

    // An optional email creates the doctor's login or changes the linked login's email (a separate path with its own transaction)
    const emailInput = DoctorLogin.readEmail(req.body.email);
    if (emailInput.given) {
      if (!DoctorLogin.isValidEmail(emailInput.email)) return errorResponse(res, DoctorLogin.EMAIL_INVALID_MESSAGE, 400);
      return await updateDoctorWithEmail(req, res, emailInput.email);
    }

    const result = await updateDoctorRow(pool, req, id, tenantId);

    if (!result.rows[0]) {
      return errorResponse(res, 'Doctor not found', 404);
    }

    // A changed consultation fee is part of the clinic information the AI quotes: let it ignore its own older replies
    if (req.body.consultationFee !== undefined) {
      await require('../../tenant/tenant.service').touchAiInfo(tenantId);
    }

    return successResponse(res, result.rows[0]);
  } catch (err) {
    next(err);
  }
}

/**
 * DELETE /clinic/doctors/:id
 * Soft deletes doctor by marking inactive
 */
async function deleteDoctor(req, res, next) {
  try {
    const { id } = req.params;
    if (!isUUID(id)) return errorResponse(res, 'Invalid doctor ID', 400);
    const tenantId = req.tenant.id;

    // One transaction: the soft delete, and the doctor's login (role doctor only, linked to this profile) is switched off
    // with its sessions ended (StaffModel.deleteStaff, the same code as DELETE /staff/:id)
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `UPDATE clinic_doctors
         SET available_today = false,
             is_active = false,
             leave_days = $3
         WHERE id = $1 AND tenant_id = $2
         RETURNING *`,
        [id, tenantId, DOCTOR_DELETED_SENTINEL]
      );

      if (!result.rows[0]) {
        await client.query('ROLLBACK');
        return errorResponse(res, 'Doctor not found', 404);
      }

      const logins = await client.query(
        `SELECT id FROM staff WHERE doctor_id = $1 AND tenant_id = $2 AND role = 'doctor'`,
        [id, tenantId]
      );
      for (const login of logins.rows) {
        await StaffModel.deleteStaff(client, tenantId, login.id);
      }
      await client.query('COMMIT');
    } catch (txErr) {
      try { await client.query('ROLLBACK'); } catch (_) { /* the connection is released below */ }
      throw txErr;
    } finally {
      client.release();
    }

    return successResponse(
      res, { message: 'Doctor removed successfully' }
    );
  } catch (err) {
    next(err);
  }
}

async function getDoctorSchedule(req, res, next) {
  try {
    const tenantId = req.tenantId || req.tenant?.id;
    const { id } = req.params;
    if (!isUUID(id)) return errorResponse(res, 'Invalid doctor ID', 400);
    const schedule = await ClinicModel.getDoctorSchedule(pool, tenantId, id);
    return res.json({ success: true, data: schedule, error: null });
  } catch (err) {
    next(err);
  }
}

async function saveDoctorSchedule(req, res, next) {
  try {
    const tenantId = req.tenantId || req.tenant?.id;
    const { id } = req.params;
    if (!isUUID(id)) return errorResponse(res, 'Invalid doctor ID', 400);
    const { schedules } = req.body;
    // At most 21 rows: 7 days x up to 3 sessions a day (the Doctors screen allows 3 sessions per day).
    // Each row: day_of_week 0-6, is_available true/false, start_time and end_time as HH:MM or HH:MM:SS.
    if (!Array.isArray(schedules) || schedules.length > 21) {
      return errorResponse(res, 'Schedules must be a list of at most 21 entries', 400);
    }
    const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/;
    for (const s of schedules) {
      const day = Number(s && s.day_of_week);
      if (!s || typeof s !== 'object' || !Number.isInteger(day) || day < 0 || day > 6
        || typeof s.is_available !== 'boolean'
        || (s.is_available && (!TIME_RE.test(String(s.start_time)) || !TIME_RE.test(String(s.end_time))))) {
        return errorResponse(res, 'Each schedule entry needs day_of_week (0-6), is_available, and start_time and end_time as HH:MM', 400);
      }
    }
    if (!(await doctorInTenant(tenantId, id))) return errorResponse(res, 'Not found', 404);
    const result = await ClinicModel.saveDoctorSchedule(pool, tenantId, id, schedules);
    const today = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' })).getDay();
    await pool.query('UPDATE clinic_doctors SET available_today = false WHERE id = $1 AND tenant_id = $2 AND leave_days != 999', [id, tenantId]);
    await pool.query(`
      UPDATE clinic_doctors cd SET available_today = true
      FROM doctor_schedules ds
      WHERE ds.doctor_id = cd.id
      AND ds.doctor_id = $1
      AND cd.tenant_id = $2
      AND ds.day_of_week = $3
      AND ds.is_available = true
      AND cd.leave_days != 999
    `, [id, tenantId, today]);
    return res.json({ success: true, data: result, error: null });
  } catch (err) {
    next(err);
  }
}

async function getProcedures(req, res, next) {
  try {
    const tenantId = req.tenantId || req.tenant?.id;
    const { id } = req.params;
    if (!isUUID(id)) return errorResponse(res, 'Invalid doctor ID', 400);
    const procedures = await ClinicModel.getProcedures(pool, tenantId, id);
    return successResponse(res, procedures);
  } catch (err) { next(err); }
}

async function createProcedure(req, res, next) {
  try {
    const tenantId = req.tenantId || req.tenant?.id;
    const { id } = req.params;
    if (!isUUID(id)) return errorResponse(res, 'Invalid doctor ID', 400);
    const { name, duration_minutes } = req.body;
    if (!name || !duration_minutes) return errorResponse(res, 'name and duration_minutes are required', 400);
    if (typeof name !== 'string' || name.trim().length < 1 || name.trim().length > 100) {
      return errorResponse(res, 'Procedure name must be 1 to 100 characters', 400);
    }
    const duration = Number(duration_minutes);
    if (!Number.isInteger(duration) || duration < 1 || duration > 600) {
      return errorResponse(res, 'Duration must be a whole number of minutes from 1 to 600', 400);
    }
    if (!(await doctorInTenant(tenantId, id))) return errorResponse(res, 'Not found', 404);
    const procedure = await ClinicModel.createProcedure(pool, tenantId, id, name, duration_minutes);
    return successResponse(res, procedure, 201);
  } catch (err) { next(err); }
}

async function deleteProcedure(req, res, next) {
  try {
    const tenantId = req.tenantId || req.tenant?.id;
    const { procedureId } = req.params;
    if (!isUUID(procedureId)) return errorResponse(res, 'Invalid procedure ID', 400);
    const deleted = await ClinicModel.deleteProcedure(pool, tenantId, procedureId);
    if (!deleted) return errorResponse(res, 'Procedure not found', 404);
    return successResponse(res, deleted);
  } catch (err) { next(err); }
}

async function getAvailableSlots(req, res, next) {
  try {
    const tenantId = req.tenantId || req.tenant?.id;
    const { id } = req.params;
    if (!isUUID(id)) return errorResponse(res, 'Invalid doctor ID', 400);
    const { date, duration } = req.query;
    if (!date || !isISODate(date)) return errorResponse(res, 'Valid date (YYYY-MM-DD) is required', 400);
    let durationMinutes = parseInt(duration);
    let visitSlots = false;
    if (!duration || isNaN(durationMinutes)) {
      // Only an appointment-mode clinic may leave the duration out: the doctor's visit length is used. Token mode is unchanged.
      if ((await ClinicModel.getBookingMode(pool, tenantId)) !== 'appointment') return errorResponse(res, 'duration (minutes) is required', 400);
      const doctor = await ClinicModel.getDoctorById(pool, tenantId, id);
      if (!doctor) return errorResponse(res, 'Not found', 404);
      durationMinutes = ClinicModel.getVisitLengthMinutes(doctor.avg_consultation_minutes);
      visitSlots = true; // no duration given: a normal appointment visit of this doctor, not a procedure
    }
    const slots = await ClinicModel.getAvailableSlots(pool, tenantId, id, date, durationMinutes, visitSlots);
    return successResponse(res, slots);
  } catch (err) { next(err); }
}

/**
 * POST /clinic/doctors/:id/appointment-booking
 * Staff books a time-based appointment (appointment mode only). Body: patient_name, phone, date, start_time (HH:MM), notes?, marketing_consent?
 * The visit length is the doctor's average consultation time (15 minutes when not set). 409 when the time overlaps another time-based booking.
 */
async function createAppointmentBooking(req, res, next) {
  try {
    const tenantId = req.tenantId || req.tenant?.id;
    const { id } = req.params;
    if (!isUUID(id)) return errorResponse(res, 'Invalid doctor ID', 400);
    // A doctor books for their own schedule only (the same rule as the manual token booking)
    if (req.staff?.role === 'doctor' && !req.staff?.doctor_id) {
      return errorResponse(res, 'Your account is not linked to a doctor. Ask your admin.', 403);
    }
    if (req.staff?.role === 'doctor' && req.staff.doctor_id !== id) {
      return errorResponse(res, 'You can only book for your own schedule.', 403);
    }
    const { patient_name, phone, date, start_time, notes, marketing_consent, send_whatsapp, extra, expected_start_time } = req.body;
    // "Add anyway": the time is the one staff confirmed (expected_start_time); the model works out the real one under the doctor lock
    const isExtra = extra === true;
    if (isExtra && !String(expected_start_time || '').trim()) {
      return errorResponse(res, 'expected_start_time is required when extra is true', 400);
    }

    const patientName = Array.from(String(patient_name || '').trim().replace(/<[^>]*>/g, '')).slice(0, 255).join('');
    if (!patientName) return errorResponse(res, 'patient_name is required', 400);
    const phoneCheck = validatePhoneInput(phone);
    if (!phoneCheck.ok) return errorResponse(res, phoneCheck.error, 400);
    const normalizedPhone = phoneCheck.phone;
    if (!date || !isISODate(date)) return errorResponse(res, 'Valid date (YYYY-MM-DD) is required', 400);
    const timeMatch = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(String(isExtra ? expected_start_time : start_time || '').trim());
    if (!timeMatch) return errorResponse(res, isExtra ? 'Invalid expected_start_time. Use HH:MM' : 'Invalid start_time. Use HH:MM', 400);
    const startTime = `${timeMatch[1].padStart(2, '0')}:${timeMatch[2]}`;

    const todayIST = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
    const todayStr = `${todayIST.getFullYear()}-${String(todayIST.getMonth() + 1).padStart(2, '0')}-${String(todayIST.getDate()).padStart(2, '0')}`;
    if (date < todayStr) return errorResponse(res, 'Cannot book an appointment in the past', 400);
    if (date === todayStr && (parseInt(timeMatch[1], 10) * 60 + parseInt(timeMatch[2], 10)) <= todayIST.getHours() * 60 + todayIST.getMinutes()) {
      return errorResponse(res, 'Cannot book an appointment at a time that has already passed', 400);
    }

    // The doctor must belong to this clinic (an id from another clinic answers the same 404 as an unknown id)
    if (!(await doctorInTenant(tenantId, id))) return errorResponse(res, 'Not found', 404);
    if ((await ClinicModel.getBookingMode(pool, tenantId)) !== 'appointment') {
      return errorResponse(res, 'Appointment booking is not turned on for this clinic', 409);
    }

    const booking = await ClinicModel.createAppointmentBooking(pool, tenantId, id, {
      patientName,
      phone: normalizedPhone,
      notes: String(notes || '').trim().replace(/<[^>]*>/g, '').slice(0, 2000),
      date,
      startTime,
      marketingConsent: marketing_consent
    }, isExtra ? { extra: true, expectedStartTime: startTime } : undefined);

    // An "add anyway" booking is recorded once in the audit log. A failure of that write never affects the booking.
    if (isExtra) {
      try {
        await logAction({
          tenantId,
          staffId: req.staff?.id,
          action: 'appointment_extra',
          entityType: 'booking',
          entityId: booking.id,
          metadata: { doctor_id: id, date, time: booking.confirmation.start_time },
          ipAddress: req.ip
        });
      } catch (auditErr) {
        logger.warn(`appointment_extra audit failed: ${String(auditErr && auditErr.message).slice(0, 120)}`);
      }
    }

    // Optional confirmation (off unless send_whatsapp is exactly true). Sent after the booking is saved; a failure never affects it.
    // The clinic's daily cap on staff-triggered templates applies: over the cap the booking stands and only the message is skipped.
    let sendAllowed = false;
    if (send_whatsapp === true) {
      sendAllowed = (await reserveStaffTemplateSend(tenantId)).allowed;
      if (!sendAllowed) {
        booking.whatsapp_skipped = true;
        booking.whatsapp_skipped_reason = 'daily_limit';
      }
    }
    if (sendAllowed) {
      setImmediate(async () => {
        await runAsTenant(tenantId, async () => {
          try {
            const phoneRes = await pool.query('SELECT phone FROM customers WHERE id = $1 AND tenant_id = $2', [booking.customer_id, tenantId]);
            const savedPhone = phoneRes.rows[0]?.phone;
            if (!savedPhone) return;
            await sendTemplateMessage(savedPhone, 'procedure_scheduled', 'en', [
              { type: 'body', parameters: [
                { type: 'text', text: 'consultation' },
                { type: 'text', text: templateDateText(booking.confirmation.date) },
                { type: 'text', text: templateTimeText(booking.confirmation.start_time) }
              ]}
            ]);
          } catch (err) {
            logger.warn(`Appointment WhatsApp confirmation failed: ${String(err && err.message).slice(0, 120)}`);
          }
        });
      });
    }
    return successResponse(res, booking, 201);
  } catch (err) {
    // A refusal that carries a code (EXTRA_TIME_CHANGED) goes back as JSON with that code and the new time, so the screen can ask again
    if (err && err.name === 'BookingError' && err.code) {
      return res.status(err.statusCode || 409).json({ success: false, data: null, error: err.message, code: err.code, time: err.time || null });
    }
    next(err);
  }
}

/**
 * GET /clinic/doctors/:id/extra-slot?date=YYYY-MM-DD
 * Whether "add anyway" is possible for this doctor and date, and the time it would get: { allowed, time, reason, extrasUsed, extrasMax }.
 * Appointment mode only. A doctor can ask for their own schedule only.
 */
async function getExtraSlot(req, res, next) {
  try {
    const tenantId = req.tenantId || req.tenant?.id;
    const { id } = req.params;
    if (!isUUID(id)) return errorResponse(res, 'Invalid doctor ID', 400);
    if (req.staff?.role === 'doctor' && !req.staff?.doctor_id) {
      return errorResponse(res, 'Your account is not linked to a doctor. Ask your admin.', 403);
    }
    if (req.staff?.role === 'doctor' && req.staff.doctor_id !== id) {
      return errorResponse(res, 'You can only book for your own schedule.', 403);
    }
    const { date } = req.query;
    if (!date || !isISODate(date)) return errorResponse(res, 'Valid date (YYYY-MM-DD) is required', 400);
    if (!(await doctorInTenant(tenantId, id))) return errorResponse(res, 'Not found', 404);
    if ((await ClinicModel.getBookingMode(pool, tenantId)) !== 'appointment') {
      return errorResponse(res, 'Appointment booking is not turned on for this clinic', 409);
    }
    return successResponse(res, await ClinicModel.findNextExtraTime(pool, tenantId, id, date, new Date()));
  } catch (err) { next(err); }
}

async function createProcedureBooking(req, res, next) {
  try {
    const tenantId = req.tenantId || req.tenant?.id;
    const { id } = req.params;
    if (!isUUID(id)) return errorResponse(res, 'Invalid doctor ID', 400);
    // A doctor books for their own schedule only (the same rule as the manual token booking)
    if (req.staff?.role === 'doctor' && !req.staff?.doctor_id) {
      return errorResponse(res, 'Your account is not linked to a doctor. Ask your admin.', 403);
    }
    if (req.staff?.role === 'doctor' && req.staff.doctor_id !== id) {
      return errorResponse(res, 'You can only book for your own schedule.', 403);
    }
    const { procedure_id, customer_id, patient_id, date, start_time, end_time, phone, name, send_whatsapp } = req.body;
    // "name" is accepted as an alternative to patient_name. Cleaned like the appointment handler: text only, HTML tags removed,
    // at most 255 characters. A missing or non-text name stays '' so the required-field check below still answers 400.
    const rawPatientName = req.body.patient_name || name;
    const patient_name = typeof rawPatientName === 'string'
      ? Array.from(rawPatientName.trim().replace(/<[^>]*>/g, '')).slice(0, 255).join('').trim()
      : '';
    if (!procedure_id || !patient_name || !date || !start_time || !end_time) {
      return errorResponse(res, 'procedure_id, patient_name, date, start_time and end_time are required', 400);
    }
    if (!isISODate(date)) return errorResponse(res, 'Valid date (YYYY-MM-DD) is required', 400);

    const toMinutes = (t) => { const [h, m] = t.toString().split(':').map(Number); return h * 60 + m; };
    const startMins = toMinutes(start_time);
    const endMins = toMinutes(end_time);

    if (isNaN(startMins) || isNaN(endMins)) return errorResponse(res, 'Invalid time format. Use HH:MM', 400);
    if (endMins <= startMins) return errorResponse(res, 'End time must be after start time', 400);

    const todayIST = new Date(new Date().toLocaleString('en-US', { timeZone: 'Asia/Kolkata' }));
    const todayStr = `${todayIST.getFullYear()}-${String(todayIST.getMonth()+1).padStart(2,'0')}-${String(todayIST.getDate()).padStart(2,'0')}`;
    if (date < todayStr) return errorResponse(res, 'Cannot book a procedure in the past', 400);
    if (date === todayStr) {
      const nowMins = todayIST.getHours() * 60 + todayIST.getMinutes();
      if (startMins <= nowMins) return errorResponse(res, 'Cannot book a procedure at a time that has already passed', 400);
    }

    // The doctor, procedure, customer and patient must all belong to this clinic. Any miss answers the same 404,
    // so nothing reveals whether an id exists in another clinic.
    const notFound = () => errorResponse(res, 'Not found', 404);
    if (!isUUID(procedure_id) || (customer_id && !isUUID(customer_id)) || (patient_id && !isUUID(patient_id))) return notFound();
    if (!(await doctorInTenant(tenantId, id))) return notFound();
    const procOwn = await pool.query('SELECT 1 FROM procedures WHERE id = $1 AND tenant_id = $2 AND doctor_id = $3', [procedure_id, tenantId, id]);
    if (!procOwn.rows.length) return notFound();
    if (customer_id) {
      const custOwn = await pool.query('SELECT 1 FROM customers WHERE id = $1 AND tenant_id = $2', [customer_id, tenantId]);
      if (!custOwn.rows.length) return notFound();
    }
    if (patient_id) {
      // A patient belongs to one customer: when both ids are sent they must match
      const patOwn = await pool.query(
        'SELECT 1 FROM patients WHERE id = $1 AND tenant_id = $2 AND ($3::uuid IS NULL OR customer_id = $3::uuid)',
        [patient_id, tenantId, customer_id || null]
      );
      if (!patOwn.rows.length) return notFound();
    }

    // Without a customer_id a phone number can be given: the customer and patient are then found or created with the booking
    let contact;
    if (!customer_id && phone) {
      const phoneCheck = validatePhoneInput(phone);
      if (!phoneCheck.ok) return errorResponse(res, phoneCheck.error, 400);
      contact = { phone: phoneCheck.phone };
    }

    const booking = await ClinicModel.createProcedureBooking(pool, tenantId, id, procedure_id, customer_id, patient_id, patient_name, date, start_time, end_time, contact);

    // Send WhatsApp notification to patient (unless send_whatsapp is exactly false), within the clinic's daily staff template cap
    let sendAllowed = false;
    if (send_whatsapp !== false) {
      sendAllowed = (await reserveStaffTemplateSend(tenantId)).allowed;
      if (!sendAllowed) {
        booking.whatsapp_skipped = true;
        booking.whatsapp_skipped_reason = 'daily_limit';
      }
    }
    if (sendAllowed) setImmediate(async () => {
      await runAsTenant(tenantId, async () => {
      try {
        const phoneRes = await pool.query(`SELECT phone FROM customers WHERE id = $1 AND tenant_id = $2`, [booking.customer_id, tenantId]);
        const procRes = await pool.query(`SELECT name FROM procedures WHERE id = $1 AND tenant_id = $2`, [procedure_id, tenantId]);
        if (phoneRes.rows.length && procRes.rows.length) {
          const phone = phoneRes.rows[0].phone;
          const procedureName = procRes.rows[0].name;
          const formattedDate = templateDateText(date);
          const formattedTime = templateTimeText(start_time);
          // Only the approved template is sent: this confirmation is usually outside the 24-hour window.
          // A failed send is logged and recorded by the send helper (META_SEND_FAILED and send_failures).
          await sendTemplateMessage(phone, 'procedure_scheduled', 'en', [
            { type: 'body', parameters: [
              { type: 'text', text: procedureName },
              { type: 'text', text: formattedDate },
              { type: 'text', text: formattedTime }
            ]}
          ]);
        }
      } catch (err) {
        console.error('Procedure WhatsApp notification failed:', err.message);
      }
      });
    });

    return successResponse(res, booking, 201);
  } catch (err) { next(err); }
}

async function cancelProcedureBooking(req, res, next) {
  try {
    const tenantId = req.tenantId || req.tenant?.id;
    const { bookingId } = req.params;
    if (!isUUID(bookingId)) return errorResponse(res, 'Invalid booking ID', 400);
    // A doctor cancels procedures of their own schedule only (an unknown booking is handled by the model as before)
    if (req.staff?.role === 'doctor') {
      if (!req.staff.doctor_id) return errorResponse(res, 'You can only change your own schedule.', 403);
      const owner = await pool.query(
        `SELECT doctor_id FROM bookings WHERE id = $1 AND tenant_id = $2 AND booking_type = 'procedure'`,
        [bookingId, tenantId]
      );
      if (owner.rows.length && owner.rows[0].doctor_id !== req.staff.doctor_id) {
        return errorResponse(res, 'You can only change your own schedule.', 403);
      }
    }
    const booking = await ClinicModel.cancelProcedureBooking(pool, tenantId, bookingId);
    return successResponse(res, booking);
  } catch (err) { next(err); }
}

module.exports = {
  getDoctors,
  getDoctorById,
  createDoctor,
  updateAvailability,
  addLeave,
  getTokenQueue,
  getQueue,
  updateTokenStatus,
  updateDoctor,
  deleteDoctor,
  getDoctorSchedule,
  saveDoctorSchedule,
  getProcedures,
  createProcedure,
  deleteProcedure,
  getAvailableSlots,
  createProcedureBooking,
  createAppointmentBooking,
  getExtraSlot,
  cancelProcedureBooking
};
