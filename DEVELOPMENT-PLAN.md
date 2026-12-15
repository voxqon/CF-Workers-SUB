# CF-Workers-SUB 开发计划

核对日期为 2026-12-15，基线为 `a02cdeb`。第一节记录现状，其余为建议实施方案。仅做规划，未改运行代码或部署。下文除基线检查和官方源码核对外，所有验收均待验证。

推荐单管理员会话、每个工作区一个 SQLite Durable Object（下称 DO）、KV 保存版本化工作区快照、Worker 拉取上游并内联授权节点。这样每个下载请求都有明确的撤销检查点，四种格式共享同一份授权结果。代价是增加 DO 绑定和跨区访问，客户端的上游自动刷新改为刷新本订阅。首版不提供原始 provider 直通，也不保留旧凭据兼容期。

## 1. 已核对的调用链

|入口|实际行为和修改位置|
|---|---|
|README.md、`src/worker/constants.js`、`src/worker/api.js` 的 `fetch`|README 推荐 `/<TOKEN>?manage` 和 `/sub?token=<GUESTTOKEN>`。实际管理值为 `env.TOKEN \|\| DEFAULT_TOKEN`，默认 `auto`。访客依次取 `GUESTTOKEN`、`GUEST`、`yaml.js:digestToken` 对管理值做 SHA-256 后取前 12 字节的 24 位十六进制值。空字符串会继续回退，两值相等时访客也能写。|
|`fetch` 入口匹配|取 `get('token')` 的第一个值，非空则使用，否则取最后一个非空路径段，任意路径前缀均可。另有 `pathname === '/' + token` 独立放行，故管理路径带错误查询值仍能通过外层检查。POST 用提取值判写权限，其余方法进入同一读分支。无登录、会话和退出。|
|`fetch → readWorkspace → renderPanel`|无查询且 UA 含 Mozilla、Chrome 或 Safari，或存在 `manage`（含 `manage=0`）均渲染面板。访客同样能读源、模板和配置。`renderPanel` 重算 `canWrite`，管理主链接为管理路径，访客主链接及只读链接为访客查询地址。`tg: settings` 被传入但未由模板解构。|
|`src/worker/template.js:panelHTMLV2/applyHTMLTokens`|将 `primaryURL/guestURL`、初始数据、`canWrite` 注入脚本和 HTML，`endpoint` 取去掉片段的当前 URL。`src/ui/templates/pages.html` 两张链接卡和 `shell.html` 顶栏、二维码弹窗使用这些值。`scripts/app.js:copyText/fallbackCopy`、`importClashVerge` 拼接 `clash://install-config`，`openQRModal → qr.js:renderQRCodeSVG` 本地生成，`activeQRURL` 默认主链接。`downloadYAML` 导出预览文本。|
|`src/ui/scripts/app.js → api.js:saveRequest`|`submitSmartImport/importConfigFile → importFullConfig`、`schedulePreview → refreshPreview`、`markDirty → queueWorkspaceSave → saveWorkspace` 和 `flushWorkspaceSave` 的 keepalive 都 POST 到当前地址。先检查 KV，`preview` 调 `buildClashConfigWithReport`，`import-config` 调 `workspaceFromConfig/buildClashConfig`，两者均早于 `!canWrite`。`workspace` 校验后并发写三个键，部分成功不能撤回。另有 `clash-data/clash-config/tg-config` 写分支。|
|`readWorkspace/readSettings/readKV`|`LINK.txt` 缺失为 null，模板优先 `clash-template.yaml`，再 `clash-config.yaml`，最后 `DEFAULT_CONFIG`。`CONFIG.json` 需为对象。缺 KV 有默认读值，实际读异常返回 503。`yaml.js:storedPreferences/normalizePreferences/groupsFromConfig` 恢复组、规则与偏好。`sourcesFromConfig` 在来源缺失时提取模板节点和 HTTP(S) 源，显式空串保留。|
|`yaml.js:buildClashConfigWithReport`|仅 `client=clash` 选 Classic，其余默认 Mihomo。`parseInput → normalizeInput` 分离 URI、JSON 和 URL，按 `useNodes/useSubscriptions` 开关筛选。`linkToProxy/jsonProxy` 写节点。`proxyProviderNames` 配合模板名称和 URL 或单 URL 匹配，复制 provider 或直接写上游 URL。`groupYAML/orderGroupEntries` 生成 `proxies/use`，空组补 DIRECT。`staticTemplateConfig` 按行排除五节，其他内容保留。空规则或规则源可从模板回填，`policyProviders/validateRuleTargets/compileRulesForClient` 校验和裁剪。当前没有服务端上游节点过滤。|
|构建和测试|`scripts/build.mjs:buildWorkerSource` 拼接四份 CSS、主题头、shell/pages、icons/qr/theme/ui/app，替换四个内联标记。`stripModuleSyntax` 去 import 和部分 export。`panelHTMLV2` 还用 `sharedFunctions` 的 `toString()` 注入解析器。`tests/config.test.mjs` 和 `tests/ui-theme.test.mjs` 在 VM 中改写默认导出并用旧凭据访问，需一起迁移。|

