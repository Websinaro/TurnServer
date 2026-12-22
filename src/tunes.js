'use strict';
// Tunes are read into memory once and served by content hash, so any CDN can cache them forever.
const fs = require('fs'), path = require('path'), crypto = require('crypto');

module.exports = dir => {
  const files = new Map(), languages = {};
  for (const lang of fs.readdirSync(dir)) {
    if (!/^[a-z]{2,3}$/.test(lang)) continue;
    for (const name of fs.readdirSync(path.join(dir, lang))) {
      const m = /^([a-z_]+)\.(wav|mp3|ogg)$/.exec(name);
      if (!m) continue;
      const data = fs.readFileSync(path.join(dir, lang, name));
      const sha256 = crypto.createHash('sha256').update(data).digest('hex');
      const file = `${sha256}.${m[2]}`;
      files.set(file, { data, type: { wav: 'audio/wav', mp3: 'audio/mpeg', ogg: 'audio/ogg' }[m[2]] });
      (languages[lang] ||= {})[m[1]] = { url: `/v1/tunes/files/${file}`, sha256, bytes: data.length };
    }
  }
  if (!languages.en) throw new Error(`No tunes found in ${dir}/en`);
  const manifest = Buffer.from(JSON.stringify({ languages }));
  const etag = `"${crypto.createHash('sha256').update(manifest).digest('hex').slice(0, 32)}"`;
  return { files, manifest, etag };
};
