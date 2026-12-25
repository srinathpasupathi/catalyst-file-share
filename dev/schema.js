'use strict';
// The tables from the README, for the fake.
module.exports = {
  Shares: {
    share_id: { max: 32, unique: true },
    link_hash: { max: 64, unique: true },
    share_state: { max: 20 },
    file_name: { max: 255 },
    file_size: { type: 'bigint' },
    upload_key: { max: 255 },
    object_key: { max: 255 },
    password_hash: { max: 100 },
    max_downloads: { type: 'bigint' },
    downloads_used: { type: 'bigint' },
    withdrawn_at: { type: 'bigint' },
    expires_at: { type: 'bigint' },
    upload_expires_at: { type: 'bigint' },
    purge_after: { type: 'bigint' },
  },
  PasswordTries: {
    try_key: { max: 64, unique: true },
    tries: { type: 'bigint' },
    window_ends: { type: 'bigint' },
  },
};
