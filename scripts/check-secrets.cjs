const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const patterns = [
  /\b\d{5,14}:[A-Za-z0-9_-]{25,}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/,
];

function scan(file) {
  const contents = fs.readFileSync(file, 'utf8');
  if (patterns.some(pattern => pattern.test(contents))) {
    console.error('Credential pattern detected in ' + file);
    process.exitCode = 1;
  }
}

function scanDirectory(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) scanDirectory(file);
    else if (entry.isFile()) scan(file);
  }
}

const tracked = execFileSync('git', ['ls-files', '-z']).toString().split('\0').filter(Boolean);
for (const file of tracked) if (fs.existsSync(file) && fs.statSync(file).isFile()) scan(file);

if (process.argv.includes('--build')) scanDirectory('build');
const base = process.env.SECRET_SCAN_BASE;
if (base) {
  const diff = execFileSync('git', ['diff', '--unified=0', base + '...HEAD'], { maxBuffer: 20000000 })
    .toString().split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++ '));
  if (diff.some(line => patterns.some(pattern => pattern.test(line)))) {
    console.error('Credential pattern detected in added lines.');
    process.exitCode = 1;
  }
}
