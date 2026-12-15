import { CLIENT_PROFILES, DEFAULT_CONFIG, RULE_TYPE_SPECS } from './constants.js';
import {
	buildRuleComment,
	domainPattern,
	escapeHTML,
	extractYAMLSection,
	groupYAML,
	groupsFromConfig,
	hashCode,
	indentYAMLSection,
	nodeName,
	normalizeInput,
	normalizeYAMLText,
	objectToYAML,
	orderGroupEntries,
	parseInput,
	parseRuleCommentMeta,
	parseYAMLBlock,
	parseYAMLMapping,
	parseYAMLScalar,
	parseYAMLSequence,
	parsedYAMLSection,
	policyProviders,
	proxyProviderNames,
	quoteRuleLine,
	readRules,
	ruleCompatibilityIssues,
	ruleParts,
	scalar,
	scriptJSON,
	splitYAMLFlow,
	splitYAMLPair,
	staticTemplateConfig,
	stripYAMLComment,
	subscriptionSource,
	uniqueName,
	validateRuleFormat,
	yamlEntries
} from './yaml.js';

const UI_STYLES = /* __INLINE_UI_STYLES__ */ '';
const UI_LOGIN_STYLES = /* __INLINE_UI_LOGIN_STYLES__ */ '';
const UI_THEME_HEAD_JS = /* __INLINE_UI_THEME_HEAD_JS__ */ '';
const UI_BODY_HTML = /* __INLINE_UI_BODY_HTML__ */ '';
const UI_CLIENT_JS = /* __INLINE_UI_CLIENT_JS__ */ '';

function applyHTMLTokens(template, tokens) {
	return String(template || '').replace(/\{\{([A-Z0-9_]+)\}\}/g, (match, key) => (
		Object.prototype.hasOwnProperty.call(tokens, key) ? tokens[key] : match
	));
}

export function panelHTMLV2(data) {
	const { name, hasKV, sources, template, config, configError, preferences, rev, nonce } = data;
	const sharedFunctions = [
		scalar, objectToYAML, normalizeYAMLText, stripYAMLComment, splitYAMLFlow, splitYAMLPair,
		parseYAMLScalar, yamlEntries, parseYAMLBlock, parseYAMLMapping, parseYAMLSequence,
		parsedYAMLSection, extractYAMLSection, indentYAMLSection, policyProviders,
		parseRuleCommentMeta, buildRuleComment, quoteRuleLine, domainPattern,
		validateRuleFormat, ruleCompatibilityIssues, ruleParts, readRules,
		subscriptionSource, parseInput, nodeName, hashCode, uniqueName, normalizeInput,
		proxyProviderNames, groupYAML, orderGroupEntries, groupsFromConfig
	].map(fn => fn.toString()).join('\n');

	const runtimeDataScript = [
		`const CLIENT_PROFILES = ${scriptJSON(CLIENT_PROFILES)};`,
		`const RULE_TYPE_SPECS = ${scriptJSON(RULE_TYPE_SPECS)};`,
		`// Share the Worker YAML parser with the inline editor.`,
		sharedFunctions,
		`const NL = String.fromCharCode(10);`,
		`let serverRevision = ${rev};`,
		`const initialSources = ${scriptJSON(sources || '')};`,
		`const initialTemplate = ${scriptJSON(template || DEFAULT_CONFIG)};`,
		`const initialConfig = ${scriptJSON(config ?? DEFAULT_CONFIG)};`,
		`const initialConfigError = ${scriptJSON(configError || '')};`,
		`const defaultTemplate = ${scriptJSON(staticTemplateConfig(''))};`,
		`const initialPreferences = ${scriptJSON(preferences)};`,
		`const canWrite = true;`,
		`const subName = ${scriptJSON(name)};`
	].join('\n');

	const renderedBody = applyHTMLTokens(UI_BODY_HTML, {
		APP_NAME: escapeHTML(name),
		KV_BADGE_CLASS: hasKV ? 'pill-success' : 'pill-warning',
		KV_STATUS_DOT: hasKV ? 'status-dot is-live' : 'status-dot is-warn',
		KV_BADGE_TEXT: hasKV ? 'KV 正常' : '未绑定 KV',
		ROLE_BADGE_CLASS: 'pill-accent',
		ROLE_BADGE_TEXT: '管理员',
		CONFIG_ERROR_HIDDEN: configError ? '' : 'hidden',
		CONFIG_ERROR_TEXT: escapeHTML(configError ? '配置生成失败：' + configError : ''),
		SAVE_DISABLED: '', SAVE_LABEL: '保存工作区', CAN_WRITE_ATTR: 'true'
	});

	return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#F5F5F7">
<title>${escapeHTML(name)} · Mihomo Hub</title>
<script data-theme-init nonce="${nonce}">${UI_THEME_HEAD_JS}</script>
<style>${UI_STYLES}</style>
</head>
<body data-can-write="true">
${renderedBody}
<script nonce="${nonce}">
${runtimeDataScript}
${UI_CLIENT_JS}
</script>
</body>
</html>`;
}

const LOGIN_HTML = /* __INLINE_LOGIN__ */ '';
function pageHeaders(nonce) {
 return { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': `default-src 'none'; script-src 'nonce-${nonce}'; script-src-attr 'none'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'` };
}
function loginPage() {
 const nonce = randomSecret();
 return new Response(applyHTMLTokens(LOGIN_HTML, {
  NONCE: nonce,
  LOGIN_THEME_HEAD_JS: UI_THEME_HEAD_JS,
  LOGIN_STYLES: UI_LOGIN_STYLES
 }), { headers: pageHeaders(nonce) });
}
