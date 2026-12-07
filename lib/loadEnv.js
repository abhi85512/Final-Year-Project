// Minimal .env loader (no dependency). Real environment variables always win over .env values.
const fs = require('fs'), path = require('path');
try {
  const file = path.join(__dirname, '..', '.env');
  if (!fs.existsSync(file)) console.warn('No .env file found at: ' + file + '  (the file must be named exactly .env, not .env.txt)');
  else {
    console.log('Loaded settings from: ' + file);
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!m || line.trim().startsWith('#')) continue;
      let v = m[2];
      if (/^(".*"|'.*')$/.test(v)) v = v.slice(1, -1);
      if (v !== '' && process.env[m[1]] === undefined) process.env[m[1]] = v;
    }
  }
} catch (e) { console.warn('Could not read .env:', e.message); }
