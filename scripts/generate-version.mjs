import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const publicDir = path.join(__dirname, '../src/renderer/public');
const versionFilePath = path.join(publicDir, 'version.json');

const versionData = {
  version: Date.now().toString(),
  builtAt: new Date().toISOString()
};

if (!fs.existsSync(publicDir)) {
  fs.mkdirSync(publicDir, { recursive: true });
}

fs.writeFileSync(versionFilePath, JSON.stringify(versionData, null, 2));
console.log(`Generated version.json with ID: ${versionData.version}`);
