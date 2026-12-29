/**
 * "YYYY-MM-DD" for a date column. The database driver returns those as Date objects at
 * local midnight, and String(date) then starts with the weekday ("Thu Jan 01 2026"),
 * which neither compares nor parses as a date.
 */
function dateText(value) {
  if (value === null || value === undefined || value === '') return null;
  if (!(value instanceof Date)) return String(value).slice(0, 10);
  const pad = (part) => String(part).padStart(2, '0');
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
}

module.exports = { dateText };
