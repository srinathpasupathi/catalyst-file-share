'use strict';
const { createHandler } = require('./lib/app');
const { readConfig } = require('./lib/rules');
const { connect } = require('./lib/store');

module.exports = createHandler({ connect, config: readConfig(process.env) });
