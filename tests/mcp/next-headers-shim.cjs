'use strict';
const realNextHeaders = require('next/headers.js');

async function cookies() {
  const testCookies = globalThis.__TOYHOURSE_TEST_COOKIES__;
  if (Array.isArray(testCookies)) {
    return {
      getAll: () => testCookies,
      get: (name) => testCookies.find((c) => c.name === name),
      has: (name) => testCookies.some((c) => c.name === name),
    };
  }
  return realNextHeaders.cookies();
}

async function headers() {
  const testHeaders = globalThis.__TOYHOURSE_TEST_HEADERS__;
  if (testHeaders instanceof Headers) {
    return testHeaders;
  }
  return realNextHeaders.headers();
}

async function draftMode() {
  return realNextHeaders.draftMode();
}

exports.cookies = cookies;
exports.headers = headers;
exports.draftMode = draftMode;
