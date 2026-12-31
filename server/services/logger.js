'use strict';
const ts = () => new Date().toISOString().replace('T', ' ').slice(0, 19);
function fmt(level, ...a) { console.log(`[${ts()}] [${level}]`, ...a); }
module.exports = {
  info: (...a) => fmt('INFO', ...a),
  warn: (...a) => fmt('WARN', ...a),
  error: (...a) => fmt('ERROR', ...a),
  debug: (...a) => process.env.CVS_DEBUG ? fmt('DEBUG', ...a) : null,
};
