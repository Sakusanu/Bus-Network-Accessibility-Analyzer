# BNAA 0.1.1 — 地图加载排查补丁

## 高德地图加载要求

- 使用高德开放平台创建的 **Web端（JS API）** Key，不是 Web 服务 API Key、Android Key 或 iOS Key。
- 2021-12-02 之后创建的 JSAPI Key 需要填写同一应用配套的 `SecurityJsCode`。
- 初版的 Windows 启动脚本默认打开 `http://localhost:8000/`。如果 Key 配置了域名白名单，需要允许 `localhost`；若使用 `http://127.0.0.1:8000/` 或自定义局域网地址访问，白名单也要与实际访问域名匹配。排查时可暂时取消域名白名单，确认地图正常后再按实际域名配置。
- 页面必须通过 HTTP 本地服务器访问，不建议直接双击 `index.html`。
- 浏览器需要能够访问 `https://webapi.amap.com/loader.js` 及高德地图瓦片服务。企业网络、代理、DNS、安全软件或浏览器插件可能拦截这些请求。

## 本次修复

- 改为在地图初始化时动态加载 `loader.js`，并在加载器下载前写入 `_AMapSecurityConfig`。
- 增加 loader 脚本加载超时、网络失败、全局 `AMapLoader` 缺失等检测。
- 修复同步异常绕过 Promise `.catch()` 的问题。
- 区分 Key 类型/有效性、安全密钥、域名白名单、网络和服务额度错误，并在地图提示区域显示具体排查信息。
- 检查地图容器尺寸，避免容器没有实际宽高时静默白屏。

## 仍需用户本机验证

高德 JSAPI 必须使用用户自己的 Key 与安全密钥。开发环境无法代替用户电脑完成 Key 鉴权；若修复后仍失败，请记录页面提示的完整错误文字，并在浏览器按 F12 打开 Console / Network，检查 `loader.js` 和地图资源请求。不要把完整 Key 或 SecurityJsCode 发到公开聊天或截图中。
