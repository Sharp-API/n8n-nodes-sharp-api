import fs from 'node:fs';
import path from 'node:path';

for (const [src, dst] of [
	['icons/sharpapi.svg', 'dist/icons/sharpapi.svg'],
	['icons/sharpapi.dark.svg', 'dist/icons/sharpapi.dark.svg'],
	['nodes/SharpApi/SharpApi.node.json', 'dist/nodes/SharpApi/SharpApi.node.json'],
]) {
	fs.mkdirSync(path.dirname(dst), { recursive: true });
	fs.copyFileSync(src, dst);
}
console.log('Copied SharpAPI n8n assets into dist/');
