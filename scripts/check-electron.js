// Runs before `npm run build` (prebuild): node_modules must hold the Electron major version package.json
// asks for. After a `git pull` that changes it, tsc would otherwise fail on the old Electron's types with
// errors that don't say why (e.g. "Property 'level' does not exist" on console-message).
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const wanted = require(path.join(root, 'package.json')).devDependencies.electron; // e.g. "^45.7.0"
let installed = null;
try {
  installed = JSON.parse(fs.readFileSync(path.join(root, 'node_modules', 'electron', 'package.json'), 'utf8')).version;
} catch {}

const major = (v) => String(v).replace(/^[^\d]*/, '').split('.')[0];
if (!installed || major(installed) !== major(wanted)) {
  console.error(
    `\n[SwiftDesk] node_modules có Electron ${installed || '(chưa cài)'}, nhưng package.json cần ${wanted}.\n` +
      '[SwiftDesk] Thoát SwiftDesk (cả biểu tượng ở khay hệ thống), chạy "npm install", rồi "npm start" lại.\n'
  );
  process.exit(1);
}
