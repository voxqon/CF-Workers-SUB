import { readFileSync, writeFileSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function readUTF8(relPath) {
	return readFileSync(resolve(ROOT, relPath), 'utf8').replace(/\r\n/g, '\n');
}

function stripModuleSyntax(source) {
	return source
		.replace(/^import\s+[\s\S]*?from\s+['"][^'"]+['"];?\n*/gm, '')
		.replace(/^export\s+(?=(async\s+)?function\b|const\b|let\b|var\b|class\b)/gm, '')
		.trim();
}

function escapeEndScript(source) {
	return source.replace(/<\/script>/gi, '<\\/script>');
}

function escapeEndStyle(source) {
	return source.replace(/<\/style>/gi, '<\\/style>');
}

// Compile trusted UI attributes into a fixed handler table. Runtime values
// travel only in data attributes, never through eval or an inline handler.
function eventCompiler() {
	const handlers = new Map();
	const types = new Set();
	function compile(source) {
		return source.replace(/\son([a-z]+)="([^"]*)"/g, (_, type, expression) => {
			types.add(type);
			const attrs = [];
			function arg(value, numeric) {
				const name = `data-${type}-arg${attrs.length}`;
				attrs.push(`${name}="${value}"`);
				const read = `this.getAttribute('${name}')`;
				return numeric ? `Number(${read})` : read;
			}
			const code = expression
				.replace(/&quot;(' \+ escapeText\(other.id\) \+ ')&quot;/g, (_, value) => arg(value, false))
				.replace(/'\$\{key\}'/g, () => arg('${key}', false))
				.replace(/\$\{[^}]+\}|' \+ (?:[\w.]+|\(idx [+-] 1\)) \+ '/g, value => arg(value, true))
				.replaceAll("\\'", "'");
			if (code.includes('${') || code.includes("' + ")) throw new Error('Unsupported dynamic event: ' + type);
			if (!handlers.has(code)) handlers.set(code, handlers.size);
			return ` data-action-${type}="${handlers.get(code)}" ${attrs.join(' ')}`;
		});
	}
	function script() {
		const functions = Array.from(handlers.keys(), code => `function(event){${code}}`);
		return `const uiHandlers = [${functions.join(',\n')}];
for (const type of ${JSON.stringify([...types])}) {
  document.addEventListener(type, event => {
    const attr = 'data-action-' + type;
    const target = event.target.closest?.('[' + attr + ']');
    if (target) uiHandlers[Number(target.getAttribute(attr))]?.call(target, event);
  }, type === 'blur' || type === 'focus');
}`;
	}
	return { compile, script };
}
export function buildWorkerSource() {
	const cssFiles = [
		'src/ui/styles/tokens.css',
		'src/ui/styles/base.css',
		'src/ui/styles/components.css',
		'src/ui/styles/views.css'
	];
	const uiStyles = escapeEndStyle(cssFiles.map(readUTF8).join('\n\n').trim());
	const uiLoginStyles = escapeEndStyle([
		'src/ui/styles/tokens.css',
		'src/ui/styles/base.css',
		'src/ui/styles/login.css'
	].map(readUTF8).join('\n\n').trim());

	const uiThemeHeadJS = escapeEndScript(readUTF8('src/ui/scripts/theme-head.js').trim());

	const shellHTML = readUTF8('src/ui/templates/shell.html').trim();
	const pagesHTML = readUTF8('src/ui/templates/pages.html').trim();
	const events = eventCompiler();
	if (shellHTML.split('{{PAGES_CONTENT}}').length !== 2) throw new Error('Expected one pages marker');
	const uiBodyHTML = events.compile(shellHTML.replace('{{PAGES_CONTENT}}', () => pagesHTML));

	const jsFiles = [
		'src/ui/scripts/icons.js',
		'src/ui/scripts/qr.js',
		'src/ui/scripts/theme.js',
		'src/ui/scripts/ui.js',
		'src/ui/scripts/tokens.js',
		'src/ui/scripts/app.js'
	];
	const uiClientJS = escapeEndScript(events.compile(jsFiles.map(readUTF8).join('\n\n').trim()) + '\n' + events.script());

	const constantsSrc = stripModuleSyntax(readUTF8('src/worker/constants.js'));
	const apiSrc = ['auth', 'state', 'tokens', 'api'].map(name => stripModuleSyntax(readUTF8(`src/worker/${name}.js`))).join('\n\n');
	const yamlSrc = stripModuleSyntax(readUTF8('src/worker/yaml.js'));
	let templateSrc = stripModuleSyntax(readUTF8('src/worker/template.js'));

	const replacements = [
		["/* __INLINE_LOGIN__ */ ''", JSON.stringify(readUTF8('src/ui/templates/login.html'))],
		["/* __INLINE_UI_LOGIN_STYLES__ */ ''", JSON.stringify(uiLoginStyles)],
		["/* __INLINE_UI_STYLES__ */ ''", JSON.stringify(uiStyles)],
		["/* __INLINE_UI_THEME_HEAD_JS__ */ ''", JSON.stringify(uiThemeHeadJS)],
		["/* __INLINE_UI_BODY_HTML__ */ ''", JSON.stringify(uiBodyHTML)],
		["/* __INLINE_UI_CLIENT_JS__ */ ''", JSON.stringify(uiClientJS)]
	];

	for (const [marker, payload] of replacements) {
		if (!templateSrc.includes(marker)) {
			throw new Error('Missing template marker: ' + marker);
		}
		templateSrc = templateSrc.split(marker).join(payload);
	}

	return [
		'// Generated from src/ by scripts/build.mjs. Do not edit directly without running node scripts/build.mjs.',
		constantsSrc,
		'',
		apiSrc,
		'',
		yamlSrc,
		'',
		templateSrc,
		'export { WorkspaceState };',
		''
	].join('\n');
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
	const checkOnly = process.argv.includes('--check');
	const built = buildWorkerSource();
	const target = resolve(ROOT, '_worker.js');
	if (checkOnly) {
		const current = readFileSync(target, 'utf8').replace(/\r\n/g, '\n');
		if (current !== built) {
			console.error('_worker.js is out of sync with src/. Run: node scripts/build.mjs');
			process.exitCode = 1;
		} else {
			console.log('_worker.js is up to date.');
		}
	} else {
		writeFileSync(target, built, 'utf8');
		console.log('Built _worker.js (' + Buffer.byteLength(built, 'utf8') + ' bytes)');
	}
}
