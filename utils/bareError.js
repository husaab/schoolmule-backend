// utils/bareError.js

/**
 * An error for the log without what Postgres adds to it (detail, where), which
 * can quote the very row it refused. For code that writes people's details.
 */
const bareError = ({ name, code, message, stack } = {}) => ({ type: name, code, message, stack });

module.exports = { bareError };
