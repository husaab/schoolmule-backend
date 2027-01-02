// Request bodies for the timetable reader, parsed after the rate limit so a
// refused caller never makes the server buffer anything.
//
//   readBody(fail)  multipart (text, template, setup and up to MAX_FILES
//                   files, held in memory, never on disk) or JSON
//   jsonBody(fail)  JSON up to 1 MB (a setup with its rules); jsonBody(fail,
//                   { limit: '4kb' }) for a small one such as an email
//
// `fail(res, status, message)` answers in the router's own envelope: the
// public routes say { ok: false, message }, the planner { status: 'failed', message }.

const express = require('express');
const multer = require('multer');
const LIMITS = require('../config/timetableLimits');
const { UPLOAD_MESSAGES } = require('../services/timetable/ai/errors');

const JSON_LIMIT = '1mb';
const FIELD_BYTES = 1024 * 1024;
const PASTE_TOO_LONG = `Paste up to ${LIMITS.MAX_TEXT_CHARS.toLocaleString('en-US')} characters.`;
const UNREADABLE = "That request can't be read.";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    files: LIMITS.MAX_FILES,
    fileSize: LIMITS.MAX_FILE_BYTES,
    fieldSize: FIELD_BYTES,
    fields: 10,
    parts: LIMITS.MAX_FILES + 10,
  },
}).any();

const TOO_MUCH = 'This is too much to send at once.';
const MULTER_ERRORS = {
  LIMIT_FILE_COUNT: () => [400, UPLOAD_MESSAGES.tooMany],
  LIMIT_FILE_SIZE: () => [400, UPLOAD_MESSAGES.tooBig],
  // A field over 1 MB: the pasted text says so plainly (a setup is just too much).
  LIMIT_FIELD_VALUE: (err) => [413, err.field === 'text' ? PASTE_TOO_LONG : TOO_MUCH],
};

const json = express.json({ limit: JSON_LIMIT });

function jsonBody(fail, { limit } = {}) {
  const parse = limit ? express.json({ limit }) : json;
  return (req, res, next) =>
    parse(req, res, (err) => {
      if (!err) return next();
      if (err.type === 'entity.too.large') return fail(res, 413, TOO_MUCH);
      return fail(res, 400, UNREADABLE);
    });
}

function readBody(fail) {
  const parseJson = jsonBody(fail);
  return (req, res, next) => {
    if (!req.is('multipart/form-data')) return parseJson(req, res, next);
    return upload(req, res, (err) => {
      if (!err) return next();
      const known = err instanceof multer.MulterError && MULTER_ERRORS[err.code];
      if (known) return fail(res, ...known(err));
      return fail(res, 400, UNREADABLE);
    });
  };
}

module.exports = { readBody, jsonBody };
