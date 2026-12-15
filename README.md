# CF-Workers-SUB

在 Cloudflare Worker 的「设置 → 变量和密钥」添加 `ADMIN_PATH`（文本或密钥），例如 `/private/hub`。路径以 `/` 开头，每段仅允许英文字母、数字、下划线和短横线，不以 `/` 结尾，`/sub` 及其子路径保留。访问固定 HTTPS 域名下的该路径即可登录，登录成功后在原地址管理。接口位于 `<ADMIN_PATH>/api/`。未配置或格式无效时关闭管理入口。除管理入口、对应接口和带 Token 的 `/sub` 外，其他路径返回 nginx 欢迎页。

## 首次配置

1. 备份原 KV，暂停旧入口及旧部署的流量。首次切换先用隔离 Worker 验证配置。不要在仍运行旧代码时删除旧变量，以免启用旧默认值。
2. 使用 Node.js 24 或更高版本，在私有交互终端运行 `node scripts/admin.mjs --init`。按提示两次输入高强度随机密码。将输出的三项分别保存为 Worker Secrets，再添加 `ADMIN_USER`。不要提交输出。密码校验采用 PBKDF2-HMAC-SHA256、16 字节随机盐、100000 次迭代和 32 字节结果。
3. 绑定 `KV` 和 SQLite Durable Object `STATE`。把 [wrangler.example.toml](wrangler.example.toml) 复制到本地的 `wrangler.toml`，填写 Worker 名、KV ID 和 `PUBLIC_ORIGIN`，域名末尾不带斜杠。首次部署使用 Wrangler 的 SQLite 迁移，已有迁移的项目需接续原标签。`ADMIN_EPOCH` 从字符串 `1` 开始。可选 `SUBNAME` 设置面板名称。缺少必需配置时服务返回 503。
4. 检查所有自定义域名、workers.dev 和旧版本入口，确认旧服务已关闭，移除 `TOKEN`、`GUESTTOKEN`、`GUEST`。关闭包含查询参数、请求正文和 Cookie 的边缘日志采集。登录后核对旧数据并保存一次，再创建新链接。旧 KV 键仅供首次读取。后续使用 `ws:v2:` 快照和 DO 当前指针。读取未同步或校验失败的快照会返回 503，不会回退。

给 `sub` 配置好 `KV`、管理员 Secrets、`PUBLIC_ORIGIN` 和 `ADMIN_EPOCH` 后，推送到 `main` 会在测试通过后自动发布，也可在 GitHub Actions 手动运行。部署使用 `CLOUDFLARE_ACCOUNT_ID` 和 `CLOUDFLARE_API_TOKEN`。首次发布创建 SQLite Durable Object `STATE` 并移除旧 Token 绑定，后续版本继承生产绑定。恢复工作区时保留当前 DO 的撤销记录和版本。

## 管理员和订阅

- 会话闲置 30 分钟或登录满 8 小时失效。退出会在服务端删除会话。10 分钟内每 IP 最多尝试 5 次，整个管理员入口最多 30 次。超过限制按 `Retry-After` 重试。
- 改密或遗忘密码时由 Cloudflare 账户持有人运行 `node scripts/admin.mjs`，更新 `ADMIN_VERIFIER`。改名时更新 `ADMIN_USER`。维护期间同时递增 `ADMIN_EPOCH`，用新部署访问 `<ADMIN_PATH>/api/session` 使 DO 提升最低代数并清除旧会话。不要重新生成 `TOKEN_PEPPER` 和 `IDENTITY_KEY`。
- 在「Token」菜单创建 Token，立即保存链接或扫码。关闭后无法取回。新 Token 默认停用且无权限。展开条目，选择手动节点和允许或排除模式，按需勾选远程源，点击「启用订阅」同时保存权限。排除模式包含未来新增节点，排除项失配会暂停该授权，需重新核对。编辑工作区后刷新列表。遇到 409 或 412 时重新加载并核对改动。
- `GET /sub?token=<订阅密钥>&client=mihomo` 可改用 `client=clash`。订阅使用独立基础配置，沿用工作区的策略组、规则、规则集和生成策略。规则集地址及其配置对订阅者可见。直接指向未授权节点的规则会跳过，组内只保留获授权的来源。远程源只按明确授权写入 `proxy-providers`，排除模式不自动授权远程源。旧 Token 需勾选远程源后保存，无需重置链接。客户端可见上游完整 URL 并可获取其全部节点，停用 Token 无法撤回已下载的上游凭据。
- 重置保留名称、状态和权限，仅新密钥可用。响应丢失时重新重置。停用后再启用会恢复当前密钥，删除不可恢复。无效密钥返回 404，无可用来源返回 403。DO 在生成前和发送前各复核一次。已经通过末次检查的响应可能完成，已下载的节点凭据须在上游撤销。

## 本地检查

从 `src/` 构建单文件 `_worker.js`。常规检查不依赖第三方包。

```sh
node scripts/build.mjs
node scripts/build.mjs --check
node --check _worker.js
node --test tests/*.test.mjs
```

可选的参考 YAML 测试需要 Python、PyYAML 和 `CLASH_REFERENCE_CONFIG`。运行 `node --test tests/runtime.mjs` 需要 Miniflare 4，`node tests/browser.mjs` 需要 playwright-core 和本机 Chrome，二者均使用测试凭据。

本项目基于 [cmliu/CF-Workers-SUB](https://github.com/cmliu/CF-Workers-SUB) 修改，采用 [Apache License 2.0](LICENSE)。
