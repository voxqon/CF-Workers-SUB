export const DEFAULT_TOKEN = 'auto';
export const DEFAULT_NAME = 'Clash Verge Hub';
export const DEFAULT_CONFIG = `mixed-port: 7890
allow-lan: false
mode: rule
log-level: info
ipv6: false
unified-delay: true
tcp-concurrent: true
find-process-mode: strict
global-client-fingerprint: chrome
external-controller: 127.0.0.1:9090
profile:
  store-selected: true
  store-fake-ip: true
proxies: []
proxy-groups:
  - name: Proxy
    type: select
    proxies:
      - DIRECT
rules:
  - GEOIP,LAN,DIRECT
  - GEOIP,CN,DIRECT
  - MATCH,Proxy
`;

export const DEFAULT_PREFERENCES = Object.freeze({
	useSubscriptions: true,
	useNodes: true,
	providerInterval: 3600,
	healthCheck: true,
	healthCheckURL: 'https://www.gstatic.com/generate_204',
	healthCheckInterval: 600,
	groups: [],
	ruleProviders: '',
	rules: ''
});

export const CLIENT_PROFILES = {
	mihomo: {
		id: 'mihomo',
		name: 'Mihomo / Clash Verge',
		shortName: 'Mihomo',
		description: '主力内核：支持全部 Mihomo / Clash Meta 规则、GEOSITE、DOMAIN-REGEX、mrs 规则集及 REJECT-DROP / PASS 动作',
		unsupportedTypes: [],
		unsupportedActions: [],
		unsupportedProviderFormats: []
	},
	clash: {
		id: 'clash',
		name: 'Clash Classic / Premium',
		shortName: 'Clash Classic',
		description: '传统 Clash 内核：不支持 GEOSITE、DOMAIN-REGEX、PROCESS-PATH、IP-ASN、NETWORK、UID、REJECT-DROP、PASS 及 mrs 规则集',
		unsupportedTypes: ['GEOSITE', 'DOMAIN-REGEX', 'PROCESS-PATH', 'IP-ASN', 'IN-PORT', 'NETWORK', 'UID', 'SUB-RULE'],
		unsupportedActions: ['REJECT-DROP', 'PASS'],
		unsupportedProviderFormats: ['mrs']
	}
};

export const RULE_TYPE_SPECS = [
	{ type: 'DOMAIN-SUFFIX', category: 'domain', label: '域名后缀', valueLabel: '域名后缀', placeholder: 'example.com', needsValue: true, supportsNoResolve: false, clients: ['mihomo', 'clash'], hint: '匹配该域名及其所有子域名' },
	{ type: 'DOMAIN', category: 'domain', label: '精确域名', valueLabel: '完整域名', placeholder: 'api.example.com', needsValue: true, supportsNoResolve: false, clients: ['mihomo', 'clash'], hint: '仅匹配完全一致的主机名' },
	{ type: 'DOMAIN-KEYWORD', category: 'domain', label: '域名关键字', valueLabel: '关键字', placeholder: 'google', needsValue: true, supportsNoResolve: false, clients: ['mihomo', 'clash'], hint: '域名包含该关键字即命中' },
	{ type: 'DOMAIN-REGEX', category: 'domain', label: '域名正则', valueLabel: '正则表达式', placeholder: '^ad\\..*\\.example\\.com$', needsValue: true, supportsNoResolve: false, clients: ['mihomo'], hint: '仅 Mihomo 支持的域名正则匹配' },
	{ type: 'RULE-SET', category: 'ruleset', label: 'Rule Provider', valueLabel: '规则集名称', placeholder: 'china', needsValue: true, supportsNoResolve: true, clients: ['mihomo', 'clash'], hint: '引用下方定义的 Rule Provider（mrs 格式仅 Mihomo 支持）' },
	{ type: 'GEOSITE', category: 'ruleset', label: 'GeoSite 分组', valueLabel: 'GeoSite 标签', placeholder: 'cn / geolocation-!cn', needsValue: true, supportsNoResolve: false, clients: ['mihomo'], hint: '仅 Mihomo 支持的内置 GeoSite 数据库分类' },
	{ type: 'GEOIP', category: 'ip', label: 'GeoIP 国家/地区', valueLabel: '国家代码', placeholder: 'CN / LAN', needsValue: true, supportsNoResolve: true, clients: ['mihomo', 'clash'], hint: '按目标 IP 所属地区匹配，建议非直连域名配合 no-resolve' },
	{ type: 'IP-CIDR', category: 'ip', label: 'IPv4 网段', valueLabel: 'IPv4 CIDR', placeholder: '192.168.0.0/16', needsValue: true, supportsNoResolve: true, clients: ['mihomo', 'clash'], hint: '匹配 IPv4 地址段，格式为 x.x.x.x/掩码' },
	{ type: 'IP-CIDR6', category: 'ip', label: 'IPv6 网段', valueLabel: 'IPv6 CIDR', placeholder: 'fc00::/7', needsValue: true, supportsNoResolve: true, clients: ['mihomo', 'clash'], hint: '匹配 IPv6 地址段，格式为前缀/掩码' },
	{ type: 'IP-ASN', category: 'ip', label: 'IP ASN', valueLabel: '自治系统号', placeholder: '13335', needsValue: true, supportsNoResolve: true, clients: ['mihomo'], hint: '仅 Mihomo 支持按自治系统编号匹配' },
	{ type: 'PROCESS-NAME', category: 'process', label: '进程名称', valueLabel: '进程名', placeholder: 'curl / chrome.exe', needsValue: true, supportsNoResolve: false, clients: ['mihomo', 'clash'], hint: '按本机发起连接的进程名匹配' },
	{ type: 'PROCESS-PATH', category: 'process', label: '进程路径', valueLabel: '可执行文件路径', placeholder: '/usr/bin/curl', needsValue: true, supportsNoResolve: false, clients: ['mihomo'], hint: '仅 Mihomo 支持按完整可执行文件路径匹配' },
	{ type: 'DST-PORT', category: 'port', label: '目标端口', valueLabel: '端口或范围', placeholder: '443 / 8000-9000', needsValue: true, supportsNoResolve: false, clients: ['mihomo', 'clash'], hint: '匹配目标端口，支持单端口或范围' },
	{ type: 'SRC-PORT', category: 'port', label: '源端口', valueLabel: '端口或范围', placeholder: '7890', needsValue: true, supportsNoResolve: false, clients: ['mihomo', 'clash'], hint: '匹配本地源端口' },
	{ type: 'NETWORK', category: 'port', label: '传输协议', valueLabel: 'tcp / udp', placeholder: 'udp', needsValue: true, supportsNoResolve: false, clients: ['mihomo'], hint: '仅 Mihomo 支持按 tcp / udp 协议分流' },
	{ type: 'MATCH', category: 'fallback', label: '兜底规则 (MATCH)', valueLabel: '无需内容', placeholder: '', needsValue: false, supportsNoResolve: false, clients: ['mihomo', 'clash'], hint: '必须放在规则列表末尾，命中所有未匹配的流量' }
];