## 2. 按依赖顺序交付

每阶段一个可审查变更，先在隔离环境串联。当前推送 main 可自动发布，阶段 0 先隔离生产发布。中间版本不可接生产流量。

|阶段、目标|修改文件和执行顺序|主要风险、验收条件|回滚|
|---|---|---|---|
|0 固化基线|`.github/workflows/deploy.yml` 分开验证与生产发布，`tests/fixtures/` 建脱敏旧 KV、上游和四客户端样本，记录明暗及手机截图。`scripts/build.mjs` 增加显式模块清单和缺标记检查。|防止误部署或丢失动态依赖。旧行为有基线，构建两次内容一致。|撤回构建改动，维持生产发布暂停。|
|1 管理边界|`src/worker/{api,constants,template}.js`，新增 `auth.js/state.js`，接入 DO、登录页和固定路由。`src/ui/scripts/app.js` 统一请求，先关闭下载。更新两份 VM 测试及 `tests/auth.test.mjs`。|避免漏掉预览、导入和离页保存。未认证不触发工作区读写，凭据轮换后旧会话拒绝。|切换到只返回维护页的版本，恢复管理员配置后复测。|
|2 数据与授权|新增 `src/worker/{workspace,catalog,acl,tokens}.js`，改 `yaml.js` 和 `app.js` 的来源编辑。先做只读迁移演练，再写快照、稳定 ID、版本检查和 Token 生命周期。|旧排除项错配、并发覆盖。通过第 4 节所有行及迁移幂等测试。|丢弃未发布快照，保留 DO 撤销记录，下载保持关闭。|
|3 统一输出|新增 `src/worker/{upstream,subscription,formats}.js`，改 `api.js/yaml.js/constants.js`。依次实现受限拉取、规范化、过滤、YAML 重建、URI 编码、末次复核。|模板绕过、协议丢字段。整个响应和解码后的对象须通过第 8 节测试。|关闭失败的格式并返回 503，公共过滤失败则关闭所有下载。|
|4 面板|`src/ui/templates/{shell,pages}.html`，新增 `login.html`、`scripts/tokens.js`，改 `template.js`、构建清单、`app.js/ui.js/icons.js` 与原 CSS。接预览、授权和一次性展示。|旧页面残留密钥或误操作。主题、移动、冲突、退出、二维码测试通过。|隐藏 Token 编辑，保留新鉴权及已生效权限。|
|5 切换与清理|`.github/deploy.mjs`、工作流、`README.md`、`tests/` 和第 7 节清单。跑演练、客户端实测、冻结写入、迁移、切流、复核。|旧版本并行服务会绕过新入口。要求所有域名旧链接拒绝，备份恢复演练通过。|按第 7 节回到兼容新权限的版本或维护页。|

所有运行逻辑从 `src/` 改。构建时显式追加 `export { WorkspaceState }` 保留 DO 命名导出，默认导出仍为 Worker。VM 夹具适配该导出并注入 Web Crypto、Cookie、时钟、DO 与 fetch 替身。另跑 Workers 本地运行时集成测试，覆盖真实模块和事务。每次用构建脚本生成并提交 `_worker.js`，禁止手改。

## 3. 登录、接口和密钥

1. 部署者在本地通过隐藏输入生成单管理员校验记录。用独立 16 字节随机盐和 PBKDF2-HMAC-SHA256，保存算法、迭代数和 32 字节结果。以 600000 次为压测起点，核对 Workers 实际支持和 CPU 预算，超限则调整运行预算或使用受控身份服务。通过 Worker Secrets 设置 `ADMIN_USER`、`ADMIN_VERIFIER`、独立随机 `TOKEN_PEPPER`、`IDENTITY_KEY`，配置 `PUBLIC_ORIGIN` 和单调 `ADMIN_EPOCH`。缺配置拒绝服务，无默认账号和公开注册。
2. 仅 HTTPS 同源 JSON 登录。DO 按可信客户端 IP 和账号分别计数，建议 10 分钟内 5 次/IP、30 次/账号后短暂退避，返回 429 和 Retry-After。未知用户执行相同成本校验，恒时比对，统一失败文案。成功重发 32 字节随机会话，DO 存摘要、凭据代数、CSRF 校验值及时间。Cookie 使用 `__Host-session; Secure; HttpOnly; SameSite=Strict; Path=/`，不设 Domain，闲置 30 分钟、绝对 8 小时，服务端强制到期。
3. 登录检查固定 Origin、媒体类型和自定义请求头。其余管理变更和 POST 还校验会话绑定的 `X-CSRF-Token`，通过已登录会话接口签发，仅保存在内存。禁跨域读取，拒绝缺失或错误 Origin。退出服务端删除并清 Cookie。改名、改密或遗忘密码由 Cloudflare 账户持有人更新 Secrets、递增代数，维护期间将 DO 最低代数同步提升并清空会话，禁止旧部署降级。无 URL 重置后门。
4. 管理响应和下载均 `private, no-store`，设置 `Referrer-Policy: no-referrer`、禁止嵌框和 MIME 嗅探。来源名、节点和错误均按上下文转义，动态事件改用 ID 委托，清理内联事件后启用 nonce CSP。审计只记事件、ID、版本、结果，屏蔽查询串、Cookie、正文和上游 URL，检查边缘日志和分析采集配置。

