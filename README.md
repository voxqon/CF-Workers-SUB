# CF-Workers-SUB

在 Cloudflare Workers 上管理 Clash Verge / Mihomo 订阅。你可以在浏览器中导入 YAML，调整策略组和分流规则，预览并保存配置。客户端通过固定的只读链接获取更新。

## 从配置文件到订阅

1. 在浏览器中打开 `https://example.com/<TOKEN>?manage`，将域名和占位符换成自己的值。
2. 导入完整的 Clash YAML 文件，或直接粘贴配置。检查节点、代理提供商和策略组的引用关系。
3. 调整规则顺序或批量修改规则目标，确认末尾的 `MATCH` 指向预期策略。预览生成的 YAML，检查无误后保存。
4. 在客户端添加远程订阅，填写 `https://example.com/sub?token=<GUESTTOKEN>`。以后更新配置时，在面板保存后刷新客户端订阅即可。

访客可以读取配置和其中的节点信息，但无法保存修改。请将订阅链接视为凭据，避免在公开 Issue、截图和日志中展示。

## 首次部署

在 Cloudflare 创建名为 `sub` 的 Worker，绑定一个 KV 命名空间，并在 Worker 设置中配置下表各项。部署脚本会继承已有绑定、兼容日期和兼容性标志。

| 名称 | 类型 | 用途 |
| --- | --- | --- |
| `KV` | KV 命名空间 | 保存订阅源、配置模板和用户偏好。自动部署会检查此绑定 |
| `TOKEN` | Secret | 管理员凭据。上线前设置独立的随机值，避免使用源码默认值 |
| `GUESTTOKEN` | Secret | 只读凭据，建议与管理员凭据分别生成。省略时优先使用 `GUEST`，否则由 `TOKEN` 派生 |
| `SUBNAME` | 文本变量 | 可选，指定面板名称和下载文件名 |

### 配置 GitHub Actions

在仓库的 **Settings → Secrets and variables → Actions → Repository secrets** 中添加两个部署凭据。

| Secret | 内容 |
| --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | Worker 所属的 Cloudflare 账户 ID |
| `CLOUDFLARE_API_TOKEN` | 在 `sub` 的外部 CI/CD 设置中创建的令牌。只需该 Worker 的 `Individual Workers Editor` 权限 |

推送到 `main` 或在 Actions 中选择 `main` 手动运行 [Verify and deploy Worker](.github/workflows/deploy.yml)。检查通过后，[部署脚本](.github/deploy.mjs) 上传 `_worker.js`，并确认新版本获得 100% 生产流量。其他分支的推送和面向 `main` 的拉取请求只运行检查。

工作流只在发布步骤读取部署凭据。测试输出和 Cloudflare 响应正文不会写入工作流日志。请将实际节点、订阅源和管理员凭据保留在 Cloudflare，勿提交到仓库。

## 本地检查

使用 Node.js 24，无需安装 npm 依赖。在项目根目录运行以下命令。

```sh
node scripts/build.mjs
node --check _worker.js
node --test tests/*.test.mjs
```

前端源码位于 `src/`，通过 `node scripts/build.mjs` 编译生成单文件 `_worker.js` 以兼容 Cloudflare Workers 部署。测试覆盖导入、规则校验、保存、重新加载、订阅下载及主题/UI 契约。可选的 YAML 对比测试需要 Python、PyYAML 和指向本地参考文件的 `CLASH_REFERENCE_CONFIG` 环境变量。未指定文件时会跳过该项。

## 常见问题

| 现象 | 排查方法 |
| --- | --- |
| 打开根地址返回 404 | 使用包含有效凭据的管理或订阅地址 |
| 面板无法保存 | 确认使用管理员凭据，并检查 KV 绑定名是否为 `KV` |
| 下载返回 422 | 打开管理面板查看生成错误，检查规则引用的策略组是否存在 |

本项目基于 [cmliu/CF-Workers-SUB](https://github.com/cmliu/CF-Workers-SUB) 修改，采用 [Apache License 2.0](LICENSE)。
