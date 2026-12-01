// Small pure helpers for logging AI tool calls. No imports, so they can be tested without a database or the app.

// Tools whose doctor_name argument is written to the log (the name only: no patient text, no other argument, no phone numbers).
const DOCTOR_NAME_LOG_TOOLS = ['start_appointment_booking', 'check_doctor_availability'];

// A doctor_name value made safe for one log line: runs of 5 or more digits (a phone number) are removed, line breaks and tabs become
// spaces and the value is cut to 40 characters. An empty value shows as "-".
function doctorNameForLog(value) {
  const clean = String(value == null ? '' : value).replace(/\d{5,}/g, '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 40);
  return clean || '-';
}

module.exports = { DOCTOR_NAME_LOG_TOOLS, doctorNameForLog };