|方法与路径|服务端准入和结果|
|---|---|
|GET `/login`，GET `/admin`|公开登录页无工作区数据。管理页先验会话，失败 303 到固定登录页。|
|POST `/api/login`、GET `/api/session`、POST `/api/logout`|登录成功设 Cookie，后两者需会话，退出需 CSRF。|
|GET/PUT `/api/workspace`、POST `/api/preview`、POST `/api/import-config`|管理员，非 GET 需 CSRF。导入只生成草稿。PUT 校验版本后发布。|
|GET `/api/catalog`、POST `/api/catalog/refresh`、POST `/api/tokens/preview`|管理员。按已有源 ID 刷新，预览使用正式过滤器和指定目录版本，不接受任意抓取地址。|
|GET/POST `/api/tokens`、PATCH/DELETE `/api/tokens/:id`、POST `/api/tokens/:id/reset`|管理员。PATCH 只接收名称、状态、权限。创建 201、重置 200，仅这两次返回新明文。删除 204。|
|GET `/sub?token=<TOKEN>&client=…`|仅订阅密钥，忽略管理 Cookie。无效、停用、已删统一 404，无授权节点 403。浏览器 UA 也只能下载。|
|其他|旧路径、任意 `manage`、管理路径携带 `token` 一律 404。方法错误 405，重复参数或未知格式 400。管理 API 无会话 401，CSRF 失败 403。先路由鉴权再读业务数据。|

Token 形如 `s1.<随机UUID>.<32随机字节的base64url>`。用 `crypto.getRandomValues` 和 `randomUUID`，按 ID 查 DO，保存完整串的 HMAC-SHA256，使用独立 pepper，恒时校验。列表只显名称、ID 短码、状态、版本及有效数量，不回传摘要。新建默认停用且无权。重置原子替换摘要并增加密钥代数和修订号，保留 ID、名称、启用状态和 ACL。响应丢失需再次重置，禁止自动重试。停用后再启用恢复当前代密钥，若已泄露先重置。删除销毁摘要，留不可复用 ID 墓碑。

工作区和 Token 编辑分别要求 `If-Match`，缺失 428，过期 412。权限提交还须匹配目录和工作区版本，否则 409，刷新差异后重新确认。DO 事务内重验会话、版本并写入，重置与编辑同时提交只允许一方成功。创建用请求 ID 防重复，不缓存明文。B 的版本不随 A 变化。

[Cloudflare KV 一致性说明](https://developers.cloudflare.com/kv/concepts/how-kv-works/)指出跨区可能延迟 60 秒或更久，缺失结果也会缓存。纯 KV 无可承诺的全球失效上限，缩短 TTL 不能满足即时撤销。按 [DO 存储语义](https://developers.cloudflare.com/durable-objects/concepts/what-are-durable-objects/)，同一工作区始终定位到同一个对象。开始下载时核验摘要和状态，缓冲输出后、发送前再核验密钥代数、Token 修订、工作区及相关目录版本。变更则丢弃结果，密钥撤销返回 404，其他版本冲突重算一次再失败关闭。DO 不可用返回 503，禁止读旧缓存放行。

**失效边界**为 DO 提交成功后发生的授权检查。管理成功响应之后发起的请求必须全部拒绝旧密钥。已通过末次检查的在途响应可能完成，已下载的节点凭据仍可能可用，真正断开需上游轮换或停用节点账号。多地域预热后在提交确认时刻和其后 1、5、30、60、120 秒重复旧新链接对照，并用阻塞上游模拟跨越重置的请求，记录无密钥的修订号和结果。

## 4. 资源模型和权限判定

下例用短 ID 代替 UUID，省略真实地址、节点认证字段和长模板。KV 键为 `ws:v2:<snapshotId>`，DO 存当前指针、摘要、目录版本、会话和 Token。写入全新快照后再以 DO 事务比较旧版本、更新指针。KV 暂时读不到或摘要不符返回 503，禁止回读前一版。失败产生的孤立快照延迟回收。

```json
{
  "workspace": {
    "schema": 2, "rev": 41, "snapshotId": "w41",
    "sources": [{"id":"s1","name":"甲","enabled":true,"url":"https://feed.example/…","rev":3}],
    "manual": [{"id":"m1","name":"Y","enabled":true,"type":"trojan","password":"<已脱敏>"}],
    "template":"<已脱敏>","preferences":{"useSubscriptions":true,"useNodes":true,"groups":[],"rules":"…","ruleProviders":"…"}
  },
  "catalog": {"sourceId":"s1","rev":8,"nodes":[{"id":"x","fingerprint":"<HMAC>","name":"X"},{"id":"z","fingerprint":"<HMAC>","name":"Z"}]},
  "tokens": [
    {"id":"a","name":"A","enabled":true,"rev":7,"generation":2,"digest":"<HMAC>","acl":{"sources":{"mode":"only","ids":["s1"]},"manual":{"mode":"only","ids":[]},"children":{"s1":{"mode":"except","ids":["x"]}}}},
    {"id":"b","name":"B","enabled":true,"rev":1,"generation":1,"digest":"<HMAC>","acl":{"sources":{"mode":"only","ids":[]},"manual":{"mode":"only","ids":["m1"]},"children":{}}}
  ]
}
```

`only` 表示仅允许选中项，`except` 表示允许全部但排除选中项。源和手动节点为两个独立集合，新建均为 `only []`。明确授权整源时，未单独设置子策略表示继承整源，界面明确显示“含后续新增节点”。损坏、未知模式或缺必需字段拒绝整份策略。远程结果取全局开关、源状态、源权限、节点状态、源自身过滤器、子权限的交集。手动结果取全局开关、节点状态和手动权限的交集。策略组仅能缩小使用范围。

|事件|only|except 或整源继承|共同约束|
|---|---|---|---|
|空列表、命中、未命中|全拒、允许、拒绝|全允、拒绝、允许|各层分别判断，任一拒绝即拒绝|
|确认新增源、手动节点或源内节点|默认拒绝|自动纳入|上级必须允许，未确认身份不算新增|
|源被排除但子节点选中|拒绝|拒绝|不拉取该源。反过来源允许、子排除也拒绝|
|全局关闭、停用、Token 无效|拒绝|拒绝|重新开启只恢复仍有效的授权|
|同名、同 URL 多源、改显示名、重排|按原 ID|按原 ID|独立保留各源过滤器，名称仅用于显示|
|删除、重建、原始文本整体替换|旧授权不转移|疑似替换先隔离|保留墓碑和失配提示，不按同名恢复|
|上游刷新|只匹配已授权 ID|已排除的 ID 保持拒绝|歧义、缺失或凭据变化按下述规则处理|

实施时替换 `subscriptionSource/parseInput` 与前端 `sourceIds/sourceCatalog` 的 URL 哈希加名称、原文加下标等临时身份。源与手动节点创建时分配永久 UUID，结构化编辑携带 ID，改源地址或连接身份需重新确认，禁止客户端指定他人 ID。批量导入只复用唯一、精确匹配的现存记录。

源内优先取可信上游稳定 ID 并校验连接身份，否则按源 ID 和规范化协议、主机、端口、认证、传输、TLS 参数做键控指纹，映射到持久 UUID。去掉备注和顺序，保留影响连接的字段。刷新按源修订号串行发布完整目录。旧身份消失同时出现陌生身份、重复稳定 ID、历史排除无法对应时，冻结该源的未知项并保留未解决标记，跨刷新持续有效。管理员确认替换时先继承拒绝，允许须重授。没有可信 ID 时无法证明新凭据是否属于被排除节点，含子排除的源对未知身份一律先审核。纯新增且身份可信时按表执行。对同一连接在多处出现的副本，显式节点排除按连接指纹跨副本拒绝，未选中来源本身不贡献候选。最后按连接指纹去重，保留合法组成员关系，重名异节点附稳定短码。

## 5. 服务端生成和客户端约定

1. `resolveClient` 先取唯一显式 `client`，小写化并限 `clash/mihomo/v2rayn/v2rayng`。缺省时按有边界的 UA 标记先 `v2rayNG` 后 `v2rayN`，再 Mihomo/Clash.Meta、Clash Classic，未知或通用浏览器默认 Mihomo。UA 只选格式。推荐始终复制带显式参数的链接。
2. `authorize → loadSnapshot → selectSources → fetchCatalog → filterNodes → dedupe → projectClient → serialize → reauthorize`。只请求允许的源。管理全量编辑预览与按 Token 预览分开，后者与下载共用同一管线。序列化器仅接收已过滤对象及安全策略，无权读取原模板、KV 或原始源。
3. `upstream.js` 仅允许部署端批准的 HTTPS 精确主机、端口和路径，拒绝用户信息、IP 字面量、本机/内网/保留网段、自身域名、重定向和嵌套订阅。只用受控公共域名，无法保证解析目标时经可验证实际连接地址的受限出口，否则拒绝。固定 GET 和请求头，不转发 Cookie 或用户令牌。建议并发 3、单源 5 秒、总 12 秒、解压后每源 2 MiB、总 8 MiB、5000 节点，按实际套餐压测。流式限长，限制嵌套、解析时间和正则复杂度。
4. 允许 Worker 内部短期目录缓存，键包含工作区、源 ID、源修订、抓取参数摘要、解析版本。TTL 取源刷新间隔和 5 分钟较小值，管理员刷新强制跳过。只发布完整校验后的版本，合并并发拉取。每次命中重新过 ACL，禁 CDN、Cache API 共享最终响应及 304 绕过。超时或解析失败隔离该源，不复用过期结果。剩余授权项独立可用且规则完整才返回部分结果，响应头只给跳过计数和错误码，管理预览显示脱敏原因。全源失败 502、全超时 504、格式无可用项或结构不安全 422。禁止任何失败路径生成全量配置。
5. 远程支持 `proxies` YAML、JSON 节点数组、逐行分享 URI 和整包 Base64，手动节点走同一规范化模型。严格校验类型、端口、认证与传输组合，拒绝重复键、锚点合并、多文档和解析器无法可靠识别的结构。完整配置只提取节点，不跟随嵌套 provider。按源保留 `filter/exclude-filter` 等语义，不支持的过滤器或 override 阻断该源并报告。避免先用现有 `linkToProxy` 转 YAML 再反推，防丢失 Host、插件或安全字段。
6. Clash/Mihomo 继续输出 YAML、下载名、刷新提示与兼容告警。按类型白名单构造节点，保留已支持的特殊节点并单测 Tailscale。内联 `proxies`，将组 `use` 展开为该源已授权节点，按原 `providerOrder/proxyOrder/excluded/linkedGroups` 重建，保留合法测速和负载均衡参数。空组递归裁剪，仍被引用的空组显式改为仅 REJECT 的 select，规则直指被删节点改 REJECT 并告警，其他未知引用拒绝。禁止自动补 DIRECT。保留原有明确 DIRECT、规则顺序、客户端范围和 MATCH 语义，重新运行 `compileRulesForClient` 并检查全部引用。
7. 下载端仅从结构化白名单重建端口、模式、DNS 等安全字段。禁止复制 `staticTemplateConfig` 原文、注释、锚点、控制密钥、任意扩展、`proxy-providers`、`use` 和动态全量选择。规则源仅保留批准的公共规则地址，检查测速、DNS、规则及节点附加字段中的 URL 和关联代理引用，拒绝携带源地址、认证头或私有下载参数。显式空值保持为空，缺失恢复仅在迁移期执行。输出后独立解析核对节点集合、引用和敏感字段。若未来必须保留 provider 独立刷新，可改为仅访问本站的鉴权端点，每次重复 Token、源和子权限检查，代价为额外密钥传播与缓存隔离，首版不采用。

### 两个客户端的官方资料与支持范围

固定源码核对版本，避免依赖浮动分支。Windows [v2rayN 7.25.6](https://github.com/2dust/v2rayN/tree/7.25.6/v2rayN/ServiceLib/Handler/Fmt) 的 `FmtHandler.cs` 按协议调用各 `Resolve`，结合[ConfigHandler.cs 的 AddBatchServers 和 AddBatchServersCommon](https://github.com/2dust/v2rayN/blob/7.25.6/v2rayN/ServiceLib/Handler/ConfigHandler.cs)核对逐行分享串与 Base64。Android [v2rayNG 2.3.15](https://github.com/2dust/v2rayNG/blob/2.3.15/V2rayNG/app/src/main/java/com/v2ray/ang/handler/AngConfigManager.kt) 的 `importBatchConfig` 和订阅解析调用 `Utils.decode`、`parseBatchConfig`，对照[各协议解析类](https://github.com/2dust/v2rayNG/tree/2.3.15/V2rayNG/app/src/main/java/com/v2ray/ang/fmt)。以下为拟支持的交集，源码存在解析入口不保证特定核心可连接，二进制导入和连接均待验证。

|协议和输出字段|v2rayN 7.25.6|v2rayNG 2.3.15|首版验收限制|
|---|---|---|---|
|VMess `vmess://` 加标准 Base64 的 UTF-8 JSON，`v=2,ps,add,port,id,aid,scy,net,type,host,path,tls,sni`|`VmessFmt.cs`|`VmessFmt.kt`|先测 aid=0、TCP、WS+TLS，gRPC serviceName 映射独立验证|
|VLESS `vless://UUID@host:port`，`encryption=none,type,security,sni,host,path`|`VLESSFmt.cs`|`VlessFmt.kt`|TCP/WS+TLS 基线，gRPC `serviceName`、REALITY `pbk,sid,fp,flow` 逐端通过后开放|
|Trojan `trojan://密码@host:port`，`security=tls,sni,type`|`TrojanFmt.cs`|`TrojanFmt.kt`|先测 TCP+TLS，特殊字符密码、WS 和 ALPN 单测，不降级 TLS|
|Shadowsocks `ss://` 加无填充 Base64URL 的 `method:password` 再加 `@host:port`|`ShadowsocksFmt.cs`|`ShadowsocksFmt.kt`|先测 aes-128-gcm、chacha20-ietf-poly1305。插件、2022 独立验证，禁止丢插件参数|
|其他协议或未知关键字段|按版本另开测试|按版本另开测试|默认跳过并记录，不伪造等价协议|

`/sub?token=<TOKEN>&client=v2rayn` 与 `/sub?token=<TOKEN>&client=v2rayng` 分别持有能力表。主机 IPv6 加方括号，URI 用户信息、查询值、`#备注` 分别按 UTF-8 百分号编码一次。每节点一行，LF 连接后使用带填充的标准 Base64 整包编码，无 BOM 和换行折叠，返回 `text/plain; charset=utf-8`。禁止插入说明行、YAML、策略组或上游 URL。测试先解整包再解协议，比较 UUID、密码、SNI、路径、中文、加号、百分号和 IPv6。客户端可能不显示警告头，面板按客户端列出授权数、可导出数、跳过数及原因。

## 6. 页面操作流程

1. `/login` 复用 `theme-head.js` 首屏初始化、`theme.js`、`tokens.css/base.css/components.css` 的字体、间距、卡片和主按钮。独立轻量表单支持密码管理器、回车、错误提示和冷却倒计时。成功进 `/admin`，顶栏显示退出。请求封装在 401 时停止自动保存和 keepalive、清除敏感 DOM、提示重新登录，禁止自动重放旧写入。返回历史页先复验会话。
2. 将概览主链接与访客链接卡替换为“订阅 Token”列表，顶栏 Verge 入口改为打开分发弹窗。沿用 `route/go`、导航和 `ui.js:toggleSidebarDrawer`。点新建，输入名称，选择范围，预览后显式启用并提交。列表支持改名、编辑权限、停用和重新启用。状态切换展示影响的链接数量，若无法掌握设备数量则只说明该 Token 所有链接受影响。
3. 权限抽屉分订阅源、手动节点两区，展开源设置子权限。切换模式时先展示变化，按名称、协议、来源搜索，分别提供本页和全部搜索结果批量选择。跨页保留 ID，禁用源灰显，区分已勾选、最终授权和各格式可用数量。失配项单列待确认。保存前按目录版本预览新增和移除项，冲突提示重新加载，不静默覆盖。
4. 创建或重置成功后一次性显示明文，客户端分段按钮切换四种链接。使用 `PUBLIC_ORIGIN`、固定 `/sub` 和 `URLSearchParams`，复用 `copyText`、`openQRModal` 和本地 `renderQRCodeSVG`，二维码内容等于当前完整订阅 URL。过长时只提供复制。Verge 仅用于 YAML。关闭、离页或超时清空输入框、SVG、`activeQRURL` 和内存引用，不写浏览器存储。以后可临时粘贴自存密钥在本地组装链接，或重置后重新分发，服务端无法找回。
5. `openConfirmModal` 显示目标名称、短 ID 和操作影响。重置提示旧链接永久失效及权限保留，删除提示不可恢复，停用提示可恢复。确认时复核 ID 和修订。复用 `toast`、`hydrateIcons`、既有按钮和弹窗，支持焦点恢复、Esc、触屏和安全区。按 `views.css` 的 768/480px 断点将操作折行，窄屏抽屉单列，无新框架。

## 7. 清理、迁移与发布

### 清理依据

核对范围包括 `src/` 下 HTML 内联事件、动态字符串、JS、CSS，以及 `scripts/`、`tests/`。下列删除在对应替代路径通过后实施。生成文件中的重复命中应通过重建消除。

|候选项|当前依据与删除条件|
|---|---|
|`DEFAULT_TOKEN`、`digestToken`、三个环境凭据和 `authorized/isPanel/panelToken`|鉴权调用集中在 `api.js`。固定路由替代后删除整条链，负测覆盖同值、默认值、派生值、任意路径和查询冲突。|
|`saveRequest` 的 `clash-data`、`clash-config`、`tg-config`，`renderPanel` 的 `tg`|三个类型在前端无请求调用，`tg` 未被 `panelHTMLV2` 使用。删除旧接口并记录外部兼容变化，保留迁移读取 `clash-config.yaml`。|
|`CAN_WRITE_ATTR`、`data-can-write`、访客徽章、`canWrite` 分支、`primaryURL/guestURL`|占位符无模板消费者，body 属性无样式或脚本读取。先替换 shell、pages、离页保存、二维码初值和测试中的旧入口，再删注入。|
|`app.js:nodeLike`、`theme.js:cycleThemeMode`|名称在源码中各仅有定义，测试未调用。检查构建后 HTML 和实际事件再移除。`getResolvedTheme` 有主题测试引用，`initQRGalois` 是立即执行函数，均保留。|
|`removeCircularGroupReferencesClient` 与 `yaml.js:removeCircularGroupReferences`|都处理循环组引用。用同一图比较自环、多跳和顺序，行为相同后通过 `sharedFunctions` 共享纯函数。服务端始终再校验。|
|`components.css` 中 `.pill-button` 及伪类、`.pill-indigo`|无 HTML 或脚本直接引用，检查动态 pill 类、主题截图及新列表是否复用后删除。|
|`views.css` 中 `.rule-filter-row.is-collapsed-mobile`|`toggleRuleFiltersMobile` 实际切换 `is-open`。手机展开收起测试通过后删除。`.sub-*` 当前有链接卡引用，迁移后只删未复用选择器，保留动态协议标签。|

构建后检索旧占位符、URL 变量和旧凭据读取，检查 `applyHTMLTokens`、`sharedFunctions`、动态 `data-icon`、`classList`、HTML 事件和 VM 导出。不能凭单次文本搜索删除动态依赖。

### 迁移顺序与回滚边界

1. 新增只读演练工具 `scripts/migrate.mjs`。备份四个旧 KV 键的原始字节、存在标记、校验和、部署版本及绑定清单，密文保管，不入库。冻结写入后核对多次读取与最后一次管理员保存内容，异常或部分保存时停止。仅从可信备份导入，避免在请求路径触发迁移。
2. 沿用原模板优先级。仅 `LINK.txt` 不存在时调用 `sourcesFromConfig`，空串不复活节点。用 `storedPreferences` 恢复组和规则，保留完整原模板、原顺序、源别名、同 URL 不同过滤器、手动 JSON 数组、规则注释与客户端范围。未知设置单独归档，不注入页面。HTTP 和未批准地址隔离待修复。缺损 JSON、解析异常不得写空工作区。
3. 按旧解析结果建立旧 ID 到新 UUID 映射，重写组 `excluded/proxyOrder/providerOrder` 等引用，保留组间 ID。旧 URL 单独排除按原语义覆盖对应源，歧义列入人工复核。以备份摘要和 schema 记录迁移批次，重复运行复用映射和目标快照，不重发密钥。对比数量、组顺序、规则目标和重载结果，差异确认后再发布指针。
4. 修改 `.github/deploy.mjs` 当前只检查 KV 和继承绑定的流程。首次发布显式创建 `WorkspaceState` 的 SQLite 类迁移和 `STATE` 绑定，后续按迁移标签增量处理。预检 `KV/STATE`、Secrets 名称、`PUBLIC_ORIGIN`、`ADMIN_EPOCH`、上游允许清单及兼容日期，保留 `SUBNAME`。检查现有 CI 权限能否处理首次迁移，日志只输出状态。工作流增加 `node scripts/build.mjs --check`、运行时测试及发布后无凭据探测。
5. 切换窗口先在所有自定义域名、workers.dev 和可访问旧版本入口阻断旧服务，确认管理和订阅均关闭，再撤掉 `TOKEN/GUESTTOKEN/GUEST` 并部署新版本。不能仅删除变量，旧代码会恢复 `auto`。停止旧版本分流，清理历史缓存。新管理员登录确认导入结果，按使用者新建最小权限 Token，私下替换原只读链接。无旧密钥导入、别名、跳转或派生兼容。旧链接曾暴露上游时同步安排上游换密。
6. 回滚先关闭下载，兼容版本仅恢复工作区内容到更高修订，复核当前 ACL 和恢复资源的差异后再开放。保留最新代数、墓碑和撤销历史，禁止恢复旧鉴权快照。若 DO 丢失或无法证明最新状态，清会话、轮换 pepper、废止全部 Token 后重发。旧代码只用于离线恢复。README 更新首次配置、找回、注销、迁移窗口、四种链接、一次性展示、撤销边界、故障码、上游限制和构建步骤。

## 8. 测试矩阵和发布验收

使用独立测试域和伪造凭据。源甲含 X、Z，源乙含 W，手动节点为 Y。第一轮 Z、Y 选四端共同支持的基本 SS，第二轮逐一替换协议及字段组合。A、B 使用第 4 节数据。每轮记录预览、响应状态、解码后的连接集合和客户端当前订阅组，避免只按名称比对。

|测试位置|操作|预期结果，均待验证|
|---|---|---|
|`tests/auth.test.mjs`|未登录、过期、注销、换密、错误 Origin、缺 CSRF、访客 Token 对全部管理接口逐方法请求，覆盖旧路径、默认值及派生值、`?manage`、浏览器 UA|无管理数据或写入，未认证请求不读 KV。登录限速和会话到期按时生效，页面源码无管理凭据。|
|`tests/acl.test.mjs`|枚举判定表，甲停用却单选 X，改名重排、删除重建、同名、替换密钥、连续两次刷新|拒绝优先，失配不自动解除，源禁用不拉取。B 请求完全不触发远程订阅。|
|`tests/subscription.test.mjs`|四格式交错请求 A、B、A，预热缓存后交换 UA，模板插入已删节点、原始 provider、注释和隐藏引用|基础样本 A 恰为 Z，B 恰为 Y。其他组合等于授权与格式支持的交集。检查响应头、正文、解码内容及客户端网络记录，无 X、W、上游 URL 和未授权认证字段。|
|`tests/tokens.test.mjs`|并发重置、停用和编辑 A，删除后重建，预热异地请求，暂停上游后重置|同版本仅一项成功。重置后旧 A 404，新 A 保持原权限，B 继续 200。停用 404，重新启用仅当前代有效，删除后永不复活。|
|`tests/upstream.test.mjs`|私网目标、重定向、超限、重复键、坏 Base64、过滤器错误、全部失败、部分失败、DO/KV 故障|不向非批准地址请求。仅返回可验证子集或明确错误，绝不下发旧全量。|
|`tests/config.test.mjs`、`tests/migration.test.mjs`|迁移两次、缺失与空串、超过 24 组、同 URL 不同 filter、保存重载、冲突和恢复演练|ID 不变，模板和偏好可重载，旧 provider 断言拆为管理侧保真与下载侧内联，Classic/Mihomo 规则差异保留。|
|`tests/ui-theme.test.mjs` 与浏览器|系统、浅色、深色，存储禁用，宽度 375/480/768/1440，键盘、触屏、抽屉、多页选择、失效重登、关闭二维码|首屏无闪烁，无横向溢出。链接和二维码逐字节相同，关闭后无明文残留，过期请求不重放。|

### 客户端实测步骤，待验证

- **v2rayN 7.25.6，Windows**。使用空配置，记录应用和核心版本。在订阅分组设置中新建 A、B，分别粘贴 `client=v2rayn` 链接，保存后执行更新全部订阅。逐组核对数量及编辑窗口中的地址、端口、加密、传输和 TLS。将 Z 改显示名，强制刷新目录再更新当前组，确认没有旧名副本。重置 A 后原地址刷新失败，替换新地址重试，B 无需修改。
- **v2rayNG 2.3.15，Android**。在独立测试资料中打开订阅分组设置，点加号分别填写别名和 `client=v2rayng` URL，保存并从主界面更新订阅。按分组查看节点详情，用受控测试节点做连接检查。将 A 的子权限从 Z 切换到另一个受支持测试节点，更新后检查 Z 移除、X 始终不存在。停用、重启用、重置后分别刷新，记录旧 URL 失败及新 URL 成功。另验证扫码得到完整 URL，再粘贴到订阅地址栏。
- **Clash Classic 与 Mihomo**。分别用 `client=clash`、`client=mihomo` 创建独立远程配置，记录客户端与内核版本，执行配置校验和手动更新。核对节点、组顺序、MATCH、规则兼容提示，确认无原始 provider 二次拉取。重复 A 重置、B 刷新和排除项变更。四端均记录失败更新是否保留旧本地配置，旧缓存存在不能视为服务端仍在下发。

### 命令与现有基线

README 推荐 Node.js 24。本机默认 Node 14.21.3 不支持 `--test`，语法检查也按 CommonJS 处理。已直接使用本机 Node 26.13.1 复核语法和测试，未切换系统版本。

|命令|当前结果|改造后预期，待验证|
|---|---|---|
|`node scripts/build.mjs`|未执行写入。只读 `node scripts/build.mjs --check` 已通过|生成唯一 `_worker.js`，再次 `--check` 无漂移，DO 导出存在|
|`node --check _worker.js`|Node 26 通过|Node 24 退出码 0|
|`node --test tests/*.test.mjs`|Node 26 共 48 项，47 通过、0 失败、1 跳过|Node 24 新旧测试零失败。配置 Python、PyYAML 和 `CLASH_REFERENCE_CONFIG` 后另跑可选对照|
|隔离部署、跨区撤销、四端实测|待验证|保留脱敏版本、请求时间、结果集合和截图，任一越权、降级或旧密钥复活均阻止发布|
